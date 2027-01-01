# dsh-poteto-gate v0.5.2

A thin Poteto-style evidence gate for DeepSeek Harness. No permanent system prompt and no fixed prompt injection; the gate only speaks when a line is crossed. At the start there is also a background "Poteto prompt translator": the user says one sentence, a short LLM call rewrites it into a <=240-character task contract, and the agent starts.

## The mechanism, distilled from Lauren Tan (@poteto)

1. **Too much prompt makes the model dumber.** If code, lint, types, or tests can enforce it, do not write it as prose. Her 2026-12-21 "Poteto pyramid v2" ranks leverage: codebase / lint / types / tests → runtime verification → written rules → human review; and notes that "1000 Skill descriptions injected at every session start burn tokens".
2. **System prompt and Skill are only bug fixes (Latent Space, 2026-12-04).** Fix the environment first. When the model still errs, ask whether it can become a deterministic check before writing a sentence.
3. **"In your own words" / sharpen.** The user asks on demand instead of pre-loading a wall of prompt text.
4. **Quality before throughput.** Automate what can be checked; leave only what cannot to humans.

Accordingly this plugin has one gate, one block, one ledger — always at the moment of a crossing, never resident.

## 1. Evidence gate (agent/turn-stopping)

At a turn-stopping boundary the gate reads the session log: after the last successful write / edit / apply_patch, is there a successful verification command (npm/pnpm test or build, pytest, go test, node --test, tsc, eslint ...)? Since v0.4.0 the gate also inspects the output itself: `N failed`, `not ok`, `N errors`, `AssertionError`, a non-zero `[exit code: N]`, or `FAIL` marks the run as failed even when the tool did not flag an error. If a failed run stands without a later success, or an edit has no verification, and the last assistant text still claims "done / fixed / tests passed" (and does not admit it is unverified), the gate sends one short `agent.steer` message that quotes the failing seq, command and excerpt from the log and asks the model to correct itself or re-run. A turn with no edit is also nudged when it claims verification passed while no successful verification exists in the log. At most one nudge per turn; a later successful verification clears an earlier failure. Silence otherwise — the cost is zero.

## 2. Anti-bypass gate (tools/pre-execute)

New text written by write/edit/apply_patch is scanned for verification-bypass directives: TypeScript ignore comments, ESLint disable, Python type: ignore/noqa, test.skip / describe.skip, --no-verify. Such a call is denied with a short reason: remove the bypass and fix the root cause. Only new text in code files is checked.

## 3. Opening translator (agent/pre-step)

Whenever a new untranslated user message enters the model — at step 1 of a turn or at a later step when the user interjects mid-turn — one short non-reasoning LLM call rewrites the user's words into a <=240-character Poteto-style task contract: goal (outcome, not steps) / verifiable acceptance / boundaries / one question only if critical info is missing. Only messages with `source.kind === 'user'` are rewritten; system messages such as time-context, the gate's own `dsh-poteto-gate：…` nudges, and messages already carrying `[土豆姐翻译]` are untouched. On failure the original is let through. It writes no session events and shows no preview (it runs in the background). On by default; set `config.translator=false` to disable; `/poteto off` disables it too.
v0.5.2 fixes missed translations: previously only `step === 1` was handled, so a user message that interrupted the same turn and entered at step 2+ was committed raw; eligibility now follows "new untranslated user message entering the model" rather than the step number.
When the user is answering the assistant's previous question or option (e.g. a bare "对" / "option 2"), the translator reads the last assistant text and the previous user message from session events as context, and prefixes the contract with an `已确认：…` line that restates the question and the chosen option (number + words) — instead of turning "对" into a context-free "goal: yes".

## 4. Dynamic trimming (v0.5.1, agent/inbox/inserted + agent/pre-step)

