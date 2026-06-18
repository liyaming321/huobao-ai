/**
 * 分镜配音生成服务。
 * 支持将一个分镜中的多行角色对白拆开生成，再拼接成单个音频文件。
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import ffmpeg from 'fluent-ffmpeg'
import { eq } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'
import { db, schema } from '../db/index.js'
import { generateTTS } from './tts-generation.js'
import { resolveStoryboardTTSVoice } from './tts-voice-resolver.js'
import { getCharacterAliases } from './storyboard-character-binding.js'
import { logTaskProgress, logTaskSuccess } from '../utils/task-logger.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const STORAGE_ROOT = process.env.STORAGE_PATH || path.resolve(__dirname, '../../../data/static')
const DATA_ROOT = path.resolve(__dirname, '../../../data')
const IGNORE_TTS_SPEAKERS = /^(环境音|环境声|音效|效果音|sfx|sound ?effect|bgm|背景音|背景音乐|ambient)$/i
const IGNORE_TTS_TEXT = /^(无|无对白|无台词|无旁白|无需配音|无需对白|none|null|n\/a|na|环境音|环境声|音效|效果音|纯音效|纯环境音|只有环境音|仅环境音|背景音|背景音乐|bgm|sfx|ambient)$/i

export interface DialogueSegment {
  speaker: string
  text: string
}

export interface StoryboardTTSResult {
  audioPath: string
  segments: Array<DialogueSegment & {
    voiceId: string
    voiceSource: string
    characterName?: string
  }>
}

/**
 * 判断分镜对白是否可用于 TTS。
 */
export function hasTTSDialogue(dialogue?: string | null) {
  return parseDialogueSegments(dialogue).length > 0
}

/**
 * 生成一个分镜的配音。多段对白会按角色音色分别生成后拼接。
 */
export async function generateStoryboardTTS(params: {
  storyboardId: number
  episodeId: number
  dialogue?: string | null
  configId?: number | null
}): Promise<StoryboardTTSResult> {
  const dialogueSegments = resolveStoryboardDialogueSegments({
    storyboardId: params.storyboardId,
    episodeId: params.episodeId,
    dialogue: params.dialogue,
  })
  if (!dialogueSegments.length) throw new Error('未提取到可合成的文本')

  const generatedSegments = []
  for (const segment of dialogueSegments) {
    const voiceResolution = resolveStoryboardTTSVoice({
      storyboardId: params.storyboardId,
      episodeId: params.episodeId,
      speaker: segment.speaker,
    })
    logTaskProgress('StoryboardTTS', 'segment-generate', {
      storyboardId: params.storyboardId,
      speaker: segment.speaker || '未标注',
      voiceId: voiceResolution.voiceId,
      voiceSource: voiceResolution.source,
      characterName: voiceResolution.characterName,
      textPreview: segment.text.slice(0, 40),
    })
    const audioPath = await generateTTS({
      text: segment.text,
      voice: voiceResolution.voiceId,
      configId: params.configId,
    })
    generatedSegments.push({
      ...segment,
      audioPath,
      voiceId: voiceResolution.voiceId,
      voiceSource: voiceResolution.source,
      characterName: voiceResolution.characterName,
    })
  }

  const audioPath = generatedSegments.length === 1
    ? generatedSegments[0].audioPath
    : await concatAudioSegments(generatedSegments.map(segment => segment.audioPath))

  logTaskSuccess('StoryboardTTS', 'complete', {
    storyboardId: params.storyboardId,
    segments: generatedSegments.length,
    path: audioPath,
  })

  return {
    audioPath,
    segments: generatedSegments.map(({ audioPath: _audioPath, ...segment }) => segment),
  }
}

/**
 * 将对白字段解析为多段“说话人 + 文本”。
 */
export function parseDialogueSegments(dialogue?: string | null): DialogueSegment[] {
  const raw = dialogue?.trim() || ''
  if (!raw) return []

  const segments: DialogueSegment[] = []
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parsedSegments = parseDialogueLineSegments(line)
    if (!parsedSegments.length) continue

    if (parsedSegments.length === 1 && !parsedSegments[0].speaker && segments.length) {
      const previous = segments[segments.length - 1]
      previous.text = `${previous.text}\n${parsedSegments[0].text}`.trim()
      continue
    }

    segments.push(...parsedSegments)
  }

  return segments.filter(segment => !isIgnorableSegment(segment))
}

/**
 * 按当前分镜和剧本内容，给无标注对白补回说话人。
 */
