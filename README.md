# dsh-poteto-gate

## 中文版简介

**dsh-poteto-gate** 是面向 DeepSeek Harness（DSH）的土豆姐式轻薄证据门禁插件：不注入常驻 system prompt，只在越线时发声——改完没做新验证却宣称「已完成」时轻推一句，并拦下新代码中的验证绕过指令；每条新的用户消息（包括同一轮插话）进入模型前，用一次短 LLM 调用改写成不超过 240 字的任务契约，同时按首个任务裁剪本次实际需要的工具与 Skill。

## English Introduction

**dsh-poteto-gate** is a thin Poteto-style evidence gate for DeepSeek Harness (DSH). It injects no permanent system prompt and stays quiet until a line is crossed: it nudges a turn that claims "done" without fresh verification, blocks new code that bypasses verification, and uses one short LLM call whenever a new user message enters — including a mid-turn interjection — to rewrite it into a task contract of at most 240 characters, while trimming the tools and skills the first task actually needs.

## What it does

- **Evidence gate** (`agent/turn-stopping`): after the last edit in a turn, if there is no successful verification (or the verification output contains failure signals) and the final text still claims done / fixed / tests passed, send one short `agent.steer` quoting the log (sequence, command, failing excerpt). At most one nudge per turn.
- **Anti-bypass gate** (`tools/pre-execute`): deny new code that writes `@ts-ignore`, `eslint-disable`, `type: ignore`, `test.skip`, `--no-verify`, etc. instead of fixing the cause.
- **Translator** (`agent/pre-step`): whenever a new untranslated user message enters the model — at step 1 or at a later step of the same turn — rewrite it into a ≤240-character `目标 / 完成判据 / 边界 / 先问` task contract. A short reply to a previous question keeps context and starts with `已确认：…`. System notices, the gate's own `dsh-poteto-gate：…` nudges and messages already carrying `[土豆姐翻译]` are left alone. Failures pass the original through untouched.
- **Dynamic tool and skill trimming** (`agent/inbox/inserted` + `agent/pre-step`, v0.5.0+, experimental): on the first task of a new session, hold the turn and ask a small selector for the minimal tool/skill set, restrict the rest with `agent.ctx.tools.restrict({ deny })`, and trim the skill catalog at step 1. Fail-open; it runs once per session so the tool prefix and prompt cache stay stable.
- **Switch and ledger**: `/poteto on|off|reset|状态` or the **Potato** button in the composer. Per-session state persists through the `potetoGate` projection.

No permanent system prompt is injected. Details: [中文详解](docs/DETAIL.zh.md) · [English details](docs/DETAIL.en.md).

## Status

- Plugin version: **0.5.2**
- DeepSeek Harness: tested on **0.4.0-rc.2**; engine range `>=0.3.0-rc.5 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`.
- Not yet published to npm.

### Known limits

- The gates are heuristic: they look for known shell verification keywords and a short list of bypass spellings; there is no semantic analysis.
- The translator and selector are single small LLM calls. They can drop details or keep/drop a tool by mistake; failures fail open.
- `cua_run_code` is a PTC program entry registered by DSH itself. Under a PTC preset, `tools.restrict()` cannot remove it; the v0.5.1 filter only removes it from the selected set, so the entry (and its computer-use description) can still remain on the tool list. Use a non-PTC preset, or `/poteto off` / `dynamic=false`, if that matters.
- The evidence/bypass gates themselves showed no token or speed gain in a small A/B test; their value is catching unverified "done" claims and verification-bypass instructions.

## Install

Install the bundle from the DeepSeek Harness plugin manager using this GitHub repository (`https://github.com/yiang0011-eng/dsh-poteto-gate`), or add the source folder as a local bundle. The manifest's `dsh.bundle.patch` points to `./cordis.patch.yml`.

## Config

`cordis.patch.yml` accepts these keys (all default to `true`):

| key | effect |
| --- | --- |
| `enabled` | master switch |
| `evidenceGate` | completion-claim verification gate |
| `bypassGate` | pre-execute anti-bypass check |
| `translator` | prompt-contract translator (opening messages and mid-turn interjections) |
| `dynamic` | first-task tool/skill trimming |

## Development

Run the tests with Node 22+:

```powershell
node --test test/index.test.mjs test/client.test.mjs
```

## Sources

The mechanism is inspired by Lauren Tan's (@poteto) writing and talks:

- https://poteto.fyi
- https://www.youtube.com/watch?v=wyM8cSv85hk (Latent Space, 2026-12-04)
- https://hifox.com/blog/software-factory-myth-product-first/ (Poteto pyramid v2, 2026-12-21)
- https://www.youtube.com/watch?v=O_zcc6Xl12g (All Code Is Slop, 2026-11-14)

## License

MIT © 2026 yiang0011-eng
