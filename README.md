# dsh-poteto-gate

## 中文版简介

**dsh-poteto-gate** 是面向 DeepSeek Harness（DSH）的土豆姐式轻薄证据门禁插件：不注入常驻 system prompt，只在越线时发声——改完没做新验证、只写测试没跑、用普通测试冒充性能/视觉证据，或长任务只说「已完成」不给交付摘要时轻推一句，并拦下新代码中的验证绕过指令；明确说「未验证」「无法复现」「风险太大」是合法停线出口。每条新的用户消息（包括同一轮插话）进入模型前，用一次短 LLM 调用忠实翻译成中文，同时按首个任务裁剪本次实际需要的工具与 Skill。v0.7.0 把最新 Poteto 原则落成确定性校验：译文不得扩写短回复、不得丢失数字/路径/链接，越线时原样放行。

## English Introduction

**dsh-poteto-gate** is a thin Poteto-style evidence gate for DeepSeek Harness (DSH). It injects no permanent system prompt and stays quiet until a line is crossed: it nudges a turn that claims "done" without fresh matching evidence — no verification after an edit, tests written but not run, ordinary tests passed off as performance or visual proof, or a long task with no delivery summary — blocks new code that bypasses verification, and treats "unverified", "cannot reproduce" and "too risky" as legitimate stop-line exits. One short LLM call faithfully translates each new user message (including a mid-turn interjection) into Chinese, while trimming the tools and skills the first task actually needs. v0.7.0 turns the latest Poteto lesson into a deterministic check: reject translations that balloon a short reply or drop numbers, paths or links, and fail open to the original text.

## What it does

- **Evidence gate** (`agent/turn-stopping`): classify the claim before accepting it. After the last edit there must be a fresh successful verification; a failed run (`N failed`, `not ok`, `AssertionError`, non-zero exit, ...) overrides an earlier success and is quoted back with its sequence, command and failing excerpt. Writing a test file, or only claiming tests passed, is not a successful run. A bug-fix claim gets a reproduction or before/after reminder. At most one nudge per turn.
- **Performance, visual and real-app evidence**: a green unit test is not proof of "60fps", "zero dependency", "faster" or "works in the real app". Performance claims need a baseline / benchmark / trace or before-after comparison; visual claims need a real-app screenshot, recording or Playwright result after the last edit. If the evidence is unavailable, the model is asked to downgrade the claim.
- **Stop-line exits and independent review**: "未验证 / 无法复现 / 不是 bug / 风险太大" are explicit legal conclusions, so the gate does not push for a fake completion. A high-risk change (login, permissions, sync, delete, migration, release, security, ...) adds a hint to get an independent review from another model or an agent that did not implement it; the plugin never spawns one automatically.
- **Long-task delivery summary**: after a long turn (8+ tool calls), a verified "done" must include a short delivery summary: what changed, what command ran and its result, the artifact/path, and what remains unverified.
- **Anti-bypass gate** (`tools/pre-execute`): deny new code that writes `@ts-ignore`, `eslint-disable`, `type: ignore`, `test.skip`, `--no-verify`, etc. instead of fixing the cause.
- **Translator** (`agent/pre-step`): whenever a new untranslated user message enters the model — at step 1 or at a later step of the same turn — faithfully translate it into Chinese, preserving proper names, paths, numbers, option numbers and tone. Short replies stay short; context is used only to understand reference, never to invent a question, requirement or confirmation step. System notices, the gate's own `dsh-poteto-gate：…` nudges and messages already carrying `[土豆姐翻译]` are left alone. v0.6.1 adds a deterministic guard: if the model output contains task-contract headings or asks for confirmation, discard it and pass the original through untouched. v0.7.0 adds length-expansion and protected-token checks, so a short reply cannot become a plan and numbers, paths and links cannot silently disappear.
- **Dynamic tool and skill trimming** (`agent/inbox/inserted` + `agent/pre-step`, v0.5.0+, experimental): on the first task of a new session, hold the turn and ask a small selector for the minimal tool/skill set, restrict the rest with `agent.ctx.tools.restrict({ deny })`, and trim the skill catalog at step 1. Fail-open; it runs once per session so the tool prefix and prompt cache stay stable.
- **Switch and ledger**: `/poteto on|off|reset|状态` or the **Potato** button in the composer. Per-session state persists through the `potetoGate` projection.

No permanent system prompt is injected. Details: [中文详解](docs/DETAIL.zh.md) · [English details](docs/DETAIL.en.md).

## Repeated corrections

If the same mistake has been corrected twice, fix the layer instead of repeating the reminder: add a lint/type rule, a regression test, or a project-level rule. The plugin deliberately does not accumulate prompt rules automatically; this is a working convention, not a gate.

## Status

- Plugin version: **0.7.0**
- DeepSeek Harness: tested on **0.4.0-rc.2**; engine range `>=0.3.0-rc.5 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`.
- Not yet published to npm.

### Known limits

- The gates are heuristic: they look for known shell verification keywords and a short list of bypass spellings; there is no semantic analysis.
- The translator and selector are single small LLM calls. They can drop details or keep/drop a tool by mistake; failures fail open.
- The translator is still a single small LLM call and can drop or blur details; v0.6.1 rejects task-contract/confirmation phrasing and fails open to the raw message, but the guard is pattern-based. The evidence gate is also a nudge, not a sandbox. Heuristic claim detection can miss unusual wording or flag an over-broad claim.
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
- https://x.com/poteto/status/2139142978375463208 (new fav grok 5 perf prompts, 2027-01-02)
- https://x.com/poteto/status/2139152560208703686 (reasoning effort defaults, 2027-01-02)

## License

MIT © 2026 yiang0011-eng
