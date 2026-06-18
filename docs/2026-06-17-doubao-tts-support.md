# 2026-06-17 豆包语音 TTS 支持变更记录

## 实现过程

- 新增火山引擎豆包语音 TTS Adapter，支持 `POST /api/v3/tts/unidirectional`，默认模型为 `seed-tts-2.0`。
- 扩展 TTS 返回解析，支持 MiniMax hex、豆包 base64 分片和二进制 buffer 三种音频数据形态。
- 在 TTS Adapter 注册表中增加 `volcengine`，保留 MiniMax 原有实现。
- 为豆包语音增加内置中文音色列表，供前端手动选择和 Agent 音色分配使用。
- 修正 AI 配置测试逻辑，使 `volcengine + audio` 使用豆包语音真实探针，而不是误走图片接口。
- 前端音频配置服务商收敛为 `minimax` 和 `doubao`，其中 `doubao` 对应后端 provider `volcengine`。
- 日志脱敏增加 `X-Api-Access-Key` 类字段，并为全局请求体日志增加 `api_key` 等敏感字段脱敏，避免豆包语音调试日志泄露密钥。
- 根据真实接口错误补充 `X-Api-App-Key` 请求头，并兼容历史 MiniMax 音色 ID 到豆包音色 ID 的映射。
- 修正豆包音频配置测试逻辑，`401/403` 不再被当作测试正常；只有真实 TTS 响应可解析时才认为通过。
- 兼容豆包成功响应码 `20000000` 与 `payload_msg.data` 音频字段。
- 根据火山引擎官方文档 `HTTP Chunked/SSE单向流式-V3` 重新核对接入方式，修正豆包语音新版控制台鉴权：单个 API Key 改为请求头 `X-Api-Key`，资源模型继续使用 `X-Api-Resource-Id`。
- 移除豆包语音请求中的错误 `Authorization: Bearer`、`X-Api-App-Key` 组合；仅在用户填写旧版 `appid:access_token` 格式时使用 `X-Api-App-Id` 和 `X-Api-Access-Key`。
- 响应解析兼容官方 HTTP Chunked 与 SSE 的 `data:` 行格式，音频分片从 `data` 字段拼接为 base64 后保存。

## 验证命令

```bash
cd backend && npm run typecheck
cd frontend && npm run build
```

## 执行结果

- `cd backend && npm run typecheck`：通过，脱敏中间件变更后复跑仍通过。
- `cd frontend && npm run build`：通过。
- `cd backend && npm run typecheck`：补充 `X-Api-App-Key` 与音色映射后复跑通过。
- `cd backend && npm run typecheck`：修正测试判定和豆包响应解析后复跑通过。
- `cd backend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run typecheck`：按官方 `X-Api-Key` 鉴权修复后复跑通过。
- `cd frontend && env PATH=/opt/homebrew/Cellar/node/25.9.0_2/bin:$PATH npm run build`：按官方 `X-Api-Key` 鉴权修复后复跑通过。

## 遗留问题

- 豆包语音官方音色列表目前采用内置常用中文音色，暂未接入动态同步接口。
- 豆包语音 API 存在新旧认证形态差异，当前实现支持新版单 API Key，以及旧版 `appid:access_token` 两种配置形式。
- 此前测试中豆包返回 `401 / 45000010 / load grant: requested grant not found in SaaS storage`。经官方文档核对，项目当时把新版 API Key 错放到了旧版/非官方请求头组合里，本次已修正为 `X-Api-Key`。
