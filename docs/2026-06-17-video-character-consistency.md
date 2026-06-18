# 2026-06-17 视频人物一致性修复记录

## 实现过程

- 排查视频生成链路，确认前端生成视频主要依赖首帧/尾帧或手动参考图，未稳定把当前分镜绑定角色的角色图传入视频生成请求。
- 前端 `genVid` 改为自动收集首帧、尾帧、场景图、分镜绑定角色图、手动参考图，并作为视频参考图传给后端。
- 前端生成视频 prompt 自动追加角色一致性、画面连续性和镜头一致性约束，减少换脸、换衣服、人物身份漂移。
- 后端 `generateVideo` 增加兜底增强：根据 `storyboard_id` 自动补充分镜首尾帧、场景图、绑定角色图、角色参考图，并将最终增强后的 prompt 与参考图写入 `video_generations`，便于排查。
- 火山、MiniMax、Vidu 视频 Adapter 均支持在 `first_last` 模式下继续携带额外角色参考图，避免首尾帧模式把角色定妆图丢掉。
- 后端 `generateImage` 增加兜底增强：根据 `storyboard_id` 自动补充分镜绑定角色图、角色参考图、场景图、已有首尾帧，并将角色一致性、场景一致性、首尾帧职责写入图片 prompt。
- 火山图片 Adapter 在存在参考图时使用 `content` 多模态数组传入文本和 `input_image`，避免 Seedream 图片生成只吃文本、不吃角色定妆图。
- 前端首帧/尾帧图片 prompt 增加角色定妆图一致性和参考图优先约束，让首尾帧阶段就尽量稳定人物外观。
- 后端图片与视频生成增强相邻分镜参考：在同一集内向前/向后查找最多 3 个分镜，只有角色有交集时才引入前一镜尾帧或后一镜首帧，减少跨镜头切换时同一角色换脸、换衣服。
- 前端生成首帧/尾帧和视频时同步携带有共同角色的相邻分镜参考图，并在 prompt 增加跨镜头连续性约束。
- 调整参考图优先级：视频生成优先保留当前首尾帧和角色定妆图，图片生成优先保留角色定妆图和当前分镜已有首尾帧，再补充角色参考图、相邻分镜帧、场景图和手动参考图，避免参考图数量截断时把人物关键图挤掉。
- 新增分镜角色绑定兜底：手工创建、AI 保存分镜、图片生成、视频生成四条链路都会在缺少 `character_ids` 时按标题、对白、动作、描述、图片/视频提示词中的角色名推断并补齐角色绑定，确保历史分镜或 AI 漏填角色时仍能拿到角色定妆图。
- 增强角色绑定推断：除角色姓名外，也会从角色描述/外貌中提取“父亲、女儿、老农、主播、年轻女人”等明确称呼，覆盖分镜文本只写关系称呼、不写角色全名的情况；显式传入空 `character_ids` 时仍尊重用户清空。
- 图片和视频最终 prompt 增加参考图顺序说明：明确首尾帧、角色定妆图、角色补充参考图、相邻分镜帧、场景图的优先级，避免多参考图时模型把场景图或补充图误当作人物外观依据。
- 参考图取值兼容 `image_url/imageUrl` 和 `local_path/localPath`：角色图、场景图在只有本地路径时也会被收集为图片/视频参考图，避免历史数据或不同生成器只写 `local_path` 导致角色定妆图丢失。
- 阿里视频 Adapter 补充 `reference_images`，在首尾帧图生视频模式下继续传入角色定妆图、角色补充参考图和相邻分镜帧，避免适配器层丢弃前面收集到的人物一致性参考。
- 相邻分镜共同角色判断接入自动补绑：图片/视频生成查找相邻分镜参考帧时，会先对候选相邻分镜执行角色推断补绑，再判断是否有共同角色，避免历史相邻分镜缺少 `character_ids` 导致连续性帧漏传。
- 参考图顺序说明改为基于最终去重/截断后的实际参考图列表生成：逐张标注“第 N 张为角色定妆图/连续性帧/场景图”等，避免提示词说明与最终传给模型的图片列表不一致。
- 增加强参考预检：分镜生成视频、首帧、尾帧前会检查绑定角色是否都有定妆图；若缺少角色图，直接返回缺失角色名称，要求先生成角色图，避免创建注定人物漂移的任务。

