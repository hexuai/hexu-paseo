---
title: 语音
description: 配置本地优先的 ONNX、GGUF 或 OpenAI 语音模型，用于 Paseo 中的听写和免手动语音模式。
nav: 语音
---

# 语音 {#voice}

Paseo 内置语音支持，既可以在 Composer 中口述输入提示词，也可以通过免手动语音模式与编程环境对话。

语音功能采用本地优先设计。你可以在本地用 `sherpa-onnx`（ONNX）识别和合成语音，或用 `transcribe.cpp`（GGUF）识别语音，也可以按使用位置单独配置 OpenAI（或任意 OpenAI 兼容端点）。语音模式的推理与编排会直接复用主机上已安装并完成认证的任意 Agent Provider。

## 工作原理 {#how-voice-works}

- **语音输入与输出**：听写语音转文字（`features.dictation.stt`）、语音模式聆听（`features.voiceMode.stt`）以及语音模式朗读（`features.voiceMode.tts`）各自独立选择 `local` 或 `openai`。
- **本地语音运行时**。`sherpa-onnx` v2.0.4 通过 ONNX Runtime 在 CPU 上执行语音识别与合成。`transcribe.cpp` v0.6.0 使用 GGML，在 GPU（Vulkan、Metal 或 CUDA）或 CPU 上运行单文件 `.gguf` 语音识别模型。
- **语音 LLM 编排**：一个由你配置的 Provider（`features.voiceMode.llm.provider` 或 `PASEO_VOICE_LLM_PROVIDER`）驱动的隐藏 Agent 会话，支持主机上任意有效的已配置 Provider ID。
- **语音输出工具**：Agent 也可以通过 [`speak`](/docs/reference/mcp#speak) MCP 工具朗读回复内容。

听写默认开启。语音模式默认关闭，需要在 **设置 → 主机 → 语音** 中开启，或将 `features.voiceMode.enabled` 设为 `true`。

## 本地语音 {#local-speech}

本地语音默认使用 `parakeet-tdt-0.6b-v2-int8` 作为语音转文字模型，使用 `kokoro-en-v0_19`（`speakerId: 0`）作为文字转语音模型。

已启用功能所缺失的模型会在 daemon 启动时自动下载到 `$PASEO_HOME/models/local-speech`，并且只会下载缺失的文件。打开 **设置 → 主机 → 语音** 可查看本地模型的运行时、大小和支持的语言，也可选择推荐预设，或手动下载和删除模型。

### 本地 STT 模型与语言支持 {#local-stt-models-and-language-support}

| 模型 ID                                      | 运行时           | 下载大小 | 支持语言                                            |
| -------------------------------------------- | ---------------- | -------- | --------------------------------------------------- |
| `parakeet-tdt-0.6b-v2-int8`                  | `sherpa-onnx`    | 482 MB   | 仅英语（默认）                                      |
| `parakeet-tdt-110m-en-int8`                  | `sherpa-onnx`    | 108 MB   | 仅英语                                              |
| `parakeet-tdt-0.6b-v3-int8`                  | `sherpa-onnx`    | 488 MB   | 25 种欧洲语言，自动检测                             |
| `whisper-tiny-en`                            | `sherpa-onnx`    | 118 MB   | 仅英语                                              |
| `whisper-base`                               | `sherpa-onnx`    | 208 MB   | 99 种语言，自动检测                                 |
| `whisper-turbo`                              | `sherpa-onnx`    | 564 MB   | 99 种语言及粤语，自动检测                           |
| `sense-voice-int8`                           | `sherpa-onnx`    | 166 MB   | 中文、粤语、英语、日语、韩语                        |
| `dolphin-base-int8`                          | `sherpa-onnx`    | 81 MB    | 40 种亚洲及中东语言                                 |
| `giga-am-v3-ru`                              | `sherpa-onnx`    | 170 MB   | 俄语                                                |
| `parakeet-tdt-ctc-0.6b-ja-int8`              | `sherpa-onnx`    | 489 MB   | 仅日语                                              |
| `nemotron-3.5-asr-streaming-0.6b-560ms-int8` | `sherpa-onnx`    | 475 MB   | 40 种语言或地区变体（流式），自动检测               |
| `moonshine-base-en-v2-int8`                  | `sherpa-onnx`    | 111 MB   | 仅英语                                              |
| `gguf-parakeet-tdt-0.6b-v2-q8`               | `transcribe-cpp` | 730 MB   | 仅英语（GPU 或 CPU）                                |
| `gguf-parakeet-tdt-0.6b-v3-q8`               | `transcribe-cpp` | 740 MB   | 25 种欧洲语言，自动检测（GPU 或 CPU）               |
| `gguf-cohere-transcribe-2.0-nano-q8`         | `transcribe-cpp` | 528 MB   | 14 种语言（含中日韩语言），自动检测（GPU 或 CPU）   |
| `gguf-moonshine-streaming-medium-q8`         | `transcribe-cpp` | 296 MB   | 仅英语，低延迟流式识别（GPU 或 CPU）                |
| `gguf-nemotron-3.5-asr-streaming-0.6b-q8`    | `transcribe-cpp` | 751 MB   | 40 种语言或地区变体（流式），自动检测（GPU 或 CPU） |

### 推荐配置 {#recommended-setups}

在 **设置 → 主机 → 语音** 中可一键选择以下预设。

| 场景                                      | 模型 ID                                   | 设备   | 说明                                                                              |
| ----------------------------------------- | ----------------------------------------- | ------ | --------------------------------------------------------------------------------- |
| **综合首选（GPU）**                       | `gguf-cohere-transcribe-2.0-nano-q8`      | `gpu`  | 14 种语言（含中日韩语言），强噪声下词错误率为 0%，GPU 上约为实时速度的 225 倍     |
| **最快英语识别（GPU）**                   | `gguf-parakeet-tdt-0.6b-v2-q8`            | `gpu`  | 仅英语，信噪比低至 −5 dB 时词错误率为 0%，约为实时速度的 245 倍，主机内存占用最低 |
| **英语首选（仅 CPU）**                    | `parakeet-tdt-0.6b-v2-int8`               | `cpu`  | 噪声下词错误率为 0%，仅用 CPU 时约为实时速度的 11–14 倍                           |
| **最快轻量模型（CPU）**                   | `gguf-moonshine-streaming-medium-q8`      | `cpu`  | 下载大小 296 MB，冷启动约 31 ms，CPU 上约为实时速度的 18 倍                       |
| **欧洲多语言（CPU）**                     | `parakeet-tdt-0.6b-v3-int8`               | `cpu`  | 自动检测 25 种欧洲语言，CPU 上约为实时速度的 18 倍                                |
| **多语言流式识别（40 种语言或地区变体）** | `gguf-nemotron-3.5-asr-streaming-0.6b-q8` | `auto` | CPU 上速度为 ONNX 版的 5.5 倍，有可用的 GPU 时可加速                              |

### 计算设备与语言 {#compute-device-and-language}

本地 STT 的 `device` 支持 `"auto"`、`"gpu"` 和 `"cpu"`。默认值为 `"auto"`，`transcribe-cpp` 优先使用可用的 GPU，否则使用 CPU。`sherpa-onnx` 模型始终使用 CPU。可通过 `PASEO_DICTATION_LOCAL_STT_DEVICE` 或 `PASEO_VOICE_LOCAL_STT_DEVICE` 覆盖此设置。

`language` 字段会同时传递给两种 Provider 的语音转文字会话。本地识别模型目前会自动检测说话语言，设置 `language` 不会扩展模型本身支持的语言范围。听写时留空 `features.dictation.stt.language` 即可自动检测；若省略 `features.voiceMode.stt.language`，Paseo 会优先沿用听写语言，再退回到 `en`。

`config.json` 中的默认本地配置示例：

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8" }
    },
    "voiceMode": {
      "llm": { "provider": "claude", "model": "haiku" },
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8" },
      "tts": { "provider": "local", "model": "kokoro-en-v0_19", "speakerId": 0 }
    }
  },
  "providers": {
    "local": {
      "modelsDir": "~/.paseo/models/local-speech"
    }
  }
}
```

以下示例使用 `transcribe.cpp` 为多语言本地听写启用 GPU 加速。仅使用 CPU 的主机可选用 `parakeet-tdt-0.6b-v3-int8`。

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": {
        "provider": "local",
        "model": "gguf-cohere-transcribe-2.0-nano-q8",
        "device": "gpu"
      }
    }
  }
}
```