export function resolveStoryboardDialogueSegments(params: {
  storyboardId: number
  episodeId: number
  dialogue?: string | null
}) {
  const dialogueSegments = parseDialogueSegments(params.dialogue)
  if (!dialogueSegments.length) return []

  const scriptSegments = parseScriptDialogueSegments(params.episodeId)
  if (!scriptSegments.length) return dialogueSegments

  const speakerResolver = buildEpisodeSpeakerResolver(params.episodeId)
  const resolvedSegments: DialogueSegment[] = []
  let scriptIndex = 0

  for (const segment of dialogueSegments) {
    if (segment.speaker) {
      const resolvedSpeaker = speakerResolver(segment.speaker)
      resolvedSegments.push({
        speaker: resolvedSpeaker,
        text: segment.text,
      })
      const matchedIndex = findMatchingScriptSpeakerIndex(scriptSegments, resolvedSpeaker, scriptIndex)
      if (matchedIndex >= 0) {
        scriptIndex = matchedIndex + 1
      }
      continue
    }

    const matchedRange = matchScriptSequence(scriptSegments, segment.text, scriptIndex)
    if (matchedRange) {
      for (let index = matchedRange.start; index <= matchedRange.end; index += 1) {
        resolvedSegments.push({
          speaker: scriptSegments[index].speaker,
          text: scriptSegments[index].text,
        })
      }
      scriptIndex = matchedRange.end + 1
      continue
    }

    resolvedSegments.push(segment)
  }

  return resolvedSegments.filter(segment => !isIgnorableSegment(segment))
}

/**
 * 从当前集格式化剧本里提取按顺序排列的对白行。
 */
function parseScriptDialogueSegments(episodeId: number) {
  const [episode] = db.select().from(schema.episodes)
    .where(eq(schema.episodes.id, episodeId)).all()
  const content = episode?.scriptContent || ''
  if (!content.trim()) return []

  const segments: DialogueSegment[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    for (const parsed of parseDialogueLineSegments(line)) {
      if (!parsed.speaker || !parsed.text) continue
      segments.push({
        speaker: parsed.speaker,
        text: parsed.text,
      })
    }
  }
  return segments
}

/**
 * 构建当前集角色别名映射，便于把“爸 / 爸爸 / 老爸”映射回正式角色名。
 */
function buildEpisodeSpeakerResolver(episodeId: number) {
  const [episode] = db.select().from(schema.episodes)
    .where(eq(schema.episodes.id, episodeId)).all()
  if (!episode) {
    return (speaker: string) => cleanSpeaker(speaker)
  }

  const characters = db.select().from(schema.characters)
    .where(eq(schema.characters.dramaId, episode.dramaId)).all()
    .filter(character => !character.deletedAt)

  const aliasMap = new Map<string, string>()
  for (const character of characters) {
    for (const alias of getCharacterAliases(character)) {
      aliasMap.set(normalizeSpeaker(alias), character.name)
    }
  }

  return (speaker: string) => {
    const cleaned = cleanSpeaker(speaker)
    return aliasMap.get(normalizeSpeaker(cleaned)) || cleaned
  }
}

/**
 * 从多段对白中提取纯文本，供字幕使用。
 */
export function dialogueSegmentsToText(segments: DialogueSegment[]) {
  return segments.map(segment => segment.text).join('\n')
}

/**
 * 解析单行对白，兼容“角色名：台词”和纯旁白文本。
 */
function parseDialogueLine(line: string): DialogueSegment {
  const match = line.match(/^(.+?)[:：]\s*(.*)$/)
  if (!match) return { speaker: '', text: stripStageDirection(line) }
  return {
    speaker: cleanSpeaker(match[1]),
    text: stripStageDirection(match[2]),
  }
}

/**
 * 解析单行中的多个“角色名：台词”片段。
 */
function parseDialogueLineSegments(line: string): DialogueSegment[] {
  const speakerMatches = [...line.matchAll(/(^|[\s　，,。！？!?；;、…\-—])([^：:\n]{1,20})[:：]/g)]
  if (!speakerMatches.length) return [{ speaker: '', text: stripStageDirection(line) }]

  const segments: DialogueSegment[] = []
  for (let index = 0; index < speakerMatches.length; index += 1) {
    const current = speakerMatches[index]
    const next = speakerMatches[index + 1]
    const speaker = cleanSpeaker(current[2])
    const textStart = (current.index || 0) + current[0].length
    const textEnd = next ? next.index || line.length : line.length
    const text = stripStageDirection(line.slice(textStart, textEnd).trim())
    if (!speaker && !text) continue
    if (speaker && text) {
      segments.push({ speaker, text })
      continue
    }
    if (!speaker && text) {
      segments.push({ speaker: '', text })
    }
  }

  return segments.length ? segments : [{ speaker: '', text: stripStageDirection(line) }]
}

