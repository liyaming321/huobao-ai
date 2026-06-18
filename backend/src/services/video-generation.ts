import { db, schema } from '../db/index.js'
import { and, eq, lt, gt, desc, asc } from 'drizzle-orm'
import { getActiveConfig, getConfigById } from './ai.js'
import { now } from '../utils/response.js'
import { downloadFile, readImageAsCompressedDataUrl } from '../utils/storage.js'
import { getVideoAdapter } from './adapters/registry'
import type { AIConfig } from './adapters/types'
import { ensureStoryboardCharacterBindings } from './storyboard-character-binding.js'
import { invalidateDerivedVideosAfterStoryboardVideo } from './video-consistency-state.js'
import { logTaskError, logTaskPayload, logTaskProgress, logTaskStart, logTaskSuccess, logTaskWarn, redactUrl } from '../utils/task-logger.js'

interface GenerateVideoParams {
  storyboardId?: number
  dramaId?: number
  prompt: string
  model?: string
  referenceMode?: string
  includeAdjacentStoryboardReferences?: boolean
  imageUrl?: string
  firstFrameUrl?: string
  lastFrameUrl?: string
  referenceImageUrls?: string[]
  duration?: number
  aspectRatio?: string
  configId?: number
}

interface EnrichVideoOptions {
  provider?: string
}

export async function generateVideo(params: GenerateVideoParams): Promise<number> {
  const ts = now()
  const config = params.configId
    ? getConfigById(params.configId)
    : getActiveConfig('video')
  if (!config) throw new Error('No active video AI config')
  const enrichedParams = enrichVideoParams(params, { provider: config.provider })

  const res = db.insert(schema.videoGenerations).values({
    storyboardId: enrichedParams.storyboardId,
    dramaId: enrichedParams.dramaId,
    prompt: enrichedParams.prompt,
    model: enrichedParams.model || config.model,
    provider: config.provider,
    referenceMode: enrichedParams.referenceMode || 'none',
    imageUrl: enrichedParams.imageUrl,
    firstFrameUrl: enrichedParams.firstFrameUrl,
    lastFrameUrl: enrichedParams.lastFrameUrl,
    referenceImageUrls: enrichedParams.referenceImageUrls ? JSON.stringify(enrichedParams.referenceImageUrls) : null,
    duration: enrichedParams.duration || 5,
    aspectRatio: enrichedParams.aspectRatio || '16:9',
    status: 'processing',
    createdAt: ts,
    updatedAt: ts,
  }).run()

  const lastId = Number(res.lastInsertRowid)
  logTaskStart('VideoTask', 'enqueue', {
    id: lastId,
    provider: config.provider,
    storyboardId: params.storyboardId,
    dramaId: params.dramaId,
    referenceMode: params.referenceMode || 'none',
    duration: params.duration || 5,
  })
  logTaskPayload('VideoTask', 'enqueue params', {
    id: lastId,
    config: {
      provider: config.provider,
      model: config.model,
      baseUrl: config.baseUrl,
    },
    params: enrichedParams,
  })
  processVideoGeneration(lastId, config).catch(err => {
    logTaskError('VideoTask', 'process', { id: lastId, error: err.message })
    console.error(`Video generation ${lastId} failed:`, err)
  })
  return lastId
}

/**
 * 为视频生成补充角色/场景参考图和一致性提示词。
 */