## OpenAI 语音 {#openai-speech}

将 `provider` 设为 `openai`，并在每个需要使用的位置内联配置凭据。听写、语音模式聆听和语音模式朗读各自拥有独立的 `apiKey`、`baseUrl` 和 `model`：

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": {
        "provider": "openai",
        "apiKey": "sk-...",
        "model": "gpt-transcribe"
      }
    },
    "voiceMode": {
      "enabled": true,
      "stt": {
        "provider": "openai",
        "apiKey": "sk-...",
        "baseUrl": "https://api.openai.com/v1",
        "model": "gpt-transcribe",
        "language": "en"
      },
      "tts": {
        "provider": "openai",
        "baseUrl": "https://your-server/v1",
        "model": "tts-1",
        "voice": "alloy"
      }
    }
  }
}
```

| Provider | 语音转文字字段                                                  | 文字转语音字段                        |
| -------- | --------------------------------------------------------------- | ------------------------------------- |
| `local`  | `model`、`device`、`language`                                   | `model`、`speakerId`、`speed`         |
| `openai` | `apiKey`、`baseUrl`、`model`、`language`、`confidenceThreshold` | `apiKey`、`baseUrl`、`model`、`voice` |

除 `provider` 外的字段均可选；省略 `model` 时使用 Provider 的默认模型。OpenAI 的 `model` 和 `voice` 字段接受 OpenAI 兼容服务器的自定义 ID。保存在主机上的 API 密钥在应用中为只写状态。

OpenAI 已于 2027 年 1 月 6 日停用托管的文字转语音服务（`api.openai.com` 上的 `/v1/audio/speech`）。当 `features.voiceMode.tts` 使用 `provider: "openai"` 时，Paseo 要求配置自定义的非 OpenAI `baseUrl`（直接写在站点配置中，或通过 `OPENAI_TTS_BASE_URL` / `OPENAI_BASE_URL` 设置）。未配置自定义 `baseUrl` 的旧 `config.json` 仍可正常加载，但 Paseo 会将文字转语音标记为不可用，直到你切换为 `local` 或设置 OpenAI 兼容服务器 URL。

已保存的内联 `apiKey` 或 `baseUrl` 优先于环境变量。当已保存的 `baseUrl` 指向自定义 OpenAI 兼容服务器（除 `api.openai.com` 外的任何主机）时，Paseo 仅使用该站点保存的 `apiKey`（不会回退到 `OPENAI_STT_API_KEY`、`OPENAI_TTS_API_KEY` 或 `OPENAI_API_KEY`），不发送 `OpenAI-Organization` 和 `OpenAI-Project`，并且允许不配置 API 密钥。若未保存内联 `baseUrl`，语音转文字会检查 `OPENAI_STT_BASE_URL`，文字转语音会检查 `OPENAI_TTS_BASE_URL`，两者最终都会回退到 `OPENAI_BASE_URL`；通过环境变量指定的自定义 URL 可以使用环境变量密钥，也可以无密钥运行。对于 `api.openai.com` 的语音转文字，Paseo 会读取 `OPENAI_STT_API_KEY`，最终回退到 `OPENAI_API_KEY`。

在 `api.openai.com` 上，语音转文字默认使用 `gpt-transcribe`，并会在运行时将即将下线的模型 ID（`whisper-1`、`gpt-4o-transcribe`、`gpt-4o-mini-transcribe` 及带日期的快照）升级为 `gpt-transcribe`，不会修改 `config.json`。在自定义 `baseUrl` 服务器上，Paseo 会原样保留所配置的 `model`（省略时默认为 `whisper-1`）。这些凭据仅用于 Paseo 语音流量。

旧版 `providers.openai` 配置会自动加载到缺少内联值的 OpenAI 使用位置，并在下次保存时迁移为内联结构。如果没有可接收该密钥的 OpenAI 使用位置，旧密钥会被丢弃并记录警告。

在配置的 OpenAI `baseUrl` 下，Paseo 会调用以下路径：

- 听写 STT：`/v1/audio/transcriptions`
- 语音模式 STT：`/v1/audio/transcriptions`
- 语音模式 TTS（需要自定义 OpenAI 兼容 `baseUrl`）：`/v1/audio/speech`

## 转录提示词 {#transcription-prompt}

使用 OpenAI Provider（包括兼容服务器）时，Paseo 默认不发送转录提示词。Whisper 系列模型会将 `prompt` 视作转录上下文，指令性文本可能导致转录失真或偏移识别语种。不发送提示词并不能消除静音或背景噪声中的所有幻觉。

如果希望在 OpenAI 听写时偏向项目专有词汇，请在启动 daemon 的同一个终端中导出 `PASEO_DICTATION_TRANSCRIPTION_PROMPT`。空值或仅含空白字符的值会视为未设置。本地 Provider 会忽略此变量，语音模式也从不发送提示词。

```bash
export PASEO_DICTATION_TRANSCRIPTION_PROMPT="Vocabulary: Paseo, TypeScript."
```

## 热重载与环境变量覆盖 {#live-reload-and-environment-overrides}

在 **设置 → 主机 → 语音** 中保存或运行 `paseo reload` 时，对 `features.dictation.*` 和 `features.voiceMode.*` 的更改会实时生效，除非对应路径被部署环境变量覆盖。修改 `providers.local.modelsDir` 则需要运行 `paseo daemon restart`。

`PASEO_VOICE_LLM_PROVIDER` 接受主机上任意有效的已配置 Provider ID，包括内置和自定义 Provider。完整的语音环境变量列表请参见[环境变量](/docs/reference/configuration#environment-variables)。

## 使用须知 {#operational-notes}

语音模式可以启动并控制 Agent 会话。请像对待直接输入的 Agent 指令一样谨慎对待语音提示词，尤其是在涉及工作目录或破坏性操作时。
