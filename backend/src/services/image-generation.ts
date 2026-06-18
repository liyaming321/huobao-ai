import { db, schema } from '../db/index.js'
import { and, eq, lt, gt, desc, asc } from 'drizzle-orm'
import { getActiveConfig, getConfigById } from './ai.js'
import { now } from '../utils/response.js'
import { downloadFile, readImageAsCompressedDataUrl, saveBase64Image } from '../utils/storage.js'
import { getImageAdapter } from './adapters/registry'
import type { AIConfig } from './adapters/types'
import { ensureStoryboardCharacterBindings } from './storyboard-character-binding.js'
import { invalidateStoryboardVideoAfterFrameChange } from './video-consistency-state.js'
import { logTaskError, logTaskPayload, logTaskProgress, logTaskStart, logTaskSuccess, logTaskWarn, redactUrl } from '../utils/task-logger.js'

interface GenerateImageParams {
  storyboardId?: number
  dramaId?: number
  sceneId?: number
  characterId?: number
  prompt: string
  model?: string
  size?: string
  referenceImages?: string[]
  frameType?: string
  configId?: number
}

export async function generateImage(params: GenerateImageParams): Promise<number> {
  const ts = now()
  const config = params.configId
    ? getConfigById(params.configId)
    : getActiveConfig('image')
  if (!config) throw new Error('No active image AI config')
  const enrichedParams = enrichImageParams(params)

  const res = db.insert(schema.imageGenerations).values({
    storyboardId: enrichedParams.storyboardId,
    dramaId: enrichedParams.dramaId,
    sceneId: enrichedParams.sceneId,
    characterId: enrichedParams.characterId,
    prompt: enrichedParams.prompt,
    model: enrichedParams.model || config.model,
    provider: config.provider,
    size: enrichedParams.size || '1920x1080',
    frameType: enrichedParams.frameType,
    referenceImages: enrichedParams.referenceImages ? JSON.stringify(enrichedParams.referenceImages) : null,
    status: 'processing',
    createdAt: ts,
    updatedAt: ts,
  }).run()

  const lastId = Number(res.lastInsertRowid)
  logTaskStart('ImageTask', 'enqueue', {
    id: lastId,
    provider: config.provider,
    storyboardId: params.storyboardId,
    sceneId: params.sceneId,
    characterId: params.characterId,
    frameType: params.frameType,
    model: params.model || config.model,
  })
  logTaskPayload('ImageTask', 'enqueue params', {
    id: lastId,
    config: {
      provider: config.provider,
      model: config.model,
      baseUrl: config.baseUrl,
    },
    params,
  })
  logTaskPayload('ImageTask', 'enriched params', {
    id: lastId,
    params: enrichedParams,
  })
  processImageGeneration(lastId, config).catch(err => {
    logTaskError('ImageTask', 'process', { id: lastId, error: err.message })
    console.error(`Image generation ${lastId} failed:`, err)
  })
  return lastId
}

/**
 * 为分镜图片生成补充角色/场景参考图和一致性提示词。
 */
