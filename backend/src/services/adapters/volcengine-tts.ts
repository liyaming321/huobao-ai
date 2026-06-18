/**
 * 火山引擎豆包语音合成 Adapter。
 * API: POST /api/v3/tts/unidirectional
 * 官方 V3 HTTP Chunked 接口：新版控制台使用 X-Api-Key 鉴权，返回一行或多行 JSON。
 */
import { v4 as uuid } from 'uuid'
import type { AIConfig, TTSProviderAdapter } from './types'
import { joinProviderUrl } from './url'

interface TTSParams {
  text: string
  voice: string
  speed?: number
  model?: string
}

interface VolcEngineTTSAuth {
  appId?: string
  apiKey?: string
  accessKey?: string
}

export class VolcEngineTTSAdapter implements TTSProviderAdapter {
  provider = 'volcengine'

  /**
   * 构建豆包语音 V3 HTTP Chunked 请求。
   */
  buildGenerateRequest(config: AIConfig, params: TTSParams) {
    const auth = parseAuth(config.apiKey)
    const model = params.model || config.model || 'seed-tts-2.0'
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Api-Resource-Id': model,
      'X-Api-Request-Id': uuid(),
    }
    if (auth.apiKey) {
      headers['X-Api-Key'] = auth.apiKey
    } else if (auth.appId && auth.accessKey) {
      headers['X-Api-App-Id'] = auth.appId
      headers['X-Api-Access-Key'] = auth.accessKey
    }

    const body = {
      user: {
        uid: 'huobao-drama',
      },
      req_params: {
        text: params.text,
        speaker: normalizeSpeaker(params.voice),
        audio_params: {
          format: 'mp3',
          sample_rate: 24000,
          speech_rate: normalizeSpeechRate(params.speed),
        },
      },
    }

    return {
      url: joinProviderUrl(config.baseUrl || 'https://openspeech.bytedance.com', '', '/api/v3/tts/unidirectional'),
      method: 'POST',
      headers,
      body,
    }
  }

  /**
   * 解析已反序列化的豆包语音响应。
   */
  parseResponse(result: any) {
    return parseVolcEngineTTSChunks(JSON.stringify(result))
  }

  /**
   * 解析 HTTP Chunked 或 SSE 文本响应。
   */
  parseResponseText(text: string) {
    return parseVolcEngineTTSChunks(text)
  }
}

/**
 * 解析配置中的鉴权信息。
 * 新版控制台只需要填写 API Key；旧版控制台可填写 appid:access_token。
 */
function parseAuth(apiKey: string): VolcEngineTTSAuth {
  const raw = String(apiKey || '').trim()
  const parts = raw.split(':').map(item => item.trim()).filter(Boolean)
  if (parts.length >= 3) return { appId: parts[0], accessKey: parts[2] }
  if (parts.length === 2) return { appId: parts[0], accessKey: parts[1] }
  return { apiKey: raw }
}

/**
 * 将历史默认音色映射成豆包语音音色。
 */
function normalizeSpeaker(voice?: string) {
  const value = String(voice || '').trim()
  if (value.startsWith('zh_')) return value

  const legacyMap: Record<string, string> = {
    alloy: 'zh_male_M392_conversation_wvae_bigtts',
    echo: 'zh_male_silang_mars_bigtts',
    fable: 'zh_male_jieshuoxiaoming_moon_bigtts',
    onyx: 'zh_male_silang_mars_bigtts',
    nova: 'zh_female_wanwanxiaohe_moon_bigtts',
    shimmer: 'zh_female_cancan_mars_bigtts',
  }
  return legacyMap[value] || 'zh_male_M392_conversation_wvae_bigtts'
}

/**
 * 将前端 0.5-2.0 倍速转换为豆包语音 speech_rate。
 */
function normalizeSpeechRate(speed?: number) {
  const parsed = Number(speed ?? 1)
  if (!Number.isFinite(parsed)) return 0
  return Math.round((Math.min(2, Math.max(0.5, parsed)) - 1) * 100)
}

/**
 * 将豆包语音多行 JSON / SSE 响应合并成单段音频。
 */
function parseVolcEngineTTSChunks(text: string) {
  const chunks = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(parseChunk)
    .filter(Boolean)

  const failed = chunks.find(chunk => {
    const code = chunk.header?.code ?? chunk.code ?? chunk.status_code ?? chunk.statusCode
    return code && ![0, 20000000].includes(Number(code)) && String(code).toLowerCase() !== 'success'
  })
  if (failed) {
    throw new Error(failed.header?.message || failed.message || failed.msg || failed.status_text || 'Doubao TTS generation failed')
  }

  const audioBase64 = chunks
    .map(chunk => chunk.data || chunk.audio || chunk.result?.data || chunk.result?.audio || chunk.payload_msg?.data || chunk.payload?.data)
    .filter(Boolean)
    .join('')
  if (!audioBase64) throw new Error('No audio data in Doubao TTS response')

  const meta = chunks[chunks.length - 1] || {}
  return {
    audioBase64,
    audioLength: Number(meta.duration || meta.audio_length || meta.result?.duration || 0),
    sampleRate: Number(meta.sample_rate || meta.result?.sample_rate || 24000),
    bitrate: Number(meta.bitrate || meta.result?.bitrate || 128000),
    format: String(meta.format || meta.result?.format || 'mp3'),
    channel: Number(meta.channel || meta.result?.channel || 1),
  }
}

/**
 * 解析单行响应，兼容 SSE 的 data: 前缀。
 */
function parseChunk(line: string) {
  if (line.startsWith('event:')) return null
  const payload = line.startsWith('data:') ? line.slice(5).trim() : line
  try {
    return JSON.parse(payload)
  } catch {
    return { data: payload }
  }
}
