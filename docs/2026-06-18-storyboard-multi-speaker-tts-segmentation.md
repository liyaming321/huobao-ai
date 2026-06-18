# 2026-06-18 分镜多角色配音分段修复记录

## 实现过程

- 排查发现分镜 TTS 的根因不是厂商音色，而是分镜对白里经常出现“单行包含多个角色台词”或“无角色标签的连续对白”，后端原逻辑会把整段当作一条音轨处理。
- 在 `backend/src/services/storyboard-tts.ts` 中增强分镜配音解析：
  - 保留逐行对白解析；
  - 支持单行内多个 `角色名：台词` 片段拆分；
  - 对与格式化剧本可对齐的无标注对白，按剧本顺序补回说话人；
  - 解析完成后再按段分别调用 TTS 并拼接为一个分镜音频。
- 在 `backend/src/services/storyboard-character-binding.ts` 中补充角色别名，加入 `爸 / 爸爸 / 老爸 / 爹` 等口语称呼，提升“说话人 -> 角色音色”匹配命中率。
- 在 `backend/src/services/tts-voice-resolver.ts` 中增加别名匹配，避免说话人不是角色全名时误回落到默认音色。

## 验证命令

```bash
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck
cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH ./node_modules/.bin/tsx src/services/storyboard-tts-sample.ts
```

## 执行结果

- `npm run typecheck` 通过。
- 样例验证结果正确：
  - `陈小满：家人们...`
  - `陈大山：丢人现眼！`
  - `陈小满：爸！你干什么？我这儿还有三千多人在线呢！`
  - `陈大山：你在那儿耍猴呢？...`
- 这说明分镜内多角色对白已经可以按角色分段生成，不会再整段套同一个音色。

## 遗留问题

- 目前只针对“已有剧本/已写分镜内容”的稳定拆分做了修复；如果上游 AI 生成的对白标签本身严重缺失，仍建议先把分镜改回 `角色名：台词` 的格式。
- 子句级拆分主要依赖中文标点，极少数没有标点的长句还可能需要人工微调。