## 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { enrichImageParams } from './src/services/image-generation.ts'; const out = enrichImageParams({ storyboardId: 1, dramaId: 1, prompt: '测试首帧', frameType: 'first_frame' }); console.log(JSON.stringify({ dramaId: out.dramaId, sceneId: out.sceneId, referenceImages: out.referenceImages, prompt: out.prompt }, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { enrichVideoParams } from './src/services/video-generation.ts'; const out = enrichVideoParams({ storyboardId: 2, dramaId: 1, prompt: '测试视频提示词', duration: 5 }); console.log(JSON.stringify({ referenceMode: out.referenceMode, firstFrameUrl: out.firstFrameUrl, lastFrameUrl: out.lastFrameUrl, referenceImageUrls: out.referenceImageUrls, prompt: out.prompt }, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { enrichImageParams } from './src/services/image-generation.ts'; const out = enrichImageParams({ storyboardId: 2, dramaId: 1, prompt: '测试首帧', frameType: 'first_frame', referenceImages: ['manual-a', 'manual-b'] }); console.log(JSON.stringify({ referenceImages: out.referenceImages }, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { db, schema } from './src/db/index.ts'; import { now } from './src/utils/response.ts'; import { ensureStoryboardCharacterBindings, getStoryboardCharacterIds } from './src/services/storyboard-character-binding.ts'; import { eq } from 'drizzle-orm'; const ts = now(); const res = db.insert(schema.storyboards).values({ episodeId: 1, sceneId: 1, storyboardNumber: 9999, title: '临时验证陈小满出场', dialogue: '陈小满：测试台词', duration: 1, createdAt: ts, updatedAt: ts }).run(); const id = Number(res.lastInsertRowid); const [sb] = db.select().from(schema.storyboards).where(eq(schema.storyboards.id, id)).all(); console.log(JSON.stringify({ before: getStoryboardCharacterIds(id), after: ensureStoryboardCharacterBindings(sb) }, null, 2)); db.delete(schema.storyboardCharacters).where(eq(schema.storyboardCharacters.storyboardId, id)).run(); db.delete(schema.storyboards).where(eq(schema.storyboards.id, id)).run();"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { inferStoryboardCharacterIds } from './src/services/storyboard-character-binding.ts'; console.log(JSON.stringify({ father: inferStoryboardCharacterIds(1, { title: '父亲凝视', action: '父亲蹲在树下抽烟' }), daughter: inferStoryboardCharacterIds(1, { title: '女儿直播', action: '年轻女人举着手机直播' }), both: inferStoryboardCharacterIds(1, { title: '父女争执', action: '父亲和女儿在樱桃园争执' }), streamer: inferStoryboardCharacterIds(1, { title: '主播介绍樱桃', action: '主播举着手机介绍樱桃' }), explicitEmpty: inferStoryboardCharacterIds(1, { title: '父亲凝视', character_ids: [] }) }, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { enrichVideoParams } from './src/services/video-generation.ts'; import { enrichImageParams } from './src/services/image-generation.ts'; const video = enrichVideoParams({ storyboardId: 2, dramaId: 1, prompt: '测试视频提示词', duration: 5 }); const image = enrichImageParams({ storyboardId: 2, dramaId: 1, prompt: '测试首帧', frameType: 'first_frame' }); console.log(JSON.stringify({ videoHasGuide: video.prompt.includes('参考图顺序'), imageHasGuide: image.prompt.includes('参考图顺序') }, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { db, schema } from './src/db/index.ts'; import { enrichVideoParams } from './src/services/video-generation.ts'; import { eq } from 'drizzle-orm'; const [char] = db.select().from(schema.characters).where(eq(schema.characters.id, 2)).all(); db.update(schema.characters).set({ imageUrl: null, localPath: char.imageUrl }).where(eq(schema.characters.id, 2)).run(); const out = enrichVideoParams({ storyboardId: 2, dramaId: 1, prompt: '测试视频提示词', duration: 5 }); console.log(JSON.stringify({ hasLocalPathReference: out.referenceImageUrls?.includes(char.imageUrl || '') }, null, 2)); db.update(schema.characters).set({ imageUrl: char.imageUrl, localPath: char.localPath }).where(eq(schema.characters.id, 2)).run();"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { AliVideoAdapter } from './src/services/adapters/ali-video.ts'; const adapter = new AliVideoAdapter(); const req = adapter.buildGenerateRequest({ provider: 'ali', baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test', model: 'wan2.6-i2v-flash' }, { id: 1, model: 'wan2.6-i2v-flash', prompt: '测试', referenceMode: 'first_last', firstFrameUrl: 'first.jpg', lastFrameUrl: 'last.jpg', referenceImageUrls: JSON.stringify(['first.jpg', 'role.jpg', 'adjacent.jpg']), duration: 5, aspectRatio: '16:9' }); console.log(JSON.stringify(req.body.input, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { db, schema } from './src/db/index.ts'; import { enrichVideoParams } from './src/services/video-generation.ts'; import { getStoryboardCharacterIds } from './src/services/storyboard-character-binding.ts'; import { and, eq } from 'drizzle-orm'; const existing = db.select().from(schema.storyboardCharacters).where(eq(schema.storyboardCharacters.storyboardId, 3)).all(); db.delete(schema.storyboardCharacters).where(eq(schema.storyboardCharacters.storyboardId, 3)).run(); const out = enrichVideoParams({ storyboardId: 2, dramaId: 1, prompt: '测试视频提示词', duration: 5 }); console.log(JSON.stringify({ rebound: getStoryboardCharacterIds(3), hasAdjacentFrame: out.referenceImageUrls?.includes('static/images/df148793-2088-45d7-8e6e-eb771240ec31.jpeg') }, null, 2)); db.delete(schema.storyboardCharacters).where(eq(schema.storyboardCharacters.storyboardId, 3)).run(); for (const link of existing) db.insert(schema.storyboardCharacters).values(link).run();"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { enrichVideoParams } from './src/services/video-generation.ts'; import { enrichImageParams } from './src/services/image-generation.ts'; const video = enrichVideoParams({ storyboardId: 2, dramaId: 1, prompt: '测试视频提示词', duration: 5 }); const image = enrichImageParams({ storyboardId: 2, dramaId: 1, prompt: '测试首帧', frameType: 'first_frame' }); console.log(JSON.stringify({ videoRefs: video.referenceImageUrls, videoGuide: video.prompt.match(/参考图顺序：.+/s)?.[0], imageRefs: image.referenceImages, imageGuide: image.prompt.match(/参考图顺序：.+/s)?.[0] }, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { db, schema } from './src/db/index.ts'; import { enrichVideoParams } from './src/services/video-generation.ts'; import { enrichImageParams } from './src/services/image-generation.ts'; import { eq } from 'drizzle-orm'; const [char] = db.select().from(schema.characters).where(eq(schema.characters.id, 2)).all(); db.update(schema.characters).set({ imageUrl: null, localPath: null }).where(eq(schema.characters.id, 2)).run(); const result = { videoError: '', imageError: '' }; try { enrichVideoParams({ storyboardId: 2, dramaId: 1, prompt: '测试视频提示词', duration: 5 }); } catch (err) { result.videoError = err.message; } try { enrichImageParams({ storyboardId: 2, dramaId: 1, prompt: '测试首帧', frameType: 'first_frame' }); } catch (err) { result.imageError = err.message; } console.log(JSON.stringify(result, null, 2)); db.update(schema.characters).set({ imageUrl: char.imageUrl, localPath: char.localPath }).where(eq(schema.characters.id, 2)).run();"
```

## 执行结果

- 后端 TypeScript 类型检查通过。
- 前端 Nuxt 生产构建通过。
- 使用 `enrichVideoParams` 对第一个测试项目第 1 个分镜做 dry-run 验证：最终 `referenceImageUrls` 自动包含首帧、场景图、陈小满角色图，prompt 自动追加角色一致性、场景一致性、画面连续性约束。
- 使用 `enrichImageParams` 对第一个测试项目第 1 个分镜做 dry-run 验证：最终 `referenceImages` 自动包含场景图、陈小满角色图、已有尾帧/分镜参考图，prompt 自动追加角色一致性、场景一致性、首帧职责和参考图要求。
- 使用 `enrichVideoParams` 对第一个测试项目第 2 个分镜做 dry-run 验证：当相邻分镜存在共同角色和可用帧时，最终 `referenceImageUrls` 会包含相邻分镜参考帧，prompt 自动追加跨镜头连续性约束。
- 使用带手动参考图的 `enrichImageParams` dry-run 验证：最终 `referenceImages` 中角色定妆图和当前/相邻连续性帧排在手动参考图和场景图之前，降低关键人物参考图被截断的风险。
- 使用临时分镜 dry-run 验证：未写入 `character_ids` 但标题/对白包含“陈小满”时，`ensureStoryboardCharacterBindings` 会自动推断并补齐陈小满角色 ID；验证后删除临时数据。
- 使用 `inferStoryboardCharacterIds` dry-run 验证：“父亲”只推断陈大山，“女儿/年轻女人/主播”只推断陈小满，“父女争执”同时推断两人，显式空 `character_ids` 返回空数组。
- 使用 `enrichVideoParams` 与 `enrichImageParams` dry-run 验证：最终 prompt 均包含“参考图顺序”说明。
- 使用临时字段切换 dry-run 验证：当陈大山 `image_url` 为空、`local_path` 保留原角色图时，`enrichVideoParams` 仍能把该图收进 `referenceImageUrls`；验证后恢复原字段。
- 使用 `AliVideoAdapter.buildGenerateRequest` dry-run 验证：`first.jpg` 作为首帧、`last.jpg` 作为尾帧，额外 `role.jpg/adjacent.jpg` 会进入 `input.reference_images`，且首尾帧不会重复进入额外参考图。
- 临时删除第 3 分镜角色绑定后执行 `enrichVideoParams({ storyboardId: 2 })` dry-run：第 3 分镜会被自动推断补回角色绑定，且第 3 分镜首帧会作为相邻连续性帧进入 `referenceImageUrls`；验证后恢复原绑定。
- 使用 `enrichVideoParams` 与 `enrichImageParams` dry-run 验证：参考图顺序说明逐张对应最终 `referenceImageUrls/referenceImages`，去重或截断后的实际列表与提示词不再错位。
- 临时清空陈大山 `image_url/local_path` 后执行 dry-run：`enrichVideoParams` 返回“请先生成角色图后再生成视频”，`enrichImageParams(first_frame)` 返回“请先生成角色图后再生成首尾帧”；验证后恢复原字段。

## 遗留问题

- 视频模型仍可能存在轻微漂移；一致性质量依赖角色定妆图、首帧/尾帧质量和参考图是否清晰。
- 最佳流程仍建议先确认角色定妆图，再生成首帧/尾帧，最后生成视频。
- 如果历史分镜没有绑定角色或角色没有图片，后端无法自动补角色参考图，需要先补齐角色绑定和角色图。
- 若具体供应商图片模型不支持参考图或对多参考图支持较弱，仍可能出现首帧人物漂移，需要更换支持角色参考图更稳定的图像模型或减少一次请求里的无关参考图。


## 2026-06-17 追加补强：视频生成首帧硬门槛

### 实现过程

- 视频生成新增“有绑定角色必须先有当前分镜首帧”的硬性预检。角色定妆图负责锁定人物外观，首帧负责锁定本镜头起始构图和人物状态；缺少首帧时直接返回错误，避免视频模型只靠文字和散参考图重新生成不一致人物。
- 视频提示词补充“身份锁定”说明：参考图之间存在差异时，以角色定妆图锁定脸型、五官、发型、服装和年龄感，以当前首帧锁定本镜头起始构图和动作。
- 首帧/尾帧图片生成的参考图上限从 6 张提升到 8 张，并同步修正实际请求规范化阶段的截断上限，避免多人分镜中角色图、连续帧、场景图被过早丢弃。
- 图片生成提示词同样补充“身份锁定”说明，防止模型把场景图或补充图中的人物误当成绑定角色。
- 前端生成视频前增加缺首帧提示；有绑定角色且没有首帧时，不再直接发起视频生成。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { enrichVideoParams } from './src/services/video-generation.ts'; const out = enrichVideoParams({ storyboardId: 2, dramaId: 1, prompt: '测试视频提示词', duration: 5 }); console.log(JSON.stringify({ firstFrameUrl: out.firstFrameUrl, referenceImageUrls: out.referenceImageUrls, hasIdentityLock: out.prompt.includes('身份锁定') }, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { db, schema } from './src/db/index.ts'; import { enrichVideoParams } from './src/services/video-generation.ts'; import { eq } from 'drizzle-orm'; const [sb] = db.select().from(schema.storyboards).where(eq(schema.storyboards.id, 2)).all(); db.update(schema.storyboards).set({ firstFrameImage: null }).where(eq(schema.storyboards.id, 2)).run(); const result = { error: '' }; try { enrichVideoParams({ storyboardId: 2, dramaId: 1, prompt: '测试视频提示词', duration: 5 }); } catch (err) { result.error = err.message; } console.log(JSON.stringify(result, null, 2)); db.update(schema.storyboards).set({ firstFrameImage: sb.firstFrameImage }).where(eq(schema.storyboards.id, 2)).run();"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { enrichImageParams } from './src/services/image-generation.ts'; const out = enrichImageParams({ storyboardId: 2, dramaId: 1, prompt: '测试首帧', frameType: 'first_frame' }); console.log(JSON.stringify({ count: out.referenceImages?.length, hasIdentityLock: out.prompt.includes('身份锁定'), guide: out.prompt.match(/参考图顺序：.+/s)?.[0] }, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
```