export function enrichVideoParams(params: GenerateVideoParams, options: EnrichVideoOptions = {}): GenerateVideoParams {
  if (!params.storyboardId) return params
  const [storyboard] = db.select().from(schema.storyboards)
    .where(eq(schema.storyboards.id, params.storyboardId)).all()
  if (!storyboard) return params

  const [episode] = db.select().from(schema.episodes)
    .where(eq(schema.episodes.id, storyboard.episodeId)).all()
  const scene = storyboard.sceneId
    ? db.select().from(schema.scenes).where(eq(schema.scenes.id, storyboard.sceneId)).all()[0]
    : null
  const characterIds = ensureStoryboardCharacterBindings(storyboard)
  const characters = characterIds
    .map(characterId => db.select().from(schema.characters).where(eq(schema.characters.id, characterId)).all()[0])
    .filter(Boolean)
  assertCharactersHaveImages(characters)
  const adjacentRefs = findAdjacentStoryboardReferences(storyboard.id, storyboard.episodeId, storyboard.storyboardNumber, characterIds)
  const includeAdjacentStoryboardReferences = params.includeAdjacentStoryboardReferences === true

  const firstFrameUrl = params.firstFrameUrl || getStoryboardFirstFrame(storyboard) || undefined
  const lastFrameUrl = params.lastFrameUrl || getStoryboardLastFrame(storyboard) || undefined
  assertStoryboardHasFirstFrame(characters, firstFrameUrl)
  const referenceItems = mergeReferenceItems([
    { url: firstFrameUrl, kind: '当前镜头首帧' },
    { url: lastFrameUrl, kind: '当前镜头尾帧' },
    ...characters.map(character => ({ url: getCharacterImage(character), kind: `角色定妆图：${character.name}` })),
    ...characters.flatMap(character => parseReferenceImages(character.referenceImages).map(url => ({ url, kind: `角色补充参考图：${character.name}` }))),
    ...(includeAdjacentStoryboardReferences
      ? [
          { url: adjacentRefs.previousLastFrame, kind: '上一相邻分镜连续性帧' },
          { url: adjacentRefs.nextFirstFrame, kind: '下一相邻分镜连续性帧' },
        ]
      : []),
    { url: getSceneImage(scene), kind: scene ? `场景图：${scene.location || '当前场景'}` : '场景图' },
    ...parseReferenceImages(storyboard.referenceImages).map(url => ({ url, kind: '分镜补充参考图' })),
    ...(params.referenceImageUrls || []).map(url => ({ url, kind: '手动补充参考图' })),
  ])
  const referenceImageUrls = referenceItems.map(item => item.url)

  const referenceMode = params.referenceMode
    || (firstFrameUrl && lastFrameUrl ? 'first_last' : firstFrameUrl || params.imageUrl ? 'single' : referenceImageUrls.length ? 'multiple' : 'none')
  const promptReferenceItems = getVideoPromptReferenceItems(referenceItems, {
    provider: options.provider,
    referenceMode,
    firstFrameUrl,
    lastFrameUrl,
  })

  return {
    ...params,
    dramaId: params.dramaId || episode?.dramaId,
    prompt: buildConsistentVideoPrompt(params.prompt, {
      characters: characters.map(character => ({
        name: character.name,
        role: character.role || '',
        appearance: character.appearance || character.description || '',
      })),
      hasFirstFrame: !!firstFrameUrl,
      hasLastFrame: !!lastFrameUrl,
      location: storyboard.location || scene?.location || '',
      time: storyboard.time || scene?.time || '',
      hasPreviousFrame: includeAdjacentStoryboardReferences && !!adjacentRefs.previousLastFrame,
      hasNextFrame: includeAdjacentStoryboardReferences && !!adjacentRefs.nextFirstFrame,
      referenceItems: promptReferenceItems,
    }),
    referenceMode,
    imageUrl: params.imageUrl || firstFrameUrl,
    firstFrameUrl,
    lastFrameUrl,
    referenceImageUrls,
  }
}

/**
 * 查找同集相邻分镜参考帧，只有角色有交集才用于连续性参考。
 */
function findAdjacentStoryboardReferences(
  storyboardId: number,
  episodeId: number,
  storyboardNumber: number,
  characterIds: number[],
) {
  const previous = db.select().from(schema.storyboards)
    .where(and(
      eq(schema.storyboards.episodeId, episodeId),
      lt(schema.storyboards.storyboardNumber, storyboardNumber),
    ))
    .orderBy(desc(schema.storyboards.storyboardNumber))
    .limit(3)
    .all()
    .find(item => hasSharedStoryboardCharacter(storyboardId, item, characterIds))
  const next = db.select().from(schema.storyboards)
    .where(and(
      eq(schema.storyboards.episodeId, episodeId),
      gt(schema.storyboards.storyboardNumber, storyboardNumber),
    ))
    .orderBy(asc(schema.storyboards.storyboardNumber))
    .limit(3)
    .all()
    .find(item => hasSharedStoryboardCharacter(storyboardId, item, characterIds))

  return {
    previousLastFrame: previous ? getStoryboardLastFrame(previous) || getStoryboardFirstFrame(previous) || getStoryboardComposedImage(previous) : undefined,
    nextFirstFrame: next ? getStoryboardFirstFrame(next) || getStoryboardLastFrame(next) || getStoryboardComposedImage(next) : undefined,
  }
}

/**
 * 获取角色可用图片，兼容 image_url 和 local_path。
 */
function getCharacterImage(character: typeof schema.characters.$inferSelect | null | undefined) {
  return character?.imageUrl || character?.localPath || undefined
}

/**
 * 视频生成必须有角色定妆图，否则人物前后不一致概率极高。
 */
