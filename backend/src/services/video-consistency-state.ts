import { desc, eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { now } from '../utils/response.js'
import { getStoryboardCharacterIds } from './storyboard-character-binding.js'

type StoryboardRecord = typeof schema.storyboards.$inferSelect

export interface StoryboardVideoConsistency {
  videoNeedsRegeneration: boolean
  videoConsistencyStatus: 'missing' | 'ready' | 'stale'
  videoConsistencyMessage: string
  latestVideoGenerationId: number | null
}

export interface StoryboardFirstFrameReferenceConsistency {
  firstFrameNeedsRegeneration: boolean
  firstFrameConsistencyStatus: 'missing' | 'ready' | 'stale'
  firstFrameConsistencyMessage: string
  latestFirstFrameGenerationId: number | null
  hasCharacterAnchoredFirstFrame: boolean
  missingFirstFrameRoleReferences: string[]
  firstFrameReferenceCount: number
}

/**
 * 判断分镜现有视频是否使用了当前角色定妆图或角色锚定首帧。
 */
export function getStoryboardVideoConsistency(storyboard: StoryboardRecord, characterIds: number[]): StoryboardVideoConsistency {
  if (!storyboard.videoUrl) {
    return buildVideoConsistency(false, 'missing', '尚未生成视频', null)
  }
  if (!characterIds.length) {
    return buildVideoConsistency(false, 'ready', '当前视频无需角色参考校验', null)
  }

  const latestVideo = db.select().from(schema.videoGenerations)
    .where(eq(schema.videoGenerations.storyboardId, storyboard.id))
    .orderBy(desc(schema.videoGenerations.id))
    .all()
    .find(record => record.status === 'completed')

  if (!latestVideo) {
    return buildVideoConsistency(true, 'stale', '现有视频缺少可校验的生成记录，请重新生成视频', null)
  }

  const currentVideoUrl = String(storyboard.videoUrl || '').trim()
  const latestLocalPath = String(latestVideo.localPath || '').trim()
  if (latestLocalPath && currentVideoUrl && latestLocalPath !== currentVideoUrl) {
    return buildVideoConsistency(
      true,
      'stale',
      '当前分镜视频不是最新生成的视频，请重新生成视频',
      latestVideo.id,
    )
  }

  const referenceUrls = new Set(getVideoGenerationInputReferenceUrls(latestVideo))

  const firstFrame = String(storyboard.firstFrameImage || '').trim()
  const missingReasons: string[] = []
  if (firstFrame && !referenceUrls.has(firstFrame)) {
    missingReasons.push('当前首帧')
  }

  const characterImages = getCharacterImages(characterIds)
  const missingCharacterNames = characterImages
    .filter(character => !referenceUrls.has(character.imageUrl))
    .map(character => character.name)
  const firstFrameConsistency = getStoryboardFirstFrameReferenceConsistency(storyboard, characterIds)
  const hasDirectRoleReference = !missingCharacterNames.length
  const hasAnchoredFirstFrame = !firstFrame || firstFrameConsistency.hasCharacterAnchoredFirstFrame

  if (missingCharacterNames.length && !hasAnchoredFirstFrame) {
    missingReasons.push(`角色定妆图：${missingCharacterNames.join('、')}`)
  }
  if (firstFrameConsistency.firstFrameNeedsRegeneration) {
    missingReasons.push(firstFrameConsistency.firstFrameConsistencyMessage)
  }

  if (missingReasons.length) {
    return buildVideoConsistency(
      true,
      'stale',
      `现有视频未使用最新一致性参考（缺少${missingReasons.join('、')}），请重新生成视频`,
      latestVideo.id,
    )
  }

  const message = hasDirectRoleReference
    ? '当前视频已直接使用角色定妆图和首帧参考'
    : '当前视频已使用由角色定妆图锚定的首帧参考'
  return buildVideoConsistency(false, 'ready', message, latestVideo.id)
}

/**
 * 判断分镜是否拥有可继续合成/拼接的有效视频。
 */
export function hasConsistentStoryboardVideo(storyboard: StoryboardRecord) {
  if (!storyboard.videoUrl) return false
  return !getStoryboardVideoConsistency(storyboard, getStoryboardCharacterIds(storyboard.id)).videoNeedsRegeneration
}

/**
 * 如果现有视频已过期，清理旧合成和旧整集，避免导出页继续展示旧结果。
 */
export function invalidateDerivedVideosIfStoryboardVideoStale(storyboard: StoryboardRecord, characterIds: number[]) {
  const consistency = getStoryboardVideoConsistency(storyboard, characterIds)
  if (!consistency.videoNeedsRegeneration) return consistency

  if (storyboard.composedVideoUrl || storyboard.status === 'compose_completed') {
    db.update(schema.storyboards)
      .set({
        composedVideoUrl: null,
        status: 'pending',
        updatedAt: now(),
      })
      .where(eq(schema.storyboards.id, storyboard.id))
      .run()
  }

  invalidateEpisodeMerge(storyboard.episodeId, consistency.videoConsistencyMessage)
  return consistency
}

/**
 * 校验当前首帧是否由绑定角色定妆图生成。
 */
export function getStoryboardFirstFrameReferenceConsistency(
  storyboard: StoryboardRecord,
  characterIds: number[],
): StoryboardFirstFrameReferenceConsistency {
  if (!characterIds.length) {
    return buildFirstFrameConsistency(false, 'ready', '当前首帧无需角色参考校验', null, true, [], 0)
  }

  const firstFrame = String(storyboard.firstFrameImage || '').trim()
  if (!firstFrame) {
    return buildFirstFrameConsistency(true, 'missing', '当前分镜缺少首帧，请先生成首帧', null, false, [], 0)
  }

  const latestFirstFrame = db.select().from(schema.imageGenerations)
    .where(eq(schema.imageGenerations.storyboardId, storyboard.id))
    .orderBy(desc(schema.imageGenerations.id))
    .all()
    .find(record => {
      if (record.status !== 'completed' || record.frameType !== 'first_frame') return false
      const generatedUrls = [
        record.localPath,
        record.imageUrl,
      ].map(value => String(value || '').trim()).filter(Boolean)
      return generatedUrls.includes(firstFrame)
    })

  if (!latestFirstFrame) {
    return buildFirstFrameConsistency(
      true,
      'stale',
      '当前首帧缺少可校验的角色参考记录，请重新生成首帧',
      null,
      false,
      [],
      0,
    )
  }

  const referenceUrls = new Set(parseVideoReferenceUrls(latestFirstFrame.referenceImages))
  const characterImages = getCharacterImages(characterIds)
  const missingCharacterNames = characterImages
    .filter(character => !referenceUrls.has(character.imageUrl))
    .map(character => character.name)

  if (missingCharacterNames.length) {
    return buildFirstFrameConsistency(
      true,
      'stale',
      `当前首帧未使用绑定角色定妆图（缺少${missingCharacterNames.join('、')}），请重新生成首帧`,
      latestFirstFrame.id,
      false,
      missingCharacterNames,
      referenceUrls.size,
    )
  }

  return buildFirstFrameConsistency(
    false,
    'ready',
    '当前首帧已使用绑定角色定妆图',
    latestFirstFrame.id,
    true,
    [],
    referenceUrls.size,
  )
}

/**
 * 构建分镜视频一致性返回值。
 */
function buildVideoConsistency(
  videoNeedsRegeneration: boolean,
  videoConsistencyStatus: StoryboardVideoConsistency['videoConsistencyStatus'],
  videoConsistencyMessage: string,
  latestVideoGenerationId: number | null,
): StoryboardVideoConsistency {
  return {
    videoNeedsRegeneration,
    videoConsistencyStatus,
    videoConsistencyMessage,
    latestVideoGenerationId,
  }
}

/**
 * 构建首帧角色参考一致性返回值。
 */
function buildFirstFrameConsistency(
  firstFrameNeedsRegeneration: boolean,
  firstFrameConsistencyStatus: StoryboardFirstFrameReferenceConsistency['firstFrameConsistencyStatus'],
  firstFrameConsistencyMessage: string,
  latestFirstFrameGenerationId: number | null,
  hasCharacterAnchoredFirstFrame: boolean,
  missingFirstFrameRoleReferences: string[],
  firstFrameReferenceCount: number,
): StoryboardFirstFrameReferenceConsistency {
  return {
    firstFrameNeedsRegeneration,
    firstFrameConsistencyStatus,
    firstFrameConsistencyMessage,
    latestFirstFrameGenerationId,
    hasCharacterAnchoredFirstFrame,
    missingFirstFrameRoleReferences,
    firstFrameReferenceCount,
  }
}

/**
 * 获取绑定角色的可用定妆图。
 */
function getCharacterImages(characterIds: number[]) {
  return characterIds
    .map(characterId => db.select().from(schema.characters).where(eq(schema.characters.id, characterId)).all()[0])
    .filter(Boolean)
    .map(character => ({
      id: character.id,
      name: character.name,
      imageUrl: String(character.imageUrl || character.localPath || '').trim(),
    }))
    .filter(character => character.imageUrl)
}

/**
 * 解析视频任务中的参考图字段。
 */
function parseVideoReferenceUrls(raw: string | null | undefined) {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.map(item => String(item || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

/**
 * 获取视频任务实际发送给模型的图片输入。
 */
export function getVideoGenerationInputReferenceUrls(record: typeof schema.videoGenerations.$inferSelect) {
  const extraRefs = shouldTreatVideoReferenceImagesAsSent(record)
    ? parseVideoReferenceUrls(record.referenceImageUrls)
    : []
  return Array.from(new Set([
    ...extraRefs,
    record.imageUrl,
    record.firstFrameUrl,
    record.lastFrameUrl,
  ].map(value => String(value || '').trim()).filter(Boolean)))
}

/**
 * 判断 reference_image_urls 是否实际进入视频模型请求。
 */
function shouldTreatVideoReferenceImagesAsSent(record: typeof schema.videoGenerations.$inferSelect) {
  if (record.provider !== 'volcengine') return true

  // 豆包 Seedance 首帧/尾帧模式不能混传 reference_image，字段只作为诊断追踪保存。
  return record.referenceMode !== 'single' && record.referenceMode !== 'first_last'
}

/**
 * 新镜头视频完成后，失效旧合成片段和整集成片。
 */
export function invalidateDerivedVideosAfterStoryboardVideo(storyboardId: number) {
  const [storyboard] = db.select().from(schema.storyboards)
    .where(eq(schema.storyboards.id, storyboardId))
    .all()
  if (!storyboard) return

  db.update(schema.storyboards)
    .set({
      composedVideoUrl: null,
      status: 'pending',
      updatedAt: now(),
    })
    .where(eq(schema.storyboards.id, storyboardId))
    .run()

  invalidateEpisodeMerge(storyboard.episodeId, '分镜视频已重生成，请重新合成并拼接整集')
}

/**
 * 首帧/尾帧变化后，失效旧视频和后续合成产物。
 */
export function invalidateStoryboardVideoAfterFrameChange(storyboardId: number) {
  const [storyboard] = db.select().from(schema.storyboards)
    .where(eq(schema.storyboards.id, storyboardId))
    .all()
  if (!storyboard) return

  db.update(schema.storyboards)
    .set({
      videoUrl: null,
      composedVideoUrl: null,
      status: 'pending',
      updatedAt: now(),
    })
    .where(eq(schema.storyboards.id, storyboardId))
    .run()

  db.update(schema.videoGenerations)
    .set({
      status: 'stale',
      errorMsg: '分镜首帧或尾帧已重生成，请重新生成视频',
      updatedAt: now(),
    })
    .where(eq(schema.videoGenerations.storyboardId, storyboardId))
    .run()

  invalidateEpisodeMerge(storyboard.episodeId, '分镜首帧或尾帧已重生成，请重新生成视频、重新合成并拼接整集')
}

/**
 * 失效整集成片，避免页面继续播放旧结果。
 */
export function invalidateEpisodeMerge(episodeId: number, reason: string) {
  const [episode] = db.select().from(schema.episodes)
    .where(eq(schema.episodes.id, episodeId))
    .all()
  if (episode?.videoUrl) {
    db.update(schema.episodes)
      .set({ videoUrl: null, updatedAt: now() })
      .where(eq(schema.episodes.id, episodeId))
      .run()
  }

  db.update(schema.videoMerges)
    .set({ status: 'stale', errorMsg: reason })
    .where(eq(schema.videoMerges.episodeId, episodeId))
    .run()
}