/**
 * 按文本顺序查找相同说话人的剧本对白。
 */
function findMatchingScriptSpeakerIndex(
  scriptSegments: DialogueSegment[],
  speaker: string,
  startIndex: number,
) {
  const normalizedSpeaker = normalizeSpeaker(speaker)
  for (let index = startIndex; index < scriptSegments.length; index += 1) {
    if (normalizeSpeaker(scriptSegments[index].speaker) === normalizedSpeaker) {
      return index
    }
  }
  return -1
}

/**
 * 按文本内容查找与当前剧本位置对应的对白序列。
 */
function matchScriptSequence(
  scriptSegments: DialogueSegment[],
  text: string,
  startIndex: number,
) {
  const normalizedText = normalizeDialogueText(text)
  if (!normalizedText) return null

  for (let start = startIndex; start < scriptSegments.length; start += 1) {
    const maxEnd = Math.min(scriptSegments.length, start + 4)
    for (let endIndex = maxEnd - 1; endIndex >= start; endIndex -= 1) {
      const normalizedScriptText = scriptSegments
        .slice(start, endIndex + 1)
        .map(segment => normalizeDialogueText(segment.text))
        .join('')

      if (!normalizedScriptText) continue
      if (normalizedScriptText === normalizedText) {
        return { start, end: endIndex }
      }
      if (normalizedScriptText.includes(normalizedText) || normalizedText.includes(normalizedScriptText)) {
        return { start, end: endIndex }
      }
    }
  }

  return null
}

/**
 * 清理说话人括号说明。
 */
function cleanSpeaker(value: string) {
  return value.replace(/[（(].+?[)）]/g, '').trim()
}

/**
 * 归一化说话人字段，降低空格与补充说明带来的匹配误差。
 */
function normalizeSpeaker(value: string) {
  return cleanSpeaker(value).replace(/\s+/g, '')
}

/**
 * 归一化对白内容，方便和剧本里的原句做顺序匹配。
 */
function normalizeDialogueText(value: string) {
  return stripStageDirection(value)
    .replace(/[“”"'\s、，。！？!?；;：:（）()【】\[\]《》<>…-]/g, '')
    .trim()
}

/**
 * 清理动作、表情等括号内容，只保留可朗读文本。
 */
function stripStageDirection(value: string) {
  return value.replace(/[（(].+?[)）]/g, '').trim()
}

/**
 * 判断单段对白是否应跳过配音。
 */
function isIgnorableSegment(segment: DialogueSegment) {
  if (segment.speaker && IGNORE_TTS_SPEAKERS.test(segment.speaker)) return true
  if (!segment.text) return true
  return IGNORE_TTS_TEXT.test(segment.text)
}

/**
 * 拼接多个 TTS 音频片段。
 */
async function concatAudioSegments(audioPaths: string[]) {
  const audioDir = path.join(STORAGE_ROOT, 'audio')
  fs.mkdirSync(audioDir, { recursive: true })
  const listFile = path.join(audioDir, `${uuid()}.txt`)
  const outputFilename = `${uuid()}.mp3`
  const outputPath = path.join(audioDir, outputFilename)
  const listContent = audioPaths
    .map(audioPath => `file '${escapeConcatPath(toAbsPath(audioPath))}'`)
    .join('\n')
  fs.writeFileSync(listFile, listContent, 'utf-8')

  try {
    await new Promise<void>((resolve, reject) => {
      ffmpeg()
        .input(listFile)
        .inputOptions(['-f', 'concat', '-safe', '0'])
        .outputOptions(['-c', 'copy'])
        .output(outputPath)
        .on('end', () => resolve())
        .on('error', reject)
        .run()
    })
  } finally {
    fs.rmSync(listFile, { force: true })
  }

  return `static/audio/${outputFilename}`
}

/**
 * 将项目内静态路径转换为绝对路径。
 */
function toAbsPath(relativePath: string): string {
  if (path.isAbsolute(relativePath)) return relativePath
  if (relativePath.startsWith('static/')) return path.join(DATA_ROOT, relativePath)
  return path.join(STORAGE_ROOT, relativePath)
}

/**
 * 转义 ffmpeg concat 文件中的单引号。
 */
function escapeConcatPath(filePath: string) {
  return filePath.replace(/'/g, "'\\''")
}
