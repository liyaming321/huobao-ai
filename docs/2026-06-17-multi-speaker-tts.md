# 2026-06-17 多角色对白配音修复记录

## 实现过程

- 排查发现 AI 改写阶段已有角色与对白信息，但分镜拆解只保存 `dialogue` 一个文本字段，且未强约束逐行说话人，导致多角色对白容易被融合成一段自然文本。
- 强化分镜拆解 Agent 默认提示词：`dialogue` 必须逐行保留说话人，格式为 `角色名：台词` 或 `旁白：内容`；多角色对白不允许融合成自然段。
- 为 `save_storyboards` 与 `update_storyboard` 工具的 `dialogue` 字段补充 schema 描述，要求模型保留逐行角色名。
- 新增 `backend/src/services/storyboard-tts.ts`，支持解析多行对白，按每行说话人查找角色已分配音色，分别生成 TTS 后拼接成一个音频文件。
- 手动生成配音与单镜头合成内联配音统一改用多段对白 TTS 服务，避免一个镜头内多个角色共用同一个声音。
- 前端配音卡片显示多行对白的说话人汇总和纯台词内容，便于发现分镜对白是否仍被混合。

## 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build
```

## 执行结果

- 后端 TypeScript 类型检查通过。
- 前端 Nuxt 生产构建通过。

## 遗留问题

- 已有历史分镜如果对白已经被融合成自然段，系统无法百分百自动还原每句对应角色；需要重新运行分镜拆解，或手动把对白编辑为逐行 `角色名：台词`。
- 多段 TTS 拼接依赖本机 `ffmpeg` 可用；当前项目合成链路已依赖 `ffmpeg`，未新增额外依赖。
