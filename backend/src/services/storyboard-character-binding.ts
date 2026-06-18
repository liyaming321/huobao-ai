import { eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'

/**
 * 同步分镜和角色的绑定关系。
 */
export function syncStoryboardCharacters(storyboardId: number, characterIds: number[]) {
  db.delete(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
    .run()

  const uniqueIds = [...new Set((characterIds || []).filter(Boolean))]
  if (!uniqueIds.length) return

  for (const characterId of uniqueIds) {
    db.insert(schema.storyboardCharacters).values({
      storyboardId,
      characterId,
    }).run()
  }
}

/**
 * 获取分镜已绑定的角色 ID。
 */
export function getStoryboardCharacterIds(storyboardId: number) {
  return db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId)).all()
    .map(link => link.characterId)
}

/**
 * 从分镜内容中根据角色名推断角色 ID；显式传入 character_ids 时尊重传入值。
 */
export function inferStoryboardCharacterIds(episodeId: number, fields: Record<string, any>) {
  if ('character_ids' in fields) {
    return Array.isArray(fields.character_ids) ? fields.character_ids.filter(Boolean) : []
  }

  const episodeCharacterIds = new Set(
    db.select().from(schema.episodeCharacters)
      .where(eq(schema.episodeCharacters.episodeId, episodeId)).all()
      .map(link => link.characterId),
  )
  const characters = db.select().from(schema.characters).all()
    .filter(character => !character.deletedAt)
    .filter(character => !episodeCharacterIds.size || episodeCharacterIds.has(character.id))
  const text = [
    fields.title,
    fields.description,
    fields.action,
    fields.dialogue,
    fields.image_prompt,
    fields.imagePrompt,
    fields.video_prompt,
    fields.videoPrompt,
    fields.result,
    fields.atmosphere,
  ].map(value => String(value || '')).join('\n')

  return characters
    .filter(character => getCharacterAliases(character).some(alias => text.includes(alias)))
    .map(character => character.id)
}

/**
 * 从角色姓名、身份描述和外貌描述里提取常见称呼别名。
 */
export function getCharacterAliases(character: typeof schema.characters.$inferSelect) {
  const values = new Set<string>()
  const name = character.name || ''
  const role = character.role || ''
  const description = character.description || ''
  const appearance = character.appearance || ''

  addAlias(values, name)
  addAlias(values, role)

  const isOlderMale = /男性|58岁|老人|中年男人|老男人/.test(appearance)
    || /老农|农民|种樱三十年|对女儿/.test(description)
  const isYoungFemale = /女性|24岁|年轻女人|女孩|姑娘|少女/.test(appearance)
    || /返乡|直播销售|新媒体|主播/.test(description)

  if (isOlderMale) {
    for (const alias of ['爸', '爸爸', '老爸', '爹', '爹爹', '父亲', '父', '老人', '老农', '农民', '中年男人', '老男人']) addAlias(values, alias)
  }
  if (isYoungFemale) {
    for (const alias of ['女儿', '女孩', '姑娘', '年轻女人', '少女', '主播']) addAlias(values, alias)
  }

  return [...values].filter(alias => alias.length >= 1)
}

/**
 * 清洗并加入别名，过滤过宽泛的无效词。
 */
function addAlias(values: Set<string>, value: string) {
  const alias = String(value || '').trim()
  if (!alias) return
  if (['主角', '配角', '角色', '实际掌管者'].includes(alias)) return
  values.add(alias)
}

/**
 * 分镜缺少角色绑定时，按内容推断并补齐，兼容历史数据。
 */
export function ensureStoryboardCharacterBindings(storyboard: typeof schema.storyboards.$inferSelect) {
  const existingIds = getStoryboardCharacterIds(storyboard.id)
  if (existingIds.length) return existingIds

  const inferredIds = inferStoryboardCharacterIds(storyboard.episodeId, {
    title: storyboard.title,
    description: storyboard.description,
    action: storyboard.action,
    dialogue: storyboard.dialogue,
    imagePrompt: storyboard.imagePrompt,
    videoPrompt: storyboard.videoPrompt,
    result: storyboard.result,
    atmosphere: storyboard.atmosphere,
  })
  if (inferredIds.length) syncStoryboardCharacters(storyboard.id, inferredIds)
  return inferredIds
}
