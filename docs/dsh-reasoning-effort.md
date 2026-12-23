# DSH 选 max 却只到 high：修复说明

> 现在 README 推荐 DSH 走 OpenAI Chat Completions 协议（`/codebuddy/v1`），该协议下 `reasoning_effort` 由 DSH 直接透传，选哪档发哪档，不需要本文的兼容补丁。本文只适用于仍走 Anthropic Messages（`/codebuddy/anthropic`）的接入方式。

**症状**：DSH（DeepSeek Harness）里选 `max` 推理强度，代理日志却只显示 `requested: default, effort: high`。

**原因**：DSH 内置的 pi-ai 默认用旧版 Anthropic thinking 写法（`thinking.type=enabled` + `budget_tokens`）。本代理 `src/services/codebuddy/translator.js` 的 `resolveThinkingConfig` 收到 `budget_tokens` 只能按阈值猜档：≤4000→low，≤16000→medium，其余→high，最高只到 high；`thinking.type=adaptive` 不带 `output_config.effort` 时也按默认 high。新版 Claude Code 这类直接发 `output_config.effort` 的客户端不受影响。

**修复（客户端侧，不改代理代码）**：在 DSH 的 profile 补丁文件里，给连本代理的 provider 下每个模型加 `compat.forceAdaptiveThinking: true`，让 pi-ai 改用 `thinking.type=adaptive` + `output_config.effort`，你选哪档就发哪档。

文件位置：桌面版 `C:\Users\<用户名>\.dsh\profiles\desktop\cordis.patch.yml`；其他形态在 `~/.dsh` 下对应 profile 目录的 `cordis.patch.yml`。

在 `llm-pi-ai` 插件（`@deepseek-ai/dsh-llm-pi-ai`）的 `providers` 下找到你的 provider，逐个模型加（`compat:` 与 `id` 同级）：

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      alldeep:                       # 换成你的 provider 名
        api: anthropic-messages
        baseURL: http://127.0.0.1:3088/codebuddy/anthropic
        models:
          - id: deepseek-v4.1-flash-sg
            reasoningEfforts:
              low: low
              high: high
              max: max
            compat:
              forceAdaptiveThinking: true
```

改完**重启 DSH**（热重载不一定生效）。

**验证**：代理控制台日志出现 `requested: max, effort: max` 即生效（选 low 则 `requested: low, effort: low`）。

**边界**：
- 配置只对本机本 profile 生效，别人用同一代理要各自加。
- 代理仍按上游 `/v3/config` 返回的能力元数据校对档位，上游不支持时会就近取档（如 max→high），属正常。
- 该模式属官方支持的兼容开关，但可能多出 `thinking-pair-violated` 警告或 400；回退时删掉 `compat` 两行重启即可。