function assertCharactersHaveImages(characters: Array<typeof schema.characters.$inferSelect>) {
  const missing = characters.filter(character => !getCharacterImage(character))
  if (!missing.length) return
  throw new Error(`以下角色缺少定妆图，请先生成角色图后再生成视频：${missing.map(character => character.name).join('、')}`)
}

/**
 * 有角色的分镜必须先生成首帧，用首帧锁定人物和构图后再生成视频。
 */
function assertStoryboardHasFirstFrame(characters: Array<typeof schema.characters.$inferSelect>, firstFrameUrl: string | undefined) {
  if (!characters.length || firstFrameUrl) return
  throw new Error('当前分镜缺少首帧，请先生成首帧后再生成视频，避免视频模型重新生成不一致的人物。')
}

/**
 * 获取场景可用图片，兼容 image_url 和 local_path。
 */
function getSceneImage(scene: typeof schema.scenes.$inferSelect | null | undefined) {
  return scene?.imageUrl || scene?.localPath || undefined
}

/**
 * 获取分镜首帧。
 */
function getStoryboardFirstFrame(storyboard: typeof schema.storyboards.$inferSelect | null | undefined) {
  return storyboard?.firstFrameImage || undefined
}

/**
 * 获取分镜尾帧。
 */
function getStoryboardLastFrame(storyboard: typeof schema.storyboards.$inferSelect | null | undefined) {
  return storyboard?.lastFrameImage || undefined
}

/**
 * 获取分镜镜头图。
 */
function getStoryboardComposedImage(storyboard: typeof schema.storyboards.$inferSelect | null | undefined) {
  return storyboard?.composedImage || undefined
}

/**
 * 判断两个分镜是否有共同角色。
 */
function hasSharedStoryboardCharacter(
  currentStoryboardId: number,
  otherStoryboard: typeof schema.storyboards.$inferSelect,
  characterIds: number[],
) {
  if (!characterIds.length) return false
  if (currentStoryboardId === otherStoryboard.id) return false
  const otherIds = ensureStoryboardCharacterBindings(otherStoryboard)
  return otherIds.some(characterId => characterIds.includes(characterId))
}

/**
 * 合并参考图条目，去重并限制数量。
 */
function mergeReferenceItems(values: Array<{ url: string | null | undefined; kind: string }>) {
  const refs: Array<{ url: string; kind: string }> = []
  for (const value of values) {
    const url = String(value.url || '').trim()
    if (!url || refs.some(item => item.url === url)) continue
    refs.push({ url, kind: value.kind })
    if (refs.length >= 8) break
  }
  return refs
}

/**
 * 获取视频提示词中应该描述的参考图，保持与实际发送给模型的图片一致。
 */
function getVideoPromptReferenceItems(
  referenceItems: Array<{ url: string; kind: string }>,
  context: {
    provider?: string
    referenceMode?: string
    firstFrameUrl?: string
    lastFrameUrl?: string
  },
) {
  if (context.provider !== 'volcengine') return referenceItems
  if (context.referenceMode !== 'single' && context.referenceMode !== 'first_last') return referenceItems

  const sentUrls = new Set([context.firstFrameUrl, context.lastFrameUrl]
    .map(value => String(value || '').trim())
    .filter(Boolean))
  return referenceItems.filter(item => sentUrls.has(item.url))
}

/**
 * 解析 JSON 格式参考图字段。
 */
