import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { success, created, badRequest } from '../utils/response.js'
import { generateVideo } from '../services/video-generation.js'
import { logTaskError, logTaskPayload, logTaskStart, logTaskSuccess } from '../utils/task-logger.js'
import { toSnakeCase } from '../utils/transform.js'
import { getStoryboardCharacterIds } from '../services/storyboard-character-binding.js'
import {
  getStoryboardFirstFrameReferenceConsistency,
  getVideoGenerationInputReferenceUrls,
} from '../services/video-consistency-state.js'

const app = new Hono()

// POST /videos — Generate video
app.post('/', async (c) => {
  const body = await c.req.json()
  if (!body.prompt) return badRequest(c, 'prompt is required')

  try {
    let configId: number | undefined = body.config_id
    if (body.storyboard_id) {
      const [sb] = db.select().from(schema.storyboards).where(eq(schema.storyboards.id, Number(body.storyboard_id))).all()
      if (sb) {
        const [ep] = db.select().from(schema.episodes).where(eq(schema.episodes.id, sb.episodeId)).all()
        if (ep?.videoConfigId != null) configId = ep.videoConfigId
      }
    }

    logTaskStart('VideoAPI', 'generate', {
      storyboardId: body.storyboard_id,
      dramaId: body.drama_id,
      referenceMode: body.reference_mode,
      duration: body.duration,
    })
    logTaskPayload('VideoAPI', 'request body', body)
    const id = await generateVideo({
      storyboardId: body.storyboard_id,
      dramaId: body.drama_id,
      prompt: body.prompt,
      model: body.model,
      referenceMode: body.reference_mode,
      includeAdjacentStoryboardReferences: body.include_adjacent_storyboard_references,
      imageUrl: body.image_url,
      firstFrameUrl: body.first_frame_url,
      lastFrameUrl: body.last_frame_url,
      referenceImageUrls: body.reference_image_urls,
      duration: body.duration,
      aspectRatio: body.aspect_ratio,
      configId,
    })

    const [record] = db.select().from(schema.videoGenerations)
      .where(eq(schema.videoGenerations.id, id)).all()
    logTaskSuccess('VideoAPI', 'generate', { generationId: id, provider: record?.provider })
    return created(c, record ? decorateVideoGeneration(record) : null)
  } catch (err: any) {
    logTaskError('VideoAPI', 'generate', { error: err.message })
    return badRequest(c, err.message)
  }
})

// GET /videos/:id
app.get('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [row] = db.select().from(schema.videoGenerations)
    .where(eq(schema.videoGenerations.id, id)).all()
  return success(c, row ? decorateVideoGeneration(row) : null)
})

// GET /videos — List by storyboard_id or drama_id
app.get('/', async (c) => {
  const storyboardId = c.req.query('storyboard_id')
  const dramaId = c.req.query('drama_id')

  let rows = db.select().from(schema.videoGenerations).all()

  if (storyboardId) rows = rows.filter(r => r.storyboardId === Number(storyboardId))
  if (dramaId) rows = rows.filter(r => r.dramaId === Number(dramaId))

  return success(c, rows.map(decorateVideoGeneration))
})

// DELETE /videos/:id
app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  db.delete(schema.videoGenerations).where(eq(schema.videoGenerations.id, id)).run()
  return success(c)
})

export default app

/**
 * 为视频任务补充参考图诊断信息，方便确认是否使用了角色定妆图。
 */
function decorateVideoGeneration(record: typeof schema.videoGenerations.$inferSelect) {
  const refs = parseReferenceUrls(record.referenceImageUrls)
  const characterIds = record.storyboardId ? getStoryboardCharacterIds(record.storyboardId) : []
  const characterImages = characterIds
    .map(characterId => db.select().from(schema.characters).where(eq(schema.characters.id, characterId)).all()[0])
    .filter(Boolean)
    .map(character => String(character.imageUrl || character.localPath || '').trim())
    .filter(Boolean)
  const inputRefs = getVideoGenerationInputReferenceUrls(record)
  const refSet = new Set(inputRefs)
  const storyboard = record.storyboardId
    ? db.select().from(schema.storyboards).where(eq(schema.storyboards.id, record.storyboardId)).all()[0]
    : null
  const firstFrameConsistency = storyboard
    ? getStoryboardFirstFrameReferenceConsistency(storyboard, characterIds)
    : null
  const hasDirectRoleReference = !characterImages.length || characterImages.every(image => refSet.has(image))
  const hasAnchoredFirstFrame = !!firstFrameConsistency?.hasCharacterAnchoredFirstFrame
  return {
    ...toSnakeCase(record),
    reference_count: refs.length,
    input_reference_count: inputRefs.length,
    direct_role_reference: hasDirectRoleReference,
    has_character_anchored_first_frame: hasAnchoredFirstFrame,
    has_role_reference: hasDirectRoleReference || hasAnchoredFirstFrame,
    required_role_references: characterImages,
    first_frame_reference_count: firstFrameConsistency?.firstFrameReferenceCount ?? 0,
    first_frame_consistency_message: firstFrameConsistency?.firstFrameConsistencyMessage ?? '',
  }
}

/**
 * 解析视频任务保存的参考图列表。
 */
function parseReferenceUrls(raw: string | null | undefined) {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.map(item => String(item || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}