### 执行结果

- `enrichVideoParams({ storyboardId: 2 })` dry-run 通过：返回的 `referenceImageUrls` 包含当前首帧、陈大山角色定妆图、相邻分镜首帧、场景图，且 prompt 包含“身份锁定”。
- 临时清空第 2 分镜首帧后执行 `enrichVideoParams({ storyboardId: 2 })`：正确返回“当前分镜缺少首帧，请先生成首帧后再生成视频”，验证后已恢复原首帧字段。
- `enrichImageParams({ storyboardId: 2, frameType: 'first_frame' })` dry-run 通过：参考图说明逐张标注角色定妆图、连续性帧、场景图，且 prompt 包含“身份锁定”。
- 后端 `npm run typecheck` 通过。
- 前端 `npm run build` 通过。

### 遗留问题

- 这次补强能阻止“无首帧直接生视频”导致的高概率人物漂移，但最终仍需真实调用用户配置的视频模型生成一轮并肉眼确认。


## 2026-06-17 追加补强：分镜视觉提示词锚点

### 实现过程

- 新增 `storyboard-visual-anchor` 服务，在分镜落库前统一为 `image_prompt` 和 `video_prompt` 追加角色视觉锚点与场景视觉锚点。
- 视觉锚点包含绑定角色 ID、角色姓名、角色定位、外貌/描述，用于从分镜源头稳定后续首帧、尾帧和视频生成的人物身份。
- 分镜 API 创建/更新、Agent 保存/更新分镜均接入视觉锚点服务，覆盖手动编辑、AI 拆分镜和历史修正路径。
- 锚点追加前会移除旧锚点，避免修改角色绑定或场景后，提示词里残留旧角色、旧场景信息。
- 分镜 Agent 指令和 `skills/storyboard_breaker/SKILL.md` 增加要求：绑定角色的镜头，`image_prompt` 和 `video_prompt` 必须写出角色姓名与关键外貌特征，不要只写“女孩/父亲/男人/女人”等泛称。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { buildAnchoredStoryboardPrompts } from './src/services/storyboard-visual-anchor.ts'; const one = buildAnchoredStoryboardPrompts({ episodeId: 1, sceneId: 1, characterIds: [1,2], imagePrompt: '测试画面', videoPrompt: '测试视频' }); const two = buildAnchoredStoryboardPrompts({ episodeId: 1, sceneId: 1, characterIds: [1], imagePrompt: one.imagePrompt, videoPrompt: one.videoPrompt }); console.log(JSON.stringify({ imageHasAnchor: one.imagePrompt?.includes('角色视觉锚点：'), videoHasAnchor: one.videoPrompt?.includes('角色视觉锚点：'), imageHasScene: one.imagePrompt?.includes('场景视觉锚点：'), replacedOldCharacter: !two.imagePrompt?.includes('陈大山') && two.imagePrompt?.includes('陈小满') }, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
```

### 执行结果

- dry-run 验证通过：图片提示词和视频提示词均包含“角色视觉锚点”，图片提示词包含“场景视觉锚点”。
- dry-run 验证通过：角色绑定从陈小满+陈大山变为陈小满时，旧的陈大山锚点会被移除，不会残留旧角色描述。
- 后端 `npm run typecheck` 通过。
- 前端 `npm run build` 通过。

### 遗留问题

- 视觉锚点能提高首帧和视频的身份稳定性，但真实视频模型仍可能存在轻微五官漂移，最终仍需用用户配置的视频模型重生成并肉眼确认。


## 2026-06-17 追加补强：批量重生成入口与前端预检

### 实现过程

- 视频生成面板将原“批量视频”拆成“补缺失视频”和“重生成全部”。
- “补缺失视频”只处理尚未生成视频的分镜，保持原有批量补齐能力。
- “重生成全部”会对当前集所有分镜重新发起视频生成，方便用最新的一致性链路覆盖历史上已经生成但人物漂移的旧视频。
- 前端抽取 `getVideoReadiness`，单个生成和批量生成前都会检查绑定角色是否已有首帧、角色定妆图是否齐全，提前给出明确提示。

### 验证命令

```bash
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
```

### 执行结果

- 前端 `npm run build` 通过。
- 后端 `npm run typecheck` 通过。

### 遗留问题

- “重生成全部”会真实消耗视频模型额度，使用前仍建议确认角色图和首帧质量。


## 2026-06-17 追加补强：重生成状态等待修正

### 实现过程

- 移除批量视频函数中基于 `storyboard.video_url` 的旧轮询判断。
- 旧逻辑在“重生成全部”场景下会因为分镜已有历史视频而提前判定完成，导致 UI 过早清除“生成中”状态。
- 现在批量发起任务后，由每个 `genVid` 返回的具体生成任务 ID 进行独立轮询，只有新任务状态真正完成或失败时才更新状态。

### 验证命令

```bash
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
```

### 执行结果

- 前端 `npm run build` 通过。
- 后端 `npm run typecheck` 通过。

### 遗留问题

- 真实视频一致性仍需用户执行“重生成全部”后肉眼确认；本次修正保证 UI 等待的是新任务结果，而不是历史视频字段。


## 2026-06-17 追加补强：火山视频参考图 role 标注

### 实现过程

- 核对火山/豆包 Seedance 视频生成请求体，首帧继续使用 `role: first_frame`，尾帧继续使用 `role: last_frame`。
- 为首尾帧之外的角色定妆图、相邻分镜帧、场景图等额外参考图补充 `role: reference_image`。
- 这样请求体能明确区分“当前视频运动起止帧”和“人物/场景一致性参考图”，降低模型忽略角色定妆图的概率。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { VolcEngineVideoAdapter } from './src/services/adapters/volcengine-video.ts'; const adapter = new VolcEngineVideoAdapter(); const req = adapter.buildGenerateRequest({ provider: 'volcengine', baseUrl: 'https://ark.cn-beijing.volces.com', apiKey: 'test', model: 'doubao-seedance-1-5-pro-251215' }, { id: 1, model: 'doubao-seedance-1-5-pro-251215', prompt: '测试', referenceMode: 'first_last', firstFrameUrl: 'first.jpg', lastFrameUrl: 'last.jpg', referenceImageUrls: JSON.stringify(['first.jpg', 'role.jpg', 'adjacent.jpg', 'last.jpg']), duration: 5, aspectRatio: '16:9' }); console.log(JSON.stringify(req.body.content, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
```

### 执行结果

- dry-run 请求体包含文本、`role: first_frame` 首帧、`role: last_frame` 尾帧，以及两个 `role: reference_image` 额外参考图。
- 首尾帧不会重复进入额外参考图。
- 后端 `npm run typecheck` 通过。

### 遗留问题

- 真实效果仍需使用用户配置的豆包视频模型执行一次“重生成全部”后确认。


## 2026-06-17 追加补强：重生成后失效旧合成和旧成片

### 实现过程

- 新增 `video-consistency-state` 服务，在镜头新视频生成完成后统一失效派生产物。
- 新视频完成时会清空当前分镜的 `composed_video_url`，并把分镜合成状态恢复为 `pending`，避免合成页继续播放旧合成片段。
- 新视频完成时会清空当前集 `episodes.video_url`，并把该集已有 `video_merges` 标记为 `stale`，提示需要重新合成并拼接整集。
- 普通视频生成轮询完成路径和 Vidu webhook 完成路径都接入该失效服务，避免不同视频供应商行为不一致。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { db, schema } from './src/db/index.ts'; import { invalidateDerivedVideosAfterStoryboardVideo } from './src/services/video-consistency-state.ts'; import { eq } from 'drizzle-orm'; const [sb] = db.select().from(schema.storyboards).where(eq(schema.storyboards.id, 2)).all(); const [ep] = db.select().from(schema.episodes).where(eq(schema.episodes.id, sb.episodeId)).all(); const merges = db.select().from(schema.videoMerges).where(eq(schema.videoMerges.episodeId, sb.episodeId)).all(); db.update(schema.storyboards).set({ composedVideoUrl: 'static/videos/test-old-compose.mp4', status: 'compose_completed' }).where(eq(schema.storyboards.id, sb.id)).run(); db.update(schema.episodes).set({ videoUrl: 'static/merged/test-old-merge.mp4' }).where(eq(schema.episodes.id, sb.episodeId)).run(); invalidateDerivedVideosAfterStoryboardVideo(sb.id); const [nextSb] = db.select().from(schema.storyboards).where(eq(schema.storyboards.id, sb.id)).all(); const [nextEp] = db.select().from(schema.episodes).where(eq(schema.episodes.id, sb.episodeId)).all(); const nextMerges = db.select().from(schema.videoMerges).where(eq(schema.videoMerges.episodeId, sb.episodeId)).all(); console.log(JSON.stringify({ composedCleared: !nextSb.composedVideoUrl, status: nextSb.status, episodeVideoCleared: !nextEp.videoUrl, staleMerges: nextMerges.filter(m => m.status === 'stale').length }, null, 2)); db.update(schema.storyboards).set({ composedVideoUrl: sb.composedVideoUrl, status: sb.status }).where(eq(schema.storyboards.id, sb.id)).run(); db.update(schema.episodes).set({ videoUrl: ep.videoUrl }).where(eq(schema.episodes.id, sb.episodeId)).run(); for (const merge of merges) db.update(schema.videoMerges).set({ status: merge.status, errorMsg: merge.errorMsg }).where(eq(schema.videoMerges.id, merge.id)).run();"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
```

### 执行结果

- dry-run 验证通过：新视频完成后旧 `composed_video_url` 被清空，分镜状态恢复为 `pending`。
- dry-run 验证通过：当前集旧 `video_url` 被清空，已有 merge 记录会被标记为 `stale`。
- 验证后已恢复测试数据。
- 后端 `npm run typecheck` 通过。
- 前端 `npm run build` 通过。

### 遗留问题

- 重生成镜头视频后，需要重新执行镜头合成和整集拼接，才能在导出页看到最新一致性结果。


## 2026-06-17 追加补强：导出页过滤 stale 成片

### 实现过程

- 修正前端 `mergeUrl` 计算逻辑：只有 `mergeData.status === 'completed'` 时才返回 `merged_url`。
- 旧逻辑只要存在 `merged_url` 就展示成片，导致后端把旧 merge 标记为 `stale` 后，导出页仍可能继续播放旧成片。
- 现在分镜视频重生成后，旧成片会在导出页隐藏，用户需要重新合成并拼接后才能下载最新成片。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
```

### 执行结果

- 后端 `npm run typecheck` 通过。
- 前端首次在只读沙箱内构建被 `.nuxt` 写入权限拦截；授权后 `npm run build` 通过。

### 遗留问题

- 若用户重生成视频后仍停留在旧页面，需要刷新或等待轮询刷新数据后，导出页才会反映 `stale` 状态。


## 2026-06-17 追加补强：同步视频完成路径更新分镜

### 实现过程

- 修复同步返回视频 URL 的供应商路径：`handleVideoComplete` 现在会接收 `record.storyboardId`。
- 旧逻辑只在异步轮询完成路径传入 `storyboardId`，同步完成路径会只更新 `video_generations`，不会更新分镜 `video_url`，也不会失效旧合成和旧成片。
- 修复后，同步和异步视频生成完成都会统一更新分镜视频，并触发旧合成/旧成片失效逻辑。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
```

### 执行结果

- 后端 `npm run typecheck` 通过。

### 遗留问题

- 当前主测的豆包/火山视频通常是异步任务；该修复主要覆盖同步返回视频 URL 的供应商或代理实现，避免未来绕过一致性状态更新。


## 2026-06-17 追加补强：只有首帧时仍按起始帧生成视频

### 实现过程

- 修正前端视频生成参数：当分镜只有首帧、没有尾帧时，仍使用 `reference_mode: single`，并同时传入 `image_url`、`first_frame_url` 和额外 `reference_image_urls`。
- 修正后端 `enrichVideoParams` 的默认模式判断：只要存在首帧，就优先进入 `single` 首帧图生视频模式，而不是因为存在多张参考图误判为 `multiple`。
- 后端会把首帧同步写入 `imageUrl`，确保适配器能把它作为视频起始帧传给模型。
- 火山/豆包和 MiniMax 视频适配器在 `single` 模式下，将首帧标记为 `role: first_frame`，并继续携带角色定妆图、相邻分镜帧等 `role: reference_image`。
- Vidu 视频适配器在 `single` 模式下也会把额外参考图追加到 `images`，避免只有首帧时丢掉角色定妆图。
- 阿里视频适配器已有 `img_url + reference_images` 结构，无需额外修改。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { VolcEngineVideoAdapter } from './src/services/adapters/volcengine-video.ts'; const req = new VolcEngineVideoAdapter().buildGenerateRequest({ provider:'volcengine', baseUrl:'https://ark.cn-beijing.volces.com', apiKey:'x', model:'doubao-seedance-1-5-pro-251215' }, { id:1, prompt:'测试', model:'doubao-seedance-1-5-pro-251215', referenceMode:'single', imageUrl:'first.jpg', referenceImageUrls: JSON.stringify(['first.jpg','role.jpg','adjacent.jpg']), duration:5, aspectRatio:'16:9' }); console.log(JSON.stringify(req.body.content, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { MiniMaxVideoAdapter } from './src/services/adapters/minimax-video.ts'; const req = new MiniMaxVideoAdapter().buildGenerateRequest({ provider:'minimax', baseUrl:'https://api.minimax.chat', apiKey:'x', model:'video-01' }, { id:1, prompt:'测试', model:'video-01', referenceMode:'single', imageUrl:'first.jpg', referenceImageUrls: JSON.stringify(['first.jpg','role.jpg','adjacent.jpg']), duration:5, aspectRatio:'16:9' }); console.log(JSON.stringify(req.body.content, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { ViduVideoAdapter } from './src/services/adapters/vidu-video.ts'; const req = new ViduVideoAdapter().buildGenerateRequest({ provider:'vidu', baseUrl:'https://api.vidu.com', apiKey:'x', model:'viduq3-turbo' }, { id:1, prompt:'测试', model:'viduq3-turbo', referenceMode:'single', imageUrl:'first.jpg', referenceImageUrls: JSON.stringify(['first.jpg','role.jpg','adjacent.jpg']), duration:5, aspectRatio:'16:9' }); console.log(JSON.stringify(req.body, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
```

### 执行结果

- 火山/豆包 dry-run 通过：`single` 模式请求体包含 `role: first_frame` 的首帧，以及两个 `role: reference_image` 的额外参考图。
- MiniMax dry-run 通过：`single` 模式请求体包含 `role: first_frame` 的首帧，以及两个 `role: reference_image` 的额外参考图。
- Vidu dry-run 通过：`images` 包含首帧、角色参考图、相邻参考图。
- 后端 `npm run typecheck` 通过。
- 前端 `npm run build` 通过。

### 遗留问题

- 当前测试项目多数分镜只有首帧、没有尾帧；该修复能让首帧真正作为视频起始帧使用，但若要进一步提升动作终点稳定性，仍建议为关键镜头补尾帧。


## 2026-06-17 追加补强：重生成首帧时排除旧首帧

### 实现过程

- 前端新增 `getFrameReferenceImages`：重生成首帧时从参考图中排除当前旧首帧，重生成尾帧时排除当前旧尾帧。
- 后端 `enrichImageParams` 同步增加当前帧排除逻辑，防止直接调用图片生成接口时旧首帧/旧尾帧继续作为参考图。
- 角色定妆图、相邻分镜帧、场景图仍会保留，确保重生成首帧时以角色和连续性为锚点，而不是被旧错误首帧带偏。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { enrichImageParams } from './src/services/image-generation.ts'; const out = enrichImageParams({ storyboardId: 2, dramaId: 1, prompt: '重生成首帧', frameType: 'first_frame' }); console.log(JSON.stringify({ refs: out.referenceImages, containsOldFirst: out.referenceImages?.includes('static/images/58dd71c4-8697-42f8-aa4e-bee31c05429e.jpeg') }, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
```

### 执行结果

- dry-run 验证通过：第 2 分镜重生成首帧时，`referenceImages` 不包含旧首帧，但保留陈大山角色图、相邻分镜帧和场景图。
- 后端 `npm run typecheck` 通过。
- 前端 `npm run build` 通过。

### 遗留问题

- 如果旧首帧已经明显错脸，建议先重生成首帧，再重生成视频；这次修复避免旧首帧继续污染新首帧。


## 2026-06-17 追加补强：首尾帧变化后自动失效旧视频

### 实现过程

- 在图片生成完成路径接入 `invalidateStoryboardVideoAfterFrameChange`。
- 当分镜首帧或尾帧生成完成后，先写入新的 `first_frame_image` 或 `last_frame_image`，再清空该分镜旧 `video_url`、旧 `composed_video_url`，并把关联视频任务标记为 `stale`。
- 同步失效当前集旧成片和 merge 记录，避免用户重生成角色一致的关键帧后，页面仍继续播放旧视频或旧整集成片。
- 普通镜头图、角色图、场景图生成不触发该失效逻辑，避免扩大影响范围。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { enrichVideoParams } from './src/services/video-generation.ts'; const out = enrichVideoParams({ storyboardId: 1, dramaId: 1, prompt: '测试视频', duration: 5 }); console.log(JSON.stringify({ referenceMode: out.referenceMode, imageUrl: out.imageUrl, firstFrameUrl: out.firstFrameUrl, referenceImageUrls: out.referenceImageUrls, prompt: out.prompt }, null, 2));"
```

### 执行结果

- 后端 `npm run typecheck` 通过。
- dry-run 验证通过：第 1 分镜视频生成参数为 `single` 模式，`imageUrl` 和 `firstFrameUrl` 均为当前首帧，`referenceImageUrls` 包含当前首帧、陈小满角色定妆图、相邻分镜连续性帧和场景图。
- dry-run 验证通过：视频 prompt 中明确写入“第2张为角色定妆图：陈小满”，并要求人物外观以角色定妆图为最高优先级。

### 遗留问题

- 该变更只负责状态失效，不会自动重新生成视频；首帧或尾帧变更后仍需要重新点击生成视频，并重新合成片段和拼接整集。


## 2026-06-17 追加补强：旧视频一致性校验与合成保护

### 实现过程

- 新增分镜视频一致性判断：有绑定角色的分镜，最近完成的视频任务必须包含当前首帧和绑定角色定妆图，否则标记为 `video_needs_regeneration`。
- 分镜列表接口返回 `video_needs_regeneration`、`video_consistency_status`、`video_consistency_message` 和 `latest_video_generation_id`，前端据此提示“需重生成”。
- 前端只把通过一致性校验的视频计入“已生成视频”，旧视频不会再被播放、计数或进入批量合成。
- 单镜头合成、批量合成和合成状态接口同步使用一致性校验，避免绕过前端时继续拿旧视频生成合成片段。
- pipeline-status 的视频和合成计数也改为只统计一致性通过的结果。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { eq } from 'drizzle-orm'; import { db, schema } from './src/db/index.ts'; import { getStoryboardCharacterIds } from './src/services/storyboard-character-binding.ts'; import { getStoryboardVideoConsistency } from './src/services/video-consistency-state.ts'; const rows = db.select().from(schema.storyboards).where(eq(schema.storyboards.episodeId, 1)).orderBy(schema.storyboards.storyboardNumber).all(); const out = rows.map(sb => ({ storyboardId: sb.id, storyboardNumber: sb.storyboardNumber, videoUrl: sb.videoUrl, ...getStoryboardVideoConsistency(sb, getStoryboardCharacterIds(sb.id)) })); console.log(JSON.stringify(out, null, 2));"
curl -s http://127.0.0.1:5679/api/v1/episodes/1/storyboards
curl -s -X POST http://127.0.0.1:5679/api/v1/compose/storyboards/1/compose
curl -s -X POST http://127.0.0.1:5679/api/v1/compose/episodes/1/compose-all
curl -s http://127.0.0.1:5679/api/v1/episodes/1/pipeline-status
```

### 执行结果

- 后端 `npm run typecheck` 通过。
- 前端 `npm run build` 通过。
- dry-run 验证通过：当前第 1 集 6 个旧视频都被标记为 `videoNeedsRegeneration: true`。
- dry-run 输出显示旧视频任务 7-12 分别缺少陈小满、陈大山或两者的角色定妆图参考，因此前端会提示需重生成。
- 分镜列表接口验证通过：第 1 集 6 个分镜均返回 `video_needs_regeneration: true` 和对应缺失角色定妆图提示。
- 单镜头合成接口验证通过：镜头 1 的旧视频被拒绝，返回“现有视频未使用最新一致性参考（缺少角色定妆图：陈小满），请重新生成视频”。
- 批量合成接口验证通过：当前没有一致性通过的视频，返回“当前没有可合成的视频，请先重新生成通过角色一致性校验的视频”。
- pipeline-status 验证通过：视频完成数和合成完成数均为 `0/6`，旧视频不再算作完成。

### 遗留问题

- 当前数据库中旧视频任务已生成完成，但历史记录缺少 `reference_image_urls`，因此会被标记为需重生成；需要重新生成视频后才会进入可合成状态。


## 2026-06-17 追加补强：参考图读取失败时阻断生成

### 实现过程

- 视频生成请求构建前，会把本地首帧、尾帧、角色定妆图、相邻分镜帧和场景图压缩为 data URL。
- 旧逻辑在某张参考图读取失败时只记录 warning 并过滤掉该图，可能导致角色定妆图没有真正传给视频模型。
- 现在视频参考图读取失败会直接让视频任务失败，并提示“参考图读取失败：xxx，请重新生成或修复该参考图后再生成视频”。
- 图片生成参考图也采用同样策略，避免重生成首帧/尾帧时缺少角色定妆图却继续出图。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { enrichVideoParams } from './src/services/video-generation.ts'; import { readImageAsCompressedDataUrl } from './src/utils/storage.ts'; (async()=>{ const ids=[1,2,3,4,5,6]; for (const id of ids) { const p=enrichVideoParams({ storyboardId:id, dramaId:1, prompt:'读图检查', duration:5 }); const refs=[p.imageUrl, p.firstFrameUrl, p.lastFrameUrl, ...(p.referenceImageUrls||[])].filter(Boolean); const unique=[...new Set(refs)]; for (const ref of unique) { if (String(ref).startsWith('static/')) await readImageAsCompressedDataUrl(String(ref)); } console.log(JSON.stringify({ storyboardId:id, checked: unique.length, hasCharacterGuide:p.prompt.includes('角色定妆图') })); } })();"
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
```

### 执行结果

- 后端 `npm run typecheck` 通过。
- dry-run 验证通过：第 1 集 6 个分镜的参考图均可读取并压缩，分别检查 4、4、6、6、5、5 张参考图。
- dry-run 验证通过：6 个分镜的视频 prompt 都包含角色定妆图提示。
- 前端 `npm run build` 通过。

### 遗留问题

- 该变更保证参考图不会被静默丢弃；最终人物是否稳定仍需要重新生成视频后进行肉眼确认。


## 2026-06-18 追加补强：旧合成片和旧整集成片失效

### 实现过程

- 新增 `hasConsistentStoryboardVideo`，让合成、拼接、状态统计复用同一套角色一致性校验。
- 分镜列表接口发现旧视频缺少角色定妆图参考时，会同步清空该分镜旧 `composed_video_url`，并把分镜状态恢复为 `pending`。
- 同步清空当前集 `episodes.video_url`，把旧 `video_merges` 标记为 `stale`，避免导出页继续展示旧整集成片。
- merge 查询接口在状态不是 `completed` 时不再返回 `merged_url`。
- 整集拼接服务增加后端校验：只有所有分镜视频都通过角色一致性校验，并且全部重新合成后，才允许拼接整集。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
curl -s http://127.0.0.1:5679/api/v1/episodes/1/storyboards
curl -s -X POST http://127.0.0.1:5679/api/v1/merge/episodes/1/merge
curl -s http://127.0.0.1:5679/api/v1/merge/episodes/1/merge
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
```

### 执行结果

- 后端 `npm run typecheck` 通过。
- 分镜列表接口验证通过：第 1 集 6 个旧视频仍标记为需重生成，且响应中的 `composed_video_url` 均为 `null`、状态为 `pending`。
- 数据库验证通过：第 1 集 6 个分镜旧 `composed_video_url` 已清空，`episodes.video_url` 已清空，旧 merge 记录状态为 `stale`。
- 拼接接口验证通过：旧合成片不能继续拼接，返回“只有通过角色一致性校验的视频才能拼接（0/6 个镜头可用），请先重新生成视频并合成”。
- merge 查询接口验证通过：旧 merge 记录仍可追踪状态和错误原因，但 `merged_url` 返回为 `null`。
- 前端 `npm run build` 通过。

### 遗留问题

- 需要重新生成 6 个分镜视频，确认新视频任务记录包含角色定妆图参考，再重新合成和拼接整集。


## 2026-06-18 追加补强：视频任务参考图诊断字段

### 实现过程

- 视频任务创建、查询和列表接口统一返回 snake_case 字段，保持前端 API 风格一致。
- 为视频任务返回补充 `reference_count`、`has_role_reference`、`required_role_references`。
- `reference_count` 用于确认任务是否保存了参考图列表；`has_role_reference` 用于确认绑定角色定妆图是否包含在该任务参考图中。
- 旧任务会显示 `reference_count: 0`、`has_role_reference: false`；新策略任务生成后应显示 `has_role_reference: true`。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
curl -s http://127.0.0.1:5679/api/v1/videos/12
curl -s 'http://127.0.0.1:5679/api/v1/videos?storyboard_id=1'
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
```

### 执行结果

- 后端 `npm run typecheck` 通过。
- 旧任务 12 验证通过：`reference_count` 为 0，`has_role_reference` 为 false，`required_role_references` 包含陈小满和陈大山角色定妆图。
- 镜头 1 的旧任务列表验证通过：历史任务 1、7 均为 `reference_count: 0`、`has_role_reference: false`。
- 前端 `npm run build` 通过。

### 遗留问题

- 需要重新生成视频后，用该接口确认新任务的 `has_role_reference` 变为 true，再进行肉眼验收。


## 2026-06-18 追加补强：前端轮询完成时校验角色参考

### 实现过程

- 前端视频任务轮询完成后，会检查后端返回的 `has_role_reference`。
- 如果视频任务完成但没有使用绑定角色定妆图参考，前端不会提示“视频生成完成”，而是把该镜头标记为失败并提示“视频任务未使用绑定角色定妆图参考”。
- 补充 `videoGenerationHasRoleReference` 和 `getVideoGenerationReferenceCount`，兼容 snake_case 与 camelCase 返回字段。
- 这样可以防止异常任务或旧策略任务被误判为一致性通过的视频。

### 验证命令

```bash
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
curl -s http://127.0.0.1:5679/api/v1/videos/7
```

### 执行结果

- 前端 `npm run build` 通过。
- 后端 `npm run typecheck` 通过。
- 旧视频任务 7 验证通过：`reference_count` 为 0、`has_role_reference` 为 false，前端完成轮询时会把这类任务识别为未使用角色定妆图参考。

### 遗留问题

- 仍需重新生成真实视频，并确认新任务 `has_role_reference: true` 后，再进行画面人物一致性的肉眼验收。


## 2026-06-18 追加补强：当前分镜视频必须来自最新合格任务

### 实现过程

- 分镜视频一致性校验新增当前视频路径检查。
- 除了要求最新完成的视频任务包含首帧和角色定妆图参考外，还要求分镜当前 `video_url` 等于该最新任务的 `local_path`。
- 如果最新任务已经生成，但分镜仍挂着旧视频路径，会标记为 `stale` 并提示“当前分镜视频不是最新生成的视频，请重新生成视频”。
- 该校验避免“最新任务合格，但页面仍播放旧视频”的假阳性。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
curl -s http://127.0.0.1:5679/api/v1/episodes/1/storyboards
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { eq } from 'drizzle-orm'; import { db, schema } from './src/db/index.ts'; import { getStoryboardCharacterIds } from './src/services/storyboard-character-binding.ts'; import { getStoryboardVideoConsistency } from './src/services/video-consistency-state.ts'; const [sb]=db.select().from(schema.storyboards).where(eq(schema.storyboards.id,1)).all(); console.log(JSON.stringify(getStoryboardVideoConsistency(sb, getStoryboardCharacterIds(sb.id)), null, 2));"
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
```

### 执行结果

- 后端 `npm run typecheck` 通过。
- 分镜列表接口验证通过：第 1 集 6 个旧视频仍被标记为需重生成。
- dry-run 验证通过：镜头 1 仍识别为 `stale`，原因是旧任务缺少陈小满角色定妆图。
- 前端 `npm run build` 通过。

### 遗留问题

- 仍需触发真实视频重生成，确认新任务完成后分镜 `video_url` 指向最新任务 `local_path`，且 `has_role_reference: true`。


## 2026-06-18 追加补强：豆包视频改为角色锚定首帧策略

### 实现过程

- 根据火山 Seedance 1.5 Pro 真实调用结果，调整一致性策略：豆包视频生成阶段不再把角色定妆图作为 `reference_image` 与 `first_frame` 混传。
- 火山视频 Adapter 在 `single` 和 `first_last` 模式下只发送 `role: first_frame` / `role: last_frame`，避免触发 `first/last frame content cannot be mixed with reference media content` 和当前模型不支持 `r2v` 的错误。
- 后端新增首帧角色参考校验：当前首帧必须能追溯到一条已完成的 `first_frame` 图片生成任务，并且该任务的参考图中包含绑定角色定妆图。
- 视频一致性校验改为两种通过方式：视频任务直接包含角色定妆图，或视频任务使用了由角色定妆图锚定的当前首帧。
- 视频任务接口补充 `direct_role_reference`、`has_character_anchored_first_frame`、`first_frame_reference_count`、`first_frame_consistency_message` 等诊断字段。
- 分镜列表接口补充首帧一致性字段，前端在生成视频前会阻止使用未由角色定妆图生成的旧首帧。
- 前端视频生成完成校验改为接受“直接角色图参考”或“角色锚定首帧”，并调整提示词，不再让豆包视频阶段误以为请求里包含角色定妆图。

### 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { VolcEngineVideoAdapter } from './src/services/adapters/volcengine-video.ts'; const req = new VolcEngineVideoAdapter().buildGenerateRequest({ provider:'volcengine', baseUrl:'https://api.chatfire.site/volcengine', apiKey:'x', model:'doubao-seedance-1-5-pro-251215' }, { id:1, prompt:'测试', model:'doubao-seedance-1-5-pro-251215', referenceMode:'single', imageUrl:'first-data', referenceImageUrls: JSON.stringify(['first-data','role-data','scene-data']), duration:5, aspectRatio:'16:9' }); console.log(JSON.stringify(req.body.content, null, 2));"
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npx tsx -e "import { eq } from 'drizzle-orm'; import { db, schema } from './src/db/index.ts'; import { getStoryboardCharacterIds } from './src/services/storyboard-character-binding.ts'; import { getStoryboardFirstFrameReferenceConsistency, getStoryboardVideoConsistency } from './src/services/video-consistency-state.ts'; const [sb]=db.select().from(schema.storyboards).where(eq(schema.storyboards.id,1)).all(); const ids=getStoryboardCharacterIds(sb.id); console.log(JSON.stringify({ first:getStoryboardFirstFrameReferenceConsistency(sb, ids), video:getStoryboardVideoConsistency(sb, ids) }, null, 2));"
```

### 执行结果

- 后端 `npm run typecheck` 通过。
- 前端 `npm run build` 通过。
- 火山视频 Adapter dry-run 通过：`single` 模式即使传入额外角色/场景参考图，最终请求体也只包含文本和 `role: first_frame`，不再混用 `reference_image`。
- 第 1 镜头当前数据校验通过：旧首帧任务未包含陈小满定妆图，因此 `firstFrameNeedsRegeneration: true`，视频也继续标记为需重生成。

### 遗留问题

- 需要先重新生成第 1 镜头首帧，确认新首帧任务包含绑定角色定妆图后，再用豆包 Seedance 1.5 Pro 生成视频。
- 真实视频仍需生成并肉眼验收人物前后一致性，当前改动只完成了接口策略和一致性校验闭环。


## 2026-06-18 真实验证：第 1 镜头角色锚定首帧到豆包视频成功

### 实现过程

- 对第 1 镜头先重生成首帧，图片任务 `15` 的参考图包含陈小满角色定妆图、相邻分镜帧和场景图。
- 新首帧生成完成后写回 `storyboards.first_frame_image`，并自动清空旧视频和合成产物。
- 再对第 1 镜头触发豆包 Seedance 视频任务 `16`，实际请求只发送文本和 `role: first_frame`，不再发送 `reference_image`。
- 视频任务仍保留 `reference_image_urls` 作为诊断追踪字段，接口用 `input_reference_count` 表示实际进入视频模型的图片数量。
- 任务 `15` 是热重启期间被中断轮询的旧金丝雀，不作为本次验收依据；任务 `16` 为稳定代码下的有效金丝雀。

### 验证命令

```bash
curl -s http://127.0.0.1:5679/api/v1/episodes/1/storyboards
curl -s http://127.0.0.1:5679/api/v1/videos/16
ffprobe -v error -show_entries format=duration,size -show_streams -of json data/static/videos/7c1a5b70-3518-4fa4-a17f-20c3df2fa219.mp4
ffmpeg -y -i data/static/videos/7c1a5b70-3518-4fa4-a17f-20c3df2fa219.mp4 -vf "fps=1,scale=360:-1" /tmp/huobao-check/shot16-%02d.jpg
```

### 执行结果

- 首帧任务 `15` 已完成，本地路径为 `static/images/652d9b60-8b59-47ac-b468-578bcefda284.jpeg`，首帧一致性返回 `has_character_anchored_first_frame: true`。
- 视频任务 `16` 已完成，本地路径为 `static/videos/7c1a5b70-3518-4fa4-a17f-20c3df2fa219.mp4`。
- 视频任务 `16` 诊断字段为 `reference_count: 3`、`input_reference_count: 1`、`direct_role_reference: false`、`has_character_anchored_first_frame: true`、`has_role_reference: true`。
- 第 1 镜头分镜接口返回 `video_needs_regeneration: false`，提示为“当前视频已使用由角色定妆图锚定的首帧参考”。
- `ffprobe` 验证视频为 H.264，1280x720，24fps，时长约 5.04 秒，文件约 7.2MB。
- 抽帧检查通过：第 1、3、5 秒画面非黑屏，人物服装、发型和樱桃园场景保持一致，未发现明显换人。

### 遗留问题

- 目前只完成第 1 镜头金丝雀验证；剩余镜头仍需按“先重生成角色锚定首帧，再生成视频”的流程逐个重跑。
- 豆包 Seedance 1.5 Pro 当前仍不能直接在视频阶段混传角色图和首帧；如果后续需要视频阶段直接多图角色参考，需要接入支持 `reference_image/r2v` 的视频模型或官方新接口。

补充备注：任务 `15` 因后端热重启中断轮询，已标记为 `stale`，错误说明为“热重启中断轮询，已由任务16重新生成并替代”；任务 `16` 保持为本次有效完成视频。


## 2026-06-18 真实验证：第 1 集 6 个镜头全部完成角色锚定视频

### 实现过程

- 对第 1 集镜头 2-6 逐个重生成首帧，确保每个 `first_frame` 图片任务的 `reference_images` 都包含绑定角色定妆图。
- 首帧完成后逐个触发豆包 Seedance 视频生成，避免并发任务互相干扰。
- 视频阶段继续只发送 `role: first_frame`，`reference_image_urls` 仅作为诊断追踪字段保存。
- 第 1 镜头沿用前一次已验证通过的视频任务 `16`；第 2-6 镜头分别生成视频任务 `17`、`18`、`19`、`20`、`21`。

### 验证命令

```bash
curl -s http://127.0.0.1:5679/api/v1/episodes/1/storyboards
for id in 16 17 18 19 20 21; do curl -s http://127.0.0.1:5679/api/v1/videos/$id; done
for f in data/static/videos/*.mp4; do ffprobe -v error -show_entries format=duration,size -of default=nw=1:nk=1 "$f"; done
ffmpeg -y -ss 2.5 -i data/static/videos/7c1a5b70-3518-4fa4-a17f-20c3df2fa219.mp4 -frames:v 1 -vf scale=360:-1 /tmp/huobao-episode1-check/shot1-mid.jpg
ffmpeg -y -ss 2.5 -i data/static/videos/69c1518b-4f97-4a7c-ae15-035521ba1fe3.mp4 -frames:v 1 -vf scale=360:-1 /tmp/huobao-episode1-check/shot2-mid.jpg
ffmpeg -y -ss 2.5 -i data/static/videos/36c4a215-925b-46c4-a27b-6cfef34b58e7.mp4 -frames:v 1 -vf scale=360:-1 /tmp/huobao-episode1-check/shot3-mid.jpg
ffmpeg -y -ss 2.5 -i data/static/videos/b0c20876-e008-49f2-9d6b-515d1b23fc13.mp4 -frames:v 1 -vf scale=360:-1 /tmp/huobao-episode1-check/shot4-mid.jpg
ffmpeg -y -ss 2.5 -i data/static/videos/955e65a9-1587-4034-afa0-608bc836c7b3.mp4 -frames:v 1 -vf scale=360:-1 /tmp/huobao-episode1-check/shot5-mid.jpg
ffmpeg -y -ss 2.5 -i data/static/videos/2345663a-d933-49a7-92a9-267fdf63769a.mp4 -frames:v 1 -vf scale=360:-1 /tmp/huobao-episode1-check/shot6-mid.jpg
```

### 执行结果

- 镜头 1-6 的 `first_frame_needs_regeneration` 均为 `false`，`has_character_anchored_first_frame` 均为 `true`。
- 镜头 1-6 的 `video_needs_regeneration` 均为 `false`，提示均为“当前视频已使用由角色定妆图锚定的首帧参考”。
- 视频任务结果：
  - 镜头 1：任务 `16`，`static/videos/7c1a5b70-3518-4fa4-a17f-20c3df2fa219.mp4`
  - 镜头 2：任务 `17`，`static/videos/69c1518b-4f97-4a7c-ae15-035521ba1fe3.mp4`
  - 镜头 3：任务 `18`，`static/videos/36c4a215-925b-46c4-a27b-6cfef34b58e7.mp4`
  - 镜头 4：任务 `19`，`static/videos/b0c20876-e008-49f2-9d6b-515d1b23fc13.mp4`
  - 镜头 5：任务 `20`，`static/videos/955e65a9-1587-4034-afa0-608bc836c7b3.mp4`
  - 镜头 6：任务 `21`，`static/videos/2345663a-d933-49a7-92a9-267fdf63769a.mp4`
- 任务 `16-21` 均为 `completed`，`input_reference_count` 均为 `1`，`has_character_anchored_first_frame` 均为 `true`，`has_role_reference` 均为 `true`。
- `ffprobe` 验证 6 个视频均约 5.05 秒，文件均可读。
- 抽帧检查通过：6 个镜头中段画面均非黑屏；陈小满、陈大山的服装、发型和樱桃园场景在镜头内保持一致，未发现明显换人或串脸。

### 遗留问题

- 当前已解决第 1 集 6 个镜头的视频人物一致性生成链路；后续合成/拼接整集需要基于这些新视频重新执行。
- 豆包 Seedance 1.5 Pro 仍不支持视频阶段混传角色图和首帧，因此继续使用“角色图锚定首帧，首帧驱动视频”的策略。

补充备注：旧首帧任务 `6`、`7`、`8` 曾停留在 `processing`，当前已被新的角色锚定首帧任务 `17`、`18`、`19` 替代，因此标记为 `stale`，避免后续排查误判仍有图片任务在执行。