When a new user task enters the inbox, the turn is held (agent.runMaintenance): the task is translated, then a short LLM selector (maxTokens 500, JSON names only: {"tools":[],"skills":[]}) picks the minimal set from the currently available tools and skills. The unselected tools are denied via agent.ctx.tools.restrict({ deny }) in that agent scope, and at step 1 of agent/pre-step the skill catalog is trimmed to the selected skills (removed entirely when none match). Any failure, timeout or empty selection fails open (no restriction, default catalog). The trim runs once, on the first task of a session (no turn/start or assistant/message in the log yet); later messages in the same session keep the same tool and skill restriction instead of re-selecting, which avoids changing the tools prefix every turn and breaking the prompt cache.

Measured (read-only task "read README and state acceptance criteria", subagent session): tools 65 -> 2, tool schema 63,808 -> 5,091 bytes (-92%), skill catalog 8 entries -> removed, first-step inputTokens 19,560 -> 11,998 (-39%), answer correct. The first selector run also picked cua_run_code for this plain read task, pulling in an 18,300-character CUA description; SELECTOR_PROMPT now tells the selector that ordinary read/edit/test tasks should keep only core tools and must not pick cua_run_code / computer-use unless the task involves desktop or browser work. 0.5.1 adds a deterministic fallback: when neither the original text nor the translation contains a desktop keyword, cua_run_code and the computer-use skill are removed from the selection (if nothing would remain, the original selection is kept).

**Correction (2026-12-30, measured on DSH 0.4.0-rc.2):** `cua_run_code` is registered by `dsh-cua` as a PTC program entry in its own layer, outside `tools.names(agent).restrictable`. `tools.restrict({ deny })` cannot remove it. The "65 -> 2" drop removed the other, restrictable tools; the two remaining entries are the selector's `read` plus the unrestrictable `cua_run_code`. The non-desktop CUA filter only removes cua_run_code from the selection; under a PTC preset it still appears as a program entry in the final tool list with its ~18KB computer-use description. Removing it completely requires a non-PTC preset or a change on the DSH side, not this plugin.

## 5. Ledger and switch

- `/poteto` shows enabled state, nudge / deny / translate / trim counts (with failures), latest check seq in this session.
- `/poteto off` / `on`, `/poteto reset`.
- A "Potato" button (green when on, yellow when off) also sits in the composer's left area (`conversation.input.left`, beside the permission chip); its state lives in this session's `potetoGate` session projection (folded from `/poteto` `command/run` events, persisted per session; no status read on mount).
- `cordis.patch.yml` config accepts `enabled`, `evidenceGate`, `bypassGate`, `translator`, `dynamic` (all default true).
- No new tool. The evidence gate adds no per-turn input; the translator makes one short LLM call for each new untranslated user message (opening or mid-turn interjection) (maxTokens 360, no reasoning); already translated messages, system messages and gate nudges are not sent. Check state is re-derived from session events when checked; the on/off state is persisted by the session projection, everything else is an in-memory ledger only.

## Limits

- Heuristic only: known shell keywords and a short list of bypass spellings; no semantic judgement.
- Only a verification inside this turn after the last edit counts.
- Never fires for a pure question turn with no edit.
- The translator is a single LLM rewrite and can drop details; on failure the original text is passed through. It never touches the system prompt.
- Dynamic trimming relies on the selector and can keep or drop one tool by mistake; on failure it fails open, and a required tool that is not selected stays hidden, so use `/poteto off` or `dynamic=false` to turn it off.
- `cua_run_code` is a DSH-registered PTC program entry and cannot be removed by `tools.restrict()`; under a PTC preset it remains on the tool list even for non-desktop tasks.
- False positive: `/poteto off`, or set evidenceGate / bypassGate / translator / dynamic false in config.

## Sources

- https://poteto.fyi
- https://www.youtube.com/watch?v=wyM8cSv85hk (Latent Space, 2026-12-04)
- https://hifox.com/blog/software-factory-myth-product-first/ (Poteto pyramid v2, 2026-12-21)
- https://www.youtube.com/watch?v=O_zcc6Xl12g (All Code Is Slop, 2026-11-14)
