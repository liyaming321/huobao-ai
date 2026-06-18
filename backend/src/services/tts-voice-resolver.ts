/**
 * 分镜配音音色解析。
 * 按“显式说话人 -> 单角色分镜绑定 -> 默认音色”的顺序选择 TTS 音色。
 */
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { getCharacterAliases } from './storyboard-character-binding.js'

const DEFAULT_VOICE_ID = 'alloy'
const NARRATOR_SPEAKER = /^(旁白|画外音|narrator)$/i

interface ResolveVoiceParams {
  storyboardId: number
  episodeId: number
  speaker?: string
}

export interface TTSVoiceResolution {
  voiceId: string
  source: 'speaker' | 'storyboard_character' | 'default'
  characterName?: string
  candidateCount?: number
}

/**
 * 为指定分镜选择配音音色。
 */
export function resolveStoryboardTTSVoice(params: ResolveVoiceParams): TTSVoiceResolution {
  const speaker = cleanName(params.speaker || '')
  const [episode] = db.select().from(schema.episodes).where(eq(schema.episodes.id, params.episodeId)).all()
  if (!episode) return defaultVoice()

  const characters = db.select().from(schema.characters).where(eq(schema.characters.dramaId, episode.dramaId)).all()

  if (speaker && !NARRATOR_SPEAKER.test(speaker)) {
    const character = findCharacterByName(characters, speaker)
    if (character?.voiceStyle) {
      return {
        voiceId: character.voiceStyle,
        source: 'speaker',
        characterName: character.name,
      }
    }
  }

  if (!speaker) {
    const linkedCharacterIds = db.select().from(schema.storyboardCharacters)
      .where(eq(schema.storyboardCharacters.storyboardId, params.storyboardId)).all()
      .map(link => link.characterId)
    const linkedIdSet = new Set(linkedCharacterIds)
    const voicedCharacters = characters
      .filter(character => linkedIdSet.has(character.id) && character.voiceStyle)

    if (voicedCharacters.length === 1) {
      const [character] = voicedCharacters
      return {
        voiceId: character.voiceStyle!,
        source: 'storyboard_character',
        characterName: character.name,
        candidateCount: voicedCharacters.length,
      }
    }

    if (voicedCharacters.length > 1) {
      return {
        ...defaultVoice(),
        candidateCount: voicedCharacters.length,
      }
    }
  }

  return defaultVoice()
}

/**
 * 匹配角色名，兼容空格和括号说明。
 */
function findCharacterByName(characters: Array<typeof schema.characters.$inferSelect>, speaker: string) {
  const normalizedSpeaker = normalizeName(speaker)
  return characters.find(character => {
    if (normalizeName(character.name) === normalizedSpeaker) return true
    return getCharacterAliases(character).some(alias => normalizeName(alias) === normalizedSpeaker)
  })
}

/**
 * 清理说话人字段里的括号补充信息。
 */
function cleanName(value: string) {
  return value.replace(/[（(].+?[)）]/g, '').trim()
}

/**
 * 归一化角色名，降低格式差异造成的匹配失败。
 */
function normalizeName(value: string) {
  return cleanName(value).replace(/\s+/g, '')
}

/**
 * 返回默认音色。
 */
function defaultVoice(): TTSVoiceResolution {
  return { voiceId: DEFAULT_VOICE_ID, source: 'default' }
}
