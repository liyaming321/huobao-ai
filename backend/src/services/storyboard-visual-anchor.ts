import { eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'

/**
 * 为分镜图片/视频提示词追加稳定的角色和场景锚点。
 */
export function buildAnchoredStoryboardPrompts(input: {
  episodeId: number
  sceneId?: number | null
  characterIds?: number[]
  imagePrompt?: string | null
  videoPrompt?: string | null
}) {
  const characters = getEpisodeCharacters(input.episodeId, input.characterIds || [])
  const scene = input.sceneId
    ? db.select().from(schema.scenes).where(eq(schema.scenes.id, input.sceneId)).all()[0]
    : null
  const visualAnchor = buildVisualAnchor(characters, scene)

  return {
    imagePrompt: appendAnchor(input.imagePrompt, visualAnchor),
    videoPrompt: appendAnchor(input.videoPrompt, visualAnchor),
  }
}

/**
 * 读取当前集绑定角色，避免跨集误引用同名角色。
 */
function getEpisodeCharacters(episodeId: number, characterIds: number[]) {
  if (!characterIds.length) return []
  const episodeCharacterIds = new Set(
    db.select().from(schema.episodeCharacters)
      .where(eq(schema.episodeCharacters.episodeId, episodeId)).all()
      .map(link => link.characterId),
  )
  const allowedIds = new Set(characterIds.filter(id => !episodeCharacterIds.size || episodeCharacterIds.has(id)))
  return db.select().from(schema.characters).all()
    .filter(character => allowedIds.has(character.id))
    .filter(character => !character.deletedAt)
}

/**
 * 生成模型可读的角色身份锚点，后续图片/视频生成会继续叠加参考图。
 */
function buildVisualAnchor(
  characters: Array<typeof schema.characters.$inferSelect>,
  scene: typeof schema.scenes.$inferSelect | null | undefined,
) {
  const lines: string[] = []
  if (characters.length) {
    const characterText = characters
      .map(character => {
        const parts = [
          `角色ID${character.id}`,
          character.name,
          character.role || '',
          character.appearance || character.description || '',
        ].filter(Boolean)
        return parts.join('，')
      })
      .join('；')
    lines.push(`角色视觉锚点：${characterText}。必须保持绑定角色的脸型、五官、发型、服装、年龄感和体态一致，不要换脸、换性别、换衣服或新增无关人物。`)
  }
  if (scene) {
    lines.push(`场景视觉锚点：${scene.location || '当前场景'}，${scene.time || '当前时间'}。${scene.prompt || ''}`.trim())
  }
  return lines.join('\n')
}

/**
 * 追加锚点并避免重复追加。
 */
function appendAnchor(prompt: string | null | undefined, anchor: string) {
  const base = stripVisualAnchor(String(prompt || '').trim())
  if (!anchor) return base || null
  return [base, anchor].filter(Boolean).join('\n')
}

/**
 * 移除旧视觉锚点，确保角色/场景变更后不会残留旧角色描述。
 */
function stripVisualAnchor(prompt: string) {
  return prompt
    .split(/\r?\n/)
    .filter(line => !line.trim().startsWith('角色视觉锚点：') && !line.trim().startsWith('场景视觉锚点：'))
    .join('\n')
    .trim()
}