function parseReferenceImages(raw: string | null | undefined) {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.map(item => String(item || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

/**
 * 为视频提示词追加人物一致性约束。
 */
function buildConsistentVideoPrompt(prompt: string, context: {
  characters: Array<{ name: string; role: string; appearance: string }>
  hasFirstFrame: boolean
  hasLastFrame: boolean
  location: string
  time: string
  hasPreviousFrame: boolean
  hasNextFrame: boolean
  referenceItems: Array<{ url: string; kind: string }>
}) {
  const lines = [prompt || '']
  if (context.characters.length) {
    const characterText = context.characters
      .map(character => `${character.name}${character.role ? `（${character.role}）` : ''}${character.appearance ? `：${character.appearance}` : ''}`)
      .join('；')
    lines.push(`角色一致性：${characterText}。所有角色必须严格保持与当前首帧和连续性帧一致；角色脸型、五官、发型、服装、年龄感、体态不要变化。`)
    lines.push('身份锁定：以“当前镜头首帧”锁定人物外观、起始构图和动作，不要换脸、换衣服、换性别或把其他角色外观套用到绑定角色身上。')
  }
  if (context.location || context.time) {
    lines.push(`场景一致性：地点保持为${context.location || '当前场景'}，时间氛围保持为${context.time || '当前时间段'}，不要切换到无关环境。`)
  }
  if (context.hasFirstFrame || context.hasLastFrame) {
    lines.push('画面连续性：视频必须从首帧自然运动到尾帧，主体身份、服装、场景布局保持连续，不要换脸、换衣服、改变年龄或新增无关人物。')
  }
  if (context.hasPreviousFrame || context.hasNextFrame) {
    lines.push('跨镜头连续性：当前镜头与相邻镜头中相同角色必须保持同一人，延续相邻镜头的人物身份、脸型、发型、服装和妆容。')
  }
  lines.push(buildVideoReferenceGuide(context.referenceItems))
  lines.push('镜头一致性：保持同一电影写实风格、同一光线色调和稳定人物外观。')
  return lines.filter(Boolean).join('\n')
}

/**
 * 说明视频参考图顺序，帮助模型正确区分首尾帧、角色图和场景图。
 */
function buildVideoReferenceGuide(referenceItems: Array<{ url: string; kind: string }>) {
  if (!referenceItems.length) return ''
  const parts = referenceItems.map((item, index) => `第${index + 1}张为${item.kind}`)
  parts.push('视频运动和人物外观以当前首尾帧为最高优先级，场景图和补充图不得覆盖角色外观')
  return `参考图顺序：${parts.join('；')}。`
}

async function processVideoGeneration(id: number, config: AIConfig) {
  const adapter = getVideoAdapter(config.provider)

  try {
    const rows = db.select().from(schema.videoGenerations).where(eq(schema.videoGenerations.id, id)).all()
    const record = rows[0]
    if (!record) return
    logTaskProgress('VideoTask', 'build-request', {
      id,
      provider: config.provider,
      storyboardId: record.storyboardId,
      referenceMode: record.referenceMode,
    })

    const resolvedImageUrl = await normalizeVideoReferenceUrl(record.imageUrl)
    const resolvedFirstFrameUrl = await normalizeVideoReferenceUrl(record.firstFrameUrl)
    const resolvedLastFrameUrl = await normalizeVideoReferenceUrl(record.lastFrameUrl)
    const resolvedReferenceImageUrls = shouldSendVideoReferenceImages(config, record)
      ? await normalizeVideoReferenceUrls(record.referenceImageUrls)
      : []

    // 使用 Adapter 构建请求
    const { url, method, headers, body } = adapter.buildGenerateRequest(config, {
      id: record.id,
      model: record.model,
      prompt: record.prompt,
      referenceMode: record.referenceMode,
      imageUrl: resolvedImageUrl,
      firstFrameUrl: resolvedFirstFrameUrl,
      lastFrameUrl: resolvedLastFrameUrl,
      referenceImageUrls: resolvedReferenceImageUrls ? JSON.stringify(resolvedReferenceImageUrls) : null,
      duration: record.duration,
      aspectRatio: record.aspectRatio,
    })
    logTaskProgress('VideoTask', 'request', {
      id,
      provider: config.provider,
      method,
      url: redactUrl(url),
      model: record.model,
      referenceMode: record.referenceMode,
    })
    logTaskPayload('VideoTask', 'request payload', {
      id,
      method,
      url,
      headers,
      body,
    })

    const resp = await fetch(url, {
      method,
      headers,
      body: JSON.stringify(body),
    })

    if (!resp.ok) throw new Error(`API error ${resp.status}: ${await resp.text()}`)
    const result = await resp.json() as any

    const { isAsync, taskId, videoUrl } = adapter.parseGenerateResponse(result)

    if (!isAsync && videoUrl) {
      logTaskProgress('VideoTask', 'sync-complete', { id, videoUrl })
      // 同步模式
      await handleVideoComplete(id, videoUrl, record.duration, record.storyboardId)
      return
    }

    // 异步模式：更新 taskId，开始轮询
    db.update(schema.videoGenerations)
      .set({ taskId, status: 'processing', updatedAt: now() })
      .where(eq(schema.videoGenerations.id, id))
      .run()
    logTaskProgress('VideoTask', 'poll-start', { id, taskId, provider: config.provider })

    // Vidu 没有轮询端点，跳过轮询（依赖 Webhook 回调）
    if (adapter.provider === 'vidu') {
      logTaskProgress('VideoTask', 'webhook-wait', { id, taskId, provider: adapter.provider })
      return
    }

    pollVideoTask(id, config, taskId!, record.storyboardId)
  } catch (err: any) {
    logTaskError('VideoTask', 'process', { id, provider: config.provider, error: err.message })
    db.update(schema.videoGenerations)
      .set({ status: 'failed', errorMsg: err.message, updatedAt: now() })
      .where(eq(schema.videoGenerations.id, id))
      .run()
  }
}

async function normalizeVideoReferenceUrl(value: string | null | undefined): Promise<string | null> {
  const raw = String(value || '').trim()
  if (!raw) return null
  if (raw.startsWith('data:image/')) return raw
  if (raw.startsWith('static/') || raw.startsWith('/static/')) {
    const localPath = raw.startsWith('/static/') ? raw.slice(1) : raw
    return readVideoReferenceImage(localPath)
  }
  return raw
}

async function normalizeVideoReferenceUrls(raw: string | null | undefined): Promise<string[]> {
  if (!raw) return []
  let refs: string[] = []
  try {
    refs = JSON.parse(raw)
  } catch {
    refs = []
  }
  const normalized: string[] = []
  for (const item of Array.from(new Set(refs.map((value) => String(value || '').trim()).filter(Boolean)))) {
    const value = await normalizeVideoReferenceUrl(item)
    if (value) normalized.push(value)
  }
  return normalized
}

/**
 * 判断当前厂商是否能在视频请求中直接携带额外参考图。
 */
function shouldSendVideoReferenceImages(config: AIConfig, record: typeof schema.videoGenerations.$inferSelect) {
  if (config.provider !== 'volcengine') return true

  // 豆包 Seedance 1.5 Pro 支持首帧/尾帧图生视频，但不能和 reference_image 混用。
  if (record.referenceMode === 'single' || record.referenceMode === 'first_last') return false
  return true
}

/**
 * 读取并压缩视频参考图；失败时阻断生成，避免少传角色图导致人物不一致。
 */
async function readVideoReferenceImage(localPath: string) {
  try {
    return await readImageAsCompressedDataUrl(localPath, {
      maxWidth: 768,
      maxHeight: 768,
      quality: 68,
    })
  } catch (err) {
    const message = `参考图读取失败：${localPath}，请重新生成或修复该参考图后再生成视频`
    logTaskWarn('VideoTask', 'reference-read-failed', { path: localPath, error: (err as Error).message })
    throw new Error(message)
  }
}

async function pollVideoTask(id: number, config: AIConfig, taskId: string, storyboardId?: number | null) {
  const adapter = getVideoAdapter(config.provider)

  for (let i = 0; i < 300; i++) {
    await new Promise(r => setTimeout(r, 10000))
    try {
      const { url, method, headers } = adapter.buildPollRequest(config, taskId)
      logTaskProgress('VideoTask', 'poll-request', {
        id,
        taskId,
        provider: config.provider,
        method,
        url: redactUrl(url),
        attempt: i + 1,
      })
      const resp = await fetch(url, { method, headers })
      if (!resp.ok) continue
      const result = await resp.json() as any

      const pollResp = adapter.parsePollResponse(result)

      if (pollResp.status === 'completed' && pollResp.videoUrl) {
        logTaskSuccess('VideoTask', 'poll-complete', { id, taskId, videoUrl: pollResp.videoUrl })
        await handleVideoComplete(id, pollResp.videoUrl, null, storyboardId)
        return
      }
      if (pollResp.status === 'failed') {
        logTaskError('VideoTask', 'poll-failed', { id, taskId, error: pollResp.error || 'Video generation failed' })
        throw new Error(pollResp.error || 'Video generation failed')
      }
    } catch (err: any) {
      if (i === 299) {
        logTaskError('VideoTask', 'poll-timeout', { id, taskId, error: err.message })
        db.update(schema.videoGenerations)
          .set({ status: 'failed', errorMsg: `Timeout: ${err.message}`, updatedAt: now() })
          .where(eq(schema.videoGenerations.id, id))
          .run()
        return
      }
      logTaskWarn('VideoTask', 'poll-retry', { id, taskId, attempt: i + 1, error: err.message })
    }
  }
}

async function handleVideoComplete(id: number, videoUrl: string, duration: number | null | undefined, storyboardId?: number | null) {
  const localPath = await downloadFile(videoUrl, 'videos')
  db.update(schema.videoGenerations)
    .set({ videoUrl, localPath, status: 'completed', completedAt: now(), updatedAt: now() })
    .where(eq(schema.videoGenerations.id, id))
    .run()
  logTaskSuccess('VideoTask', 'downloaded', { id, localPath, storyboardId, duration })

  if (storyboardId) {
    db.update(schema.storyboards)
      .set({
        videoUrl: localPath,
        duration: duration || undefined,
        updatedAt: now(),
      })
      .where(eq(schema.storyboards.id, storyboardId))
      .run()
    invalidateDerivedVideosAfterStoryboardVideo(storyboardId)
  }
}