export function enrichImageParams(params: GenerateImageParams): GenerateImageParams {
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
  assertStoryboardCharactersHaveImages(params.frameType, characters)
  const adjacentRefs = findAdjacentStoryboardReferences(storyboard.id, storyboard.episodeId, storyboard.storyboardNumber, characterIds)
  const continuityFrames = params.frameType === 'first_frame'
    ? [getStoryboardLastFrame(storyboard), adjacentRefs.previousLastFrame, adjacentRefs.nextFirstFrame]
    : params.frameType === 'last_frame'
      ? [getStoryboardFirstFrame(storyboard), adjacentRefs.previousLastFrame, adjacentRefs.nextFirstFrame]
      : [getStoryboardFirstFrame(storyboard), getStoryboardLastFrame(storyboard), adjacentRefs.previousLastFrame, adjacentRefs.nextFirstFrame]
  const excludedCurrentFrame = params.frameType === 'first_frame'
    ? getStoryboardFirstFrame(storyboard)
    : params.frameType === 'last_frame'
      ? getStoryboardLastFrame(storyboard)
      : undefined
  const referenceItems = mergeImageReferenceItems([
    ...characters.map(character => ({ url: getCharacterImage(character), kind: `角色定妆图：${character.name}` })),
    ...continuityFrames.map(url => ({ url, kind: '连续性帧' })),
    ...characters.flatMap(character => parseImageReferences(character.referenceImages).map(url => ({ url, kind: `角色补充参考图：${character.name}` }))),
    { url: getSceneImage(scene), kind: scene ? `场景图：${scene.location || '当前场景'}` : '场景图' },
    ...parseImageReferences(storyboard.referenceImages).map(url => ({ url, kind: '分镜补充参考图' })),
    ...(params.referenceImages || []).map(url => ({ url, kind: '手动补充参考图' })),
  ], excludedCurrentFrame ? [excludedCurrentFrame] : [])
  const referenceImages = referenceItems.map(item => item.url)

  return {
    ...params,
    dramaId: params.dramaId || episode?.dramaId,
    sceneId: params.sceneId || storyboard.sceneId || undefined,
    prompt: buildConsistentImagePrompt(params.prompt, {
      frameType: params.frameType || '',
      characters: characters.map(character => ({
        name: character.name,
        role: character.role || '',
        appearance: character.appearance || character.description || '',
      })),
      location: storyboard.location || scene?.location || '',
      time: storyboard.time || scene?.time || '',
      hasReferenceImages: referenceImages.length > 0,
      hasPreviousFrame: !!adjacentRefs.previousLastFrame,
      hasNextFrame: !!adjacentRefs.nextFirstFrame,
      referenceItems,
    }),
    referenceImages,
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
 * 分镜首尾帧生成必须有角色定妆图，否则后续视频会放大人物漂移。
 */
function assertStoryboardCharactersHaveImages(frameType: string | undefined, characters: Array<typeof schema.characters.$inferSelect>) {
  if (frameType !== 'first_frame' && frameType !== 'last_frame') return
  const missing = characters.filter(character => !getCharacterImage(character))
  if (!missing.length) return
  throw new Error(`以下角色缺少定妆图，请先生成角色图后再生成首尾帧：${missing.map(character => character.name).join('、')}`)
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
 * 合并图片参考图，去重并控制数量，避免请求体过大。
 */
function mergeImageReferenceItems(values: Array<{ url: string | null | undefined; kind: string }>, exclude: string[] = []) {
  const refs: Array<{ url: string; kind: string }> = []
  const excluded = new Set(exclude.map(item => String(item || '').trim()).filter(Boolean))
  for (const value of values) {
    const url = String(value.url || '').trim()
    if (excluded.has(url)) continue
    if (!url || refs.some(item => item.url === url)) continue
    refs.push({ url, kind: value.kind })
    if (refs.length >= 8) break
  }
  return refs
}

/**
 * 解析 JSON 字符串格式的图片参考图。
 */
function parseImageReferences(raw: string | null | undefined) {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.map(item => String(item || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

/**
 * 为首帧/尾帧图片提示词追加人物和场景一致性约束。
 */
function buildConsistentImagePrompt(prompt: string, context: {
  frameType: string
  characters: Array<{ name: string; role: string; appearance: string }>
  location: string
  time: string
  hasReferenceImages: boolean
  hasPreviousFrame: boolean
  hasNextFrame: boolean
  referenceItems: Array<{ url: string; kind: string }>
}) {
  const lines = [prompt || '']
  if (context.characters.length) {
    const characterText = context.characters
      .map(character => `${character.name}${character.role ? `（${character.role}）` : ''}${character.appearance ? `：${character.appearance}` : ''}`)
      .join('；')
    lines.push(`角色一致性：${characterText}。必须严格参考绑定角色定妆图，保持脸型、发型、服装、年龄感、体态一致，不要换脸、换性别、换衣服或新增无关人物。`)
    lines.push('身份锁定：如果参考图之间存在差异，以“角色定妆图”锁定人物外观，以相邻镜头画面锁定连续动作和构图，不要把场景图或补充图中的人物误当成绑定角色。')
  }
  if (context.location || context.time) {
    lines.push(`场景一致性：地点保持为${context.location || '当前场景'}，时间氛围保持为${context.time || '当前时间段'}，不要切换到无关环境。`)
  }
  if (context.frameType === 'first_frame') {
    lines.push('首帧要求：这是视频起始关键帧，人物身份和服装必须能作为后续视频生成的稳定参考。')
  } else if (context.frameType === 'last_frame') {
    lines.push('尾帧要求：这是视频结束关键帧，必须延续首帧的人物身份、服装、场景布局和画面风格。')
  }
  if (context.hasReferenceImages) {
    lines.push('参考图要求：优先保持参考图中的人物外观、服装和场景，不要重新设计角色。')
    lines.push(buildImageReferenceGuide(context.referenceItems))
  }
  if (context.hasPreviousFrame || context.hasNextFrame) {
    lines.push('跨镜头连续性：若参考图中包含相邻镜头画面，当前角色必须延续相邻镜头的人物身份、发型、服装和妆容。')
  }
  return lines.filter(Boolean).join('\n')
}

/**
 * 说明图片参考图顺序，帮助模型正确理解角色图和连续性帧。
 */
function buildImageReferenceGuide(referenceItems: Array<{ url: string; kind: string }>) {
  if (!referenceItems.length) return ''
  const parts = referenceItems.map((item, index) => `第${index + 1}张为${item.kind}`)
  parts.push('人物外观以角色定妆图为最高优先级，场景图和补充图不得覆盖角色脸型、发型、服装和年龄感')
  return `参考图顺序：${parts.join('；')}。`
}

async function processImageGeneration(id: number, config: AIConfig) {
  const adapter = getImageAdapter(config.provider)

  try {
    const rows = db.select().from(schema.imageGenerations).where(eq(schema.imageGenerations.id, id)).all()
    const record = rows[0]
    if (!record) return
    logTaskProgress('ImageTask', 'build-request', {
      id,
      provider: config.provider,
      storyboardId: record.storyboardId,
      sceneId: record.sceneId,
      characterId: record.characterId,
      frameType: record.frameType,
    })

    // 使用 Adapter 构建请求
    const resolvedReferenceImages = await normalizeReferenceImages(record.referenceImages)
    const { url, method, headers, body } = adapter.buildGenerateRequest(config, {
      id: record.id,
      model: record.model,
      prompt: record.prompt,
      size: record.size,
      frameType: record.frameType,
      referenceImages: resolvedReferenceImages ? JSON.stringify(resolvedReferenceImages) : null,
    })
    logTaskProgress('ImageTask', 'request', {
      id,
      provider: config.provider,
      method,
      url: redactUrl(url),
      model: record.model,
    })
    logTaskPayload('ImageTask', 'request payload', {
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
      signal: AbortSignal.timeout(600_000),
    })

    if (!resp.ok) throw new Error(`API error ${resp.status}: ${await resp.text()}`)
    const result = await resp.json() as any
    logTaskPayload('ImageTask', 'response payload', {
      id,
      provider: config.provider,
      result,
    })

    const { isAsync, taskId, imageUrl } = adapter.parseGenerateResponse(result)

    if (!isAsync && imageUrl) {
      logTaskProgress('ImageTask', 'sync-complete', { id, imageUrl })
      // 同步模式：直接下载图片
      await handleImageComplete(id, config.provider, imageUrl)
      return
    }

    if (!isAsync && !imageUrl) {
      // 同步模式但无 URL（Gemini 等返回 base64）
      const b64 = adapter.extractImageBase64(result)
      if (b64) {
        logTaskProgress('ImageTask', 'sync-base64-complete', { id, mimeType: b64.mimeType })
        await handleImageCompleteBase64(id, config.provider, b64.data, b64.mimeType)
        return
      }
      throw new Error('No image URL or base64 data in response')
    }

    // 异步模式：更新 taskId，开始轮询
    db.update(schema.imageGenerations)
      .set({ taskId, status: 'processing', updatedAt: now() })
      .where(eq(schema.imageGenerations.id, id))
      .run()
    logTaskProgress('ImageTask', 'poll-start', { id, taskId, provider: config.provider })
    pollImageTask(id, config, taskId!)
  } catch (err: any) {
    logTaskError('ImageTask', 'process', { id, provider: config.provider, error: err.message })
    db.update(schema.imageGenerations)
      .set({ status: 'failed', errorMsg: err.message, updatedAt: now() })
      .where(eq(schema.imageGenerations.id, id))
      .run()
  }
}

async function normalizeReferenceImages(raw: string | null | undefined): Promise<string[]> {
  if (!raw) return []
  let refs: string[] = []
  try {
    refs = JSON.parse(raw)
  } catch {
    refs = []
  }

  const deduped = Array.from(
    new Set(
      refs
        .map((item) => String(item || '').trim())
        .filter(Boolean),
    ),
  )

  const normalized: string[] = []
  for (const value of deduped) {
    if (value.startsWith('data:image/')) {
      normalized.push(value)
      continue
    }
    if (value.startsWith('static/') || value.startsWith('/static/')) {
      const localPath = value.startsWith('/static/') ? value.slice(1) : value
      normalized.push(await readImageReference(localPath))
      continue
    }
    normalized.push(value)
  }

  return normalized.slice(0, 8)
}

/**
 * 读取并压缩图片参考图；失败时阻断生成，避免缺少角色定妆图继续出图。
 */
async function readImageReference(localPath: string) {
  try {
    return await readImageAsCompressedDataUrl(localPath, {
      maxWidth: 768,
      maxHeight: 768,
      quality: 68,
    })
  } catch (err) {
    const message = `参考图读取失败：${localPath}，请重新生成或修复该参考图后再生成图片`
    logTaskWarn('ImageTask', 'reference-read-failed', { path: localPath, error: (err as Error).message })
    throw new Error(message)
  }
}

async function pollImageTask(id: number, config: AIConfig, taskId: string) {
  const adapter = getImageAdapter(config.provider)
  const startedAt = Date.now()
  const maxDurationMs = 600_000

  for (let i = 0; i < 120; i++) {
    if (Date.now() - startedAt >= maxDurationMs) {
      logTaskError('ImageTask', 'poll-timeout', { id, taskId, error: 'Polling exceeded 10 minutes' })
      db.update(schema.imageGenerations)
        .set({ status: 'failed', errorMsg: 'Timeout: Polling exceeded 10 minutes', updatedAt: now() })
        .where(eq(schema.imageGenerations.id, id))
        .run()
      return
    }
    await new Promise(r => setTimeout(r, 5000))
    if (Date.now() - startedAt >= maxDurationMs) {
      logTaskError('ImageTask', 'poll-timeout', { id, taskId, error: 'Polling exceeded 10 minutes' })
      db.update(schema.imageGenerations)
        .set({ status: 'failed', errorMsg: 'Timeout: Polling exceeded 10 minutes', updatedAt: now() })
        .where(eq(schema.imageGenerations.id, id))
        .run()
      return
    }
    try {
      const { url, method, headers } = adapter.buildPollRequest(config, taskId)
      logTaskProgress('ImageTask', 'poll-request', {
        id,
        taskId,
        provider: config.provider,
        method,
        url: redactUrl(url),
        attempt: i + 1,
      })
      const remainingMs = Math.max(1_000, maxDurationMs - (Date.now() - startedAt))
      const resp = await fetch(url, {
        method,
        headers,
        signal: AbortSignal.timeout(remainingMs),
      })
      if (!resp.ok) continue
      const result = await resp.json() as any

      const pollResp = adapter.parsePollResponse(result)

      if (pollResp.status === 'completed' && pollResp.imageUrl) {
        logTaskSuccess('ImageTask', 'poll-complete', { id, taskId, imageUrl: pollResp.imageUrl })
        await handleImageComplete(id, config.provider, pollResp.imageUrl)
        return
      }
      if (pollResp.status === 'completed' && adapter.provider === 'gemini') {
        // Gemini 可能返回 base64
        const b64 = adapter.extractImageBase64(result)
        if (b64) {
          logTaskSuccess('ImageTask', 'poll-base64-complete', { id, taskId, mimeType: b64.mimeType })
          await handleImageCompleteBase64(id, config.provider, b64.data, b64.mimeType)
          return
        }
      }
      if (pollResp.status === 'failed') {
        logTaskError('ImageTask', 'poll-failed', { id, taskId, error: pollResp.error || 'Generation failed' })
        throw new Error(pollResp.error || 'Generation failed')
      }
    } catch (err: any) {
      if (i === 119 || Date.now() - startedAt >= maxDurationMs) {
        logTaskError('ImageTask', 'poll-timeout', { id, taskId, error: err.message })
        db.update(schema.imageGenerations)
          .set({ status: 'failed', errorMsg: `Timeout: ${err.message}`, updatedAt: now() })
          .where(eq(schema.imageGenerations.id, id))
          .run()
        return
      }
      logTaskWarn('ImageTask', 'poll-retry', { id, taskId, attempt: i + 1, error: err.message })
    }
  }
}

async function handleImageComplete(id: number, provider: string, imageUrl: string) {
  const localPath = await downloadFile(imageUrl, 'images')
  const rows = db.select().from(schema.imageGenerations).where(eq(schema.imageGenerations.id, id)).all()
  const record = rows[0]

  db.update(schema.imageGenerations)
    .set({ imageUrl, localPath, status: 'completed', updatedAt: now() })
    .where(eq(schema.imageGenerations.id, id))
    .run()
  logTaskSuccess('ImageTask', 'downloaded', { id, provider, localPath })

  // 更新关联表
  if (record?.storyboardId) {
    const sbUpdate: Record<string, any> = { updatedAt: now() }
    if (record.frameType === 'first_frame') sbUpdate.firstFrameImage = localPath
    else if (record.frameType === 'last_frame') sbUpdate.lastFrameImage = localPath
    else sbUpdate.composedImage = localPath
    db.update(schema.storyboards).set(sbUpdate).where(eq(schema.storyboards.id, record.storyboardId)).run()
    invalidateStoryboardVideoIfFrameChanged(record.storyboardId, record.frameType)
  }
  if (record?.characterId) {
    db.update(schema.characters).set({ imageUrl: localPath, updatedAt: now() }).where(eq(schema.characters.id, record.characterId)).run()
  }
  if (record?.sceneId) {
    db.update(schema.scenes).set({ imageUrl: localPath, status: 'completed', updatedAt: now() }).where(eq(schema.scenes.id, record.sceneId)).run()
  }
}

async function handleImageCompleteBase64(id: number, provider: string, base64Data: string, mimeType: string) {
  const localPath = await saveBase64Image(base64Data, mimeType, 'images')
  const rows = db.select().from(schema.imageGenerations).where(eq(schema.imageGenerations.id, id)).all()
  const record = rows[0]

  db.update(schema.imageGenerations)
    .set({ localPath, status: 'completed', updatedAt: now() })
    .where(eq(schema.imageGenerations.id, id))
    .run()
  logTaskSuccess('ImageTask', 'saved-base64', { id, provider, mimeType, localPath })

  // 更新关联表
  if (record?.storyboardId) {
    const sbUpdate: Record<string, any> = { updatedAt: now() }
    if (record.frameType === 'first_frame') sbUpdate.firstFrameImage = localPath
    else if (record.frameType === 'last_frame') sbUpdate.lastFrameImage = localPath
    else sbUpdate.composedImage = localPath
    db.update(schema.storyboards).set(sbUpdate).where(eq(schema.storyboards.id, record.storyboardId)).run()
    invalidateStoryboardVideoIfFrameChanged(record.storyboardId, record.frameType)
  }
  if (record?.characterId) {
    db.update(schema.characters).set({ imageUrl: localPath, updatedAt: now() }).where(eq(schema.characters.id, record.characterId)).run()
  }
  if (record?.sceneId) {
    db.update(schema.scenes).set({ imageUrl: localPath, status: 'completed', updatedAt: now() }).where(eq(schema.scenes.id, record.sceneId)).run()
  }
}

/**
 * 首帧或尾帧变化后，清空旧视频和合成结果，避免继续播放旧人物版本。
 */
function invalidateStoryboardVideoIfFrameChanged(storyboardId: number, frameType: string | null | undefined) {
  if (frameType !== 'first_frame' && frameType !== 'last_frame') return
  invalidateStoryboardVideoAfterFrameChange(storyboardId)
}
