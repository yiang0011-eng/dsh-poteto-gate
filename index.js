/**
 * dsh-poteto-gate — a Poteto-style evidence gate for DeepSeek Harness.
 *
 * It does not add a long system prompt. It only reacts when a rule is crossed:
 *   1. agent/turn-stopping: a coding turn ends with a success claim but the
 *      last successful edit has no successful verification command after it.
 *      The gate sends one short, actionable steer message and asks for evidence.
 *   2. tools/pre-execute: deny new code that writes a verification bypass
 *      (@ts-ignore / eslint-disable / test.skip / # noqa / --no-verify ...).
 *
 *   3. agent/inbox/inserted: before a new session starts its first turn, translate
 *      the task, select the minimal needed tools/skills, and restrict the agent
 *      scope to that set. Any failure fails open.
 *
 * State is derived from the session log at the moment the gate is consulted.
 */

export const name = 'dsh-poteto-gate'
export const inject = ['commands', 'sessionProjections', 'llm']

const VERSION = '0.5.2'

const TRANSLATE_MARK = '[土豆姐翻译]'
const GATE_NUDGE_PREFIX = 'dsh-poteto-gate：'
const TRANSLATOR_PROMPT = [
  '你是「土豆姐（Poteto）提示词翻译器」。把用户的一句话改写成一份给 AI 工程师的最短任务契约。只输出契约正文，不要前言，不要重复这份说明。',
  '只许用下面几行（没有的内容就省略这一行；有【上一轮助手最后的话】且用户是在回答它时，额外在最前写一行「已确认：…」）：',
  '目标：一句结果导向的话——成功时能看见什么，不写步骤。',
  '完成判据：能用命令、输出或对比检查的证据。',
  '边界：不能改、不能删的东西。',
  '先问：任务必须知道却缺失的一个最关键问题。',
  '上下文对答：输入里若附了【上一轮助手最后的话】，用户这句可能是在回答它的问题或选项。必须接着上文理解，不能只按字面翻。要在最前面加一行「已确认：<复述上一轮的问题要点，并写出用户选了哪个选项：选项编号 + 原话>」。没有上下文时不要加这一行。',
  '硬规矩：只用用户原话里的事实，不得编造路径、数字或需求；保留所有专名、路径、数字；原话已清楚就几乎不改写。全篇不超过 240 个汉字。',
].join('\n')

const SELECTOR_PROMPT = [
  '你是「土豆姐（Poteto）工具裁剪器」。原则：工具和 Skill 越少，模型越不分心；只给完成当前任务必需的东西。',
  '输入会给出【任务】以及【可选工具】【可选Skill】。只按名字选择，不要发明名字。',
  '输出且只输出一个 JSON 对象，不要 Markdown 代码块、不要解释：{"tools":["名字"],"skills":["名字"]}',
  '规则：',
  '- tools 至少给一个完成任务要用的工具；拿不准就多留一个相关工具，宁可够用也不要缺。',
  '- skills 只选任务明确匹配的；没有匹配就给空数组。',
  '- 不要选与任务无关的：目标管理、子代理、workflow、定时任务、展示卡片、桌面/浏览器控制、记忆、插件管理、团队等，除非任务明确用到。',
  '- 读文件、改代码、跑测试这类普通任务，优先只留核心工具（read / write / edit / apply_patch / glob / grep / pwsh 等）。',
  '- 除非任务明确要求操作桌面应用、浏览器或截图，否则不要选 cua_run_code 或 computer-use 技能：它们会附带一大段桌面操作说明，反而增加 token。',
].join('\n')

// cua_run_code also loads a ~18KB computer-use manual; keep it only for real desktop work.
const CUA_TASK_RE = /(?:桌面|截图|截屏|屏幕|显示器|浏览器|窗口|点击|鼠标|键盘|界面|电脑|视窗|\bcua\b|\bdesktop\b|\bscreenshot\b|\bscreen\b|\bbrowser\b|\bclick\b|\bmouse\b|\bkeyboard\b|\bGUI\b|\bwindow\b|computer[\s-]?use)/i

const EDIT_TOOLS = new Set(['write', 'edit', 'apply_patch', 'multi_edit', 'MultiEdit'])
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell', 'exec_command'])

// Commands that count as an attempt to verify the thing just edited.
const VERIFY_RE = new RegExp(
  [
    '\\b(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:test|build|lint|typecheck|check)\\b',
    '\\b(?:npx|pnpm|yarn|bunx)\\s+(?:vitest|jest|tsc|eslint|playwright|pytest)\\b',
    '\\b(?:vitest|jest|pytest|tsc|eslint|ruff|mypy)\\b',
    '\\bgo\\s+test\\b',
    '\\bcargo\\s+(?:test|build)\\b',
    '\\bdotnet\\s+(?:test|build)\\b',
    'node\\s+--test\\b',
    'node\\s+--check\\b',
    '\\bInvoke-Pester\\b',
    '\\bmake\\s+(?:test|build|check)\\b',
  ].join('|'),
  'i',
)

// A short claim detector: the final assistant text says work is complete.
const CLAIM_RE = new RegExp(
  [
    '已完成', '完成了', '已修好', '修好了', '已修复', '修复完成', '修复了', '已搞定', '搞定了',
    '已解决', '解决了', '已实现', '实现了', '通过了', '测试通过', '全部通过', '验证通过',
    '\\bbuild passed\\b', '\\bbuild succeeded\\b', '\\btests? passed\\b', '\\ball tests pass(?:ed)?\\b',
    '\\ball good\\b', '\\bfixed\\b', '\\bdone\\b',
  ].join('|'),
  'i',
)

// If the text itself admits the evidence is missing, do not nudge.
const NEGATION_RE = new RegExp(
  [
    '未验证', '没有验证', '没验证', '未测试', '没有测试', '没测试', '未运行', '没有运行', '没运行',
    '没跑', '未执行', '没有执行', '没法验证', '无法验证', '未能验证', '尚未验证', '未通过',
    '没有通过', '没通过', '测试失败', '报错', '出错',
    'not verified', 'not tested', 'didn\\\'t (?:run|test|verify)', 'have not (?:run|tested|verified)',
    'no tests?', '\\bfailed\\b', '\\bfailure\\b',
  ].join('|'),
  'i',
)

// A narrower pass-claim: the text asserts that verification itself passed.
const PASS_CLAIM_RE = new RegExp(
  [
    '(?:测试|验证|检查|构建|全部|全都|都)(?:已经|已)?通过',
    '\\btests? passed\\b', '\\ball tests pass(?:ed)?\\b',
    '\\bbuild (?:passed|succeeded)\\b', '\\ball good\\b',
  ].join('|'),
  'i',
)

// Output of a verification command that actually failed, even when the tool
// did not flag the result as an error.
const FAIL_OUTPUT_RE = /(?:\b[1-9]\d*\s+(?:failed|failing|failures?)\b)|(?:#\s*fail\s+[1-9])|(?:\bnot ok\s+\d+)|(?:\b[1-9]\d*\s+errors?\b)|(?:AssertionError)|(?:\[exit code:\s*[1-9]\d*\])/i
const FAIL_TOKEN_RE = /\bFAIL\b/

function failExcerpt(output) {
  const lines = String(output || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const hit = lines.find(l => FAIL_OUTPUT_RE.test(l)) || lines[lines.length - 1] || ''
  return hit.length > 160 ? hit.slice(0, 160) + '…' : hit
}

const BYPASS_RULES = [
  { id: 'ts-ignore', label: 'TypeScript ignore directive', re: /@ts-(?:ignore|expect-error|nocheck)\b/g },
  { id: 'eslint-disable', label: 'ESLint disable directive', re: /eslint-disable(?:-next-line|-line)?\b/g },
  { id: 'python-suppress', label: 'Python type/noqa suppress comment', re: /#\s*(?:type:\s*ignore|noqa)\b/g },
  { id: 'test-skip', label: 'Skipped test', re: /\b(?:it|test|describe)\.(?:skip|todo)\s*\(/g },
  { id: 'no-verify', label: '--no-verify bypass', re: /--no-verify\b/g },
]

const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|cs|rb|php|swift|scala|vue|svelte|css|scss|less|sql|sh|ps1|psm1|ya?ml|json)$/i

function asArgs(value) {
  if (value && typeof value === 'object') return value
  if (typeof value === 'string') {
    try { return JSON.parse(value) } catch { return {} }
  }
  return {}
}

function isCodePath(p) {
  return typeof p === 'string' && CODE_EXT_RE.test(p)
}

function patchTargetsCode(args) {
  const p = args.file_path ?? args.path ?? args.filePath
  if (typeof p === 'string' && p.length > 0) return isCodePath(p)
  const input = args.input
  if (typeof input === 'string') {
    const paths = input.split(/\r?\n/).filter(l => /^\*\*\* (?:Add|Update|Delete) File: /.test(l)).map(l => l.replace(/^\*\*\* (?:Add|Update|Delete) File: /, '').trim())
    if (paths.length > 0) return paths.some(isCodePath)
  }
  return true
}

function addedText(toolName, args) {
  if (toolName === 'write') return typeof args.content === 'string' ? args.content : ''
  if (toolName === 'edit' || toolName === 'multi_edit' || toolName === 'MultiEdit') {
    if (typeof args.new_string === 'string') return args.new_string
    if (Array.isArray(args.edits)) return args.edits.map(e => typeof e?.new_string === 'string' ? e.new_string : '').join('\n')
    return ''
  }
  if (toolName === 'apply_patch' && typeof args.input === 'string') {
    return args.input.split(/\r?\n/).filter(l => l.startsWith('+') && !l.startsWith('+++')).map(l => l.slice(1)).join('\n')
  }
  return ''
}

function firstBypassHit(text) {
  for (const rule of BYPASS_RULES) {
    rule.re.lastIndex = 0
    const m = rule.re.exec(text)
    if (m) return { id: rule.id, label: rule.label, match: m[0] }
  }
  return null
}

function messageText(message) {
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    // Only visible text blocks count — never reasoning blocks.
    const textBlocks = content.filter(b => b && (b.type === 'text' || b.type === 'output_text') && typeof b.text === 'string')
    if (textBlocks.length > 0) return textBlocks.map(b => b.text).join('\n')
    return ''
  }
  return typeof message.text === 'string' ? message.text : ''
}

// A task message starts work: the user's own prompt, or a delegated task that
// another agent relays into a subagent session. Gate nudges and system notices
// are neither.
function isTaskMessage(message) {
  const source = message?.source
  if (!source) return false
  if (source.kind === 'user') return true
  return source.kind === 'agent-message' && (source.form === 'relay' || source.form === undefined)
}

function isTranslatableUserMessage(message) {
  if (message?.source?.kind !== 'user') return false
  const text = messageText(message).trim()
  if (!text || text.includes(TRANSLATE_MARK) || text.startsWith(GATE_NUDGE_PREFIX)) return false
  return true
}

function sessionEventsOf(session) {
  try {
    if (typeof session?.snapshotEvents === 'function') {
      const snap = session.snapshotEvents()
      return Array.isArray(snap) ? snap : (snap?.events ?? [])
    }
  } catch {
    // fall through: translator still works without context
  }
  return []
}

// A short user reply such as 「对」「选 2」 only makes sense with the
// assistant's preceding question / options. Rebuild that context from the
// session log so the translator can see what the reply is answering.
function previousContextOf(events, message) {
  let assistantText = ''
  let userText = ''
  const currentText = messageText(message).trim()
  const currentId = message?.id
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i] || {}
    if (!assistantText && ev.type === 'assistant/message') {
      const text = messageText(ev.data?.message).trim()
      if (text) assistantText = text
    } else if (!userText && ev.type === 'user/message') {
      if (currentId && ev.data?.id === currentId) continue
      const text = messageText(ev.data).trim()
      if (text && text !== currentText) userText = text
    }
    if (assistantText && userText) break
  }
  return { assistantText, userText }
}

function withTranslatorContext(text, context) {
  if (!context || (!context.assistantText && !context.userText)) return text
  const s = String(text || '').trim()
  const looksLikeReply = s.length <= 40 && !/[?？]/.test(s) && (/^(?:对|是|好|好的|行|可以|嗯|同意|确认|没错|选|要|不要|不用|第|选项|\d+|[A-Za-z])/i.test(s) || s.length <= 8)
  if (!looksLikeReply) return text
  const blocks = []
  if (context.userText) blocks.push('【上一轮用户消息】\n' + context.userText.slice(0, 800))
  if (context.assistantText) blocks.push('【上一轮助手最后的话】\n' + context.assistantText.slice(0, 2000))
  blocks.push('【用户这次的回复】\n' + text)
  return blocks.join('\n\n')
}

function commandOf(args) {
  const c = args.command ?? args.cmd ?? args.script
  return typeof c === 'string' ? c : ''
}

/**
 * Fold one turn's event slice into the two sequence numbers the gate needs.
 * Only successful tool results count.
 */
function analyzeTurn(events, turn) {
  let start = 0
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'turn/start' && Number(events[i].data?.turn) === Number(turn)) { start = i; break }
  }

  let lastEditSeq = -1
  let lastVerifySeq = -1
  let failedVerify = null
  let latestText = ''
  const calls = new Map()

  for (let i = start; i < events.length; i++) {
    const ev = events[i]
    if (ev.type === 'tool/call') {
      const args = asArgs(ev.data?.arguments)
      calls.set(ev.data?.callId, { name: ev.data?.name || '', args })
    } else if (ev.type === 'tool/result') {
      const msg = ev.data?.message || {}
      const flagged = msg.isError === true || ev.data?.error != null
      const callId = msg.toolCallId ?? ev.data?.callId
      const call = calls.get(callId)
      if (!call) continue
      if (EDIT_TOOLS.has(call.name)) {
        if (!flagged) lastEditSeq = Number(ev.seq)
        continue
      }
      if (SHELL_TOOLS.has(call.name) && VERIFY_RE.test(commandOf(call.args))) {
        const seq = Number(ev.seq)
        const output = messageText(msg)
        const ok = !flagged && !FAIL_OUTPUT_RE.test(output) && !FAIL_TOKEN_RE.test(output)
        if (ok) {
          lastVerifySeq = seq
          failedVerify = null
        } else {
          failedVerify = {
            seq,
            command: commandOf(call.args).slice(0, 160),
            excerpt: failExcerpt(output) || (flagged ? '工具报告失败' : '输出里有失败信号'),
          }
        }
      }
    } else if (ev.type === 'assistant/message') {
      const text = messageText(ev.data?.message)
      if (text.trim().length > 0) latestText = text
    }
  }

  const unverified = latestText.length > 0 && !NEGATION_RE.test(latestText)
  const claim = unverified && CLAIM_RE.test(latestText)
  const passClaim = unverified && PASS_CLAIM_RE.test(latestText)
  return { lastEditSeq, lastVerifySeq, failedVerify, claim, passClaim, textTail: latestText.slice(-160) }
}

let llmModulePromise = null

async function makeUserMessage(text) {
  try {
    if (!llmModulePromise) {
      const candidate = pathJoin(process.execPath, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js')
      llmModulePromise = import(pathToFileURL(candidate).href).catch(() => {
        llmModulePromise = null
        return null
      })
    }
    const mod = await llmModulePromise
    if (mod && typeof mod.createUserMessage === 'function') {
      return mod.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    }
  } catch {
    // fall through to the plain UserMessage-shaped object
  }
  return {
    id: 'poteto-gate-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

function pathJoin(base, ...parts) {
  return path.resolve(path.dirname(base), ...parts)
}

function loadZod() {
  try {
    const req = createRequire(path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'package.json'))
    return req('zod')
  } catch {
    return null
  }
}

// Minimal zod-shaped validator for unit tests where the app.asar is not on the Node path.
function makeBasicZod() {
  const boolean = { parse: (value) => { if (typeof value !== 'boolean') throw new TypeError('expected boolean'); return value } }
  return {
    boolean: () => boolean,
    object: (shape) => ({
      parse: (value) => {
        if (value === null || typeof value !== 'object') throw new TypeError('expected object')
        const out = {}
        for (const [key, part] of Object.entries(shape)) out[key] = part.parse(value[key])
        return out
      },
    }),
  }
}

export function createGateProjection(z, defaultEnabled) {
  const schema = z.object({ enabled: z.boolean() })
  return {
    key: 'potetoGate',
    stateSchema: schema,
    init: () => ({ enabled: defaultEnabled !== false }),
    apply: (previous, event) => {
      if (!event || event.type !== 'command/run') return previous
      const data = event.data || {}
      if (data.name !== 'poteto') return previous
      const arg = String(data.args ?? '').trim().toLowerCase()
      if (arg === 'on' && previous.enabled !== true) return { enabled: true }
      if (arg === 'off' && previous.enabled !== false) return { enabled: false }
      return previous
    },
    wire: { viewSchema: schema, view: (current) => current },
    stateVersion: 1,
  }
}

function withTranslatedText(message, translated) {
  const content = Array.isArray(message.content) ? message.content : []
  const rest = content.filter(block => !(block && (block.type === 'text' || block.type === 'output_text')))
  return { ...message, content: [{ type: 'text', text: TRANSLATE_MARK + '\n' + translated }, ...rest] }
}

async function collectTextFromStream(stream) {
  let text = ''
  let blockText = ''
  for await (const chunk of stream) {
    if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    if (chunk && chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && typeof chunk.block.text === 'string') blockText += chunk.block.text
  }
  return (text || blockText).trim()
}

function parseSelectorJson(text) {
  if (typeof text !== 'string') return null
  let s = text.trim()
  if (s.startsWith('```')) s = s.replace(/^```[A-Za-z]*\s*/, '').replace(/```\s*$/, '').trim()
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start >= 0 && end > start) s = s.slice(start, end + 1)
  try {
    const obj = JSON.parse(s)
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    const pick = (list) => Array.isArray(list) ? [...new Set(list.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))] : []
    const tools = pick(obj.tools)
    const skills = pick(obj.skills)
    if (tools.length === 0) return null
    return { tools, skills }
  } catch {
    return null
  }
}

function oneLine(value, max = 100) {
  const s = String(value || '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

function buildSelectorInput(task, tools, skills) {
  const lines = ['【任务】', String(task || '').trim().slice(0, 1200), '', '【可选工具】']
  for (const tool of tools) lines.push('- ' + tool.name + (tool.description ? '：' + oneLine(tool.description) : ''))
  lines.push('', '【可选Skill】')
  if (skills.length === 0) lines.push('（无）')
  for (const skill of skills) lines.push('- ' + skill.name + (skill.description ? '：' + oneLine(skill.description) : ''))
  return lines.join('\n')
}

function trimSkillCatalogMessage(message, selectedNames) {
  if (!message || message.source?.kind !== 'skill-catalog') return message
  const selected = new Set(selectedNames)
  const source = message.source
  let entries = source.entries
  let changed = false
  if (Array.isArray(entries)) {
    const keptEntries = entries.filter(entry => entry && typeof entry.name === 'string' && selected.has(entry.name))
    if (keptEntries.length === 0) return null
    if (keptEntries.length !== entries.length) {
      entries = keptEntries
      changed = true
    }
  }
  const content = Array.isArray(message.content) ? message.content.map(block => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return block
    const lines = block.text.split('\n')
    const kept = lines.filter(line => {
      const m = /^- `([^`]+)`/.exec(line)
      return !m || selected.has(m[1])
    })
    if (kept.length === lines.length) return block
    changed = true
    return { ...block, text: kept.join('\n') }
  }) : []
  if (!changed) return message
  return { ...message, content, source: { ...source, entries } }
}

function applySkillTrim(messages, selectedSkills, step) {
  const selected = new Set(selectedSkills)
  let changed = false
  const out = []
  for (const message of messages) {
    if (!message || message.source?.kind !== 'skill-catalog') {
      out.push(message)
      continue
    }
    // Later steps keep the catalog already published on step 1; dropping the
    // repeated update keeps the trimmed catalog authoritative for the model.
    const trimmed = step === 1 && selected.size > 0 ? trimSkillCatalogMessage(message, selected) : null
    if (trimmed === null) {
      changed = true
      continue
    }
    if (trimmed !== message) changed = true
    out.push(trimmed)
  }
  return changed ? out : messages
}

function selectionOf(agent) {
  try {
    if (typeof agent?.model?.current === 'function') return agent.model.current()
  } catch {
    // no active model selection: selector fails open
  }
  return undefined
}

function restrictableTools(agent) {
  const svc = agent?.ctx?.tools
  if (!svc || typeof svc.getAll !== 'function') return []
  const all = svc.getAll(agent)
  if (!Array.isArray(all)) return []
  let restrictable = null
  try {
    const names = typeof svc.names === 'function' ? svc.names(agent) : null
    if (names && names.restrictable instanceof Set) restrictable = names.restrictable
  } catch {
    // fall back to all visible tool names
  }
  return all.filter(tool => tool && tool.name && tool.name !== 'run_code' && (!restrictable || restrictable.has(tool.name)))
}
export async function apply(ctx, config = {}) {
  const state = {
    evidenceGate: config?.evidenceGate !== false,
    bypassGate: config?.bypassGate !== false,
    translator: config?.translator !== false,
    dynamic: config?.dynamic !== false,
    nudges: 0,
    denials: 0,
    translations: 0,
    translationFailures: 0,
    trims: 0,
    trimFailures: 0,
    reports: new Map(),
    nudged: new Set(),
    restrictions: new Map(),
    selections: new Map(),
    translated: new Map(),
  }
  let fallbackEnabled = config?.enabled !== false
  let gateProjection = null

  function enabledFor(session) {
    if (gateProjection && session) {
      try {
        const current = gateProjection.stateOf(session)
        if (current && typeof current.enabled === 'boolean') return current.enabled
      } catch {
        // fall back to the in-process switch
      }
    }
    return fallbackEnabled
  }

  if (ctx.sessionProjections && typeof ctx.sessionProjections.register === 'function') {
    gateProjection = await ctx.sessionProjections.register(createGateProjection(loadZod() || makeBasicZod(), fallbackEnabled))
  }

  async function onTurnStopping(payload) {
    if (!state.evidenceGate) return
    const agent = payload?.agent
    const session = agent?.session
    if (!agent || !session || typeof agent.steer !== 'function') return
    if (!enabledFor(session)) return

    let events = []
    if (typeof session.snapshotEvents === 'function') {
      const snap = session.snapshotEvents()
      events = Array.isArray(snap) ? snap : (snap?.events ?? [])
    } else if (typeof session.readEvents === 'function') {
      events = await session.readEvents()
    }

    const analysis = analyzeTurn(events, payload.turn)
    const sessionKey = String(session.id ?? agent.id ?? 'unknown')
    state.reports.set(sessionKey, { turn: payload.turn, ...analysis })

    const hasEdit = analysis.lastEditSeq >= 0
    if (!hasEdit && !analysis.passClaim) return
    if (!analysis.claim) return
    const latestFailure = analysis.failedVerify && analysis.failedVerify.seq > analysis.lastVerifySeq ? analysis.failedVerify : null
    const missingEvidence = analysis.lastVerifySeq <= analysis.lastEditSeq
    if (!latestFailure && !missingEvidence) return

    const key = sessionKey + ':' + payload.turn
    if (state.nudged.has(key)) return
    state.nudged.add(key)
    state.nudges++

    let short
    if (latestFailure) {
      const detail = latestFailure.excerpt ? '：' + latestFailure.excerpt : ''
      const passNote = analysis.lastVerifySeq >= 0 ? '最后成功的验证在 seq ' + analysis.lastVerifySeq : '这一轮没有成功的验证'
      short = GATE_NUDGE_PREFIX + 'seq ' + latestFailure.seq + ' 的验证命令 `' + latestFailure.command + '` 实际失败了' + detail + '。你的结论写的是已完成/通过，但日志对不上（' + passNote + '）。请按日志改口，修好后重跑并贴出结果；修不了就直说失败原因。'
    } else if (analysis.passClaim && analysis.lastVerifySeq < 0) {
      short = GATE_NUDGE_PREFIX + '你说测试/验证通过，但这一轮日志里没有任何成功的验证命令。请立刻运行能验证它的命令（测试/构建/lint）并贴出结果；如果确实无法验证，请直说「未验证」并说明原因。'
    } else {
      short = GATE_NUDGE_PREFIX + '这一轮最后一次成功改动（seq ' + analysis.lastEditSeq + '）之后，没有见到成功的验证命令。请不要把「已完成」当结论：立刻运行能验证它的命令（测试/构建/lint）并贴出结果；如果确实无法验证，请直说「未验证」并说明原因。'
    }
    try {
      const message = await makeUserMessage(short)
      await agent.steer(message)
    } catch (error) {
      state.nudged.delete(key)
      state.nudges--
      throw error
    }
  }

  function onPreExecute(exec, next) {
    if (!state.bypassGate) return next()
    if (!enabledFor(exec?.agent?.session)) return next()
    const execName = exec?.name
    if (!EDIT_TOOLS.has(execName)) return next()
    const args = asArgs(exec?.arguments)
    if (!patchTargetsCode(args)) return next()
    const text = addedText(execName, args)
    if (!text) return next()
    const hit = firstBypassHit(text)
    if (!hit) return next()
    state.denials++
    return {
      kind: 'deny',
      reason: 'dsh-poteto-gate 拦截：新写入的代码里有「' + hit.label + '」(' + hit.match + ')。这不是修根因。请移除这个绕过写法，修好真正的问题（或改成不需要它的写法）。',
    }
  }

  async function requestTranslation(selection, text, context, signal) {
    try {
      if (!ctx.llm || typeof ctx.llm.stream !== 'function') return ''
      if (!selection || !selection.provider || !selection.model) return ''
      const options = {
        provider: selection.provider,
        model: selection.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: withTranslatorContext(text, context) }] }],
        system: TRANSLATOR_PROMPT,
        maxTokens: 360,
        temperature: 0.2,
      }
      if (signal) options.signal = signal
      const out = await collectTextFromStream(ctx.llm.stream(options))
      return out.length > 1400 ? out.slice(0, 1400) : out
    } catch {
      return ''
    }
  }

  async function listSkills(agent, signal) {
    try {
      const svc = typeof ctx.get === 'function' ? ctx.get('skills', false) : undefined
      if (!svc || typeof svc.snapshot !== 'function') return []
      const lookup = { scope: agent }
      if (signal) lookup.signal = signal
      try {
        const wd = typeof ctx.get === 'function' ? ctx.get('workingDirectory', false) : undefined
        if (wd) {
          const host = typeof wd.host === 'function' ? wd.host(agent.session) : undefined
          if (host && host.cwd) lookup.cwd = host.cwd
          else if (typeof wd.ensure === 'function') lookup.cwd = await wd.ensure(agent, signal)
        }
      } catch {
        // project skills unavailable; global skills still resolve
      }
      const snap = await svc.snapshot(lookup)
      const list = Array.isArray(snap) ? snap : (snap?.skills ?? [])
      return list.filter(s => s && typeof s.name === 'string' && s.invocation?.modelInvocable === true)
    } catch {
      return []
    }
  }

  async function selectForTask(agent, task, signal, rawText = '') {
    try {
      if (!ctx.llm || typeof ctx.llm.stream !== 'function') return null
      const modelSelection = selectionOf(agent)
      if (!modelSelection || !modelSelection.provider || !modelSelection.model) return null
      const tools = restrictableTools(agent)
      if (tools.length === 0) return null
      const skills = await listSkills(agent, signal)
      const options = {
        provider: modelSelection.provider,
        model: modelSelection.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: buildSelectorInput(task, tools, skills) }] }],
        system: SELECTOR_PROMPT,
        maxTokens: 500,
        temperature: 0,
      }
      if (signal) options.signal = signal
      const parsed = parseSelectorJson(await collectTextFromStream(ctx.llm.stream(options)))
      if (!parsed) return null
      const knownTools = new Set(tools.map(t => t.name))
      const knownSkills = new Set(skills.map(s => s.name))
      let chosenTools = parsed.tools.filter(n => knownTools.has(n))
      if (chosenTools.length === 0) return null
      let chosenSkills = parsed.skills.filter(n => knownSkills.has(n))
      // The selector sometimes keeps cua_run_code "to be safe". Its schema plus the
      // computer-use manual add ~23KB, so drop them unless the task really is desktop work.
      if (!CUA_TASK_RE.test(task) && !CUA_TASK_RE.test(rawText)) {
        const withoutCua = chosenTools.filter(n => n !== 'cua_run_code')
        if (withoutCua.length > 0) chosenTools = withoutCua
        chosenSkills = chosenSkills.filter(n => n !== 'computer-use')
      }
      return { tools: chosenTools, skills: chosenSkills }
    } catch {
      return null
    }
  }

  function applyRestriction(agent, selection) {
    const svc = agent?.ctx?.tools
    if (!svc || typeof svc.restrict !== 'function') return null
    const restrictable = new Set(restrictableTools(agent).map(t => t.name))
    const allow = new Set(selection.tools.filter(n => restrictable.has(n)))
    if (selection.skills.length > 0 && restrictable.has('skill')) allow.add('skill')
    if (selection.skills.length === 0) allow.delete('skill')
    if (allow.size === 0) return null
    const deny = [...restrictable].filter(n => !allow.has(n))
    let dispose = null
    if (deny.length > 0) dispose = svc.restrict({ deny })
    return { dispose }
  }

  function hasPriorTurns(session) {
    try {
      const events = sessionEventsOf(session)
      return events.some(e => e && (e.type === 'turn/start' || e.type === 'assistant/message'))
    } catch {
      return true
    }
  }

  async function runDynamicTrim(agent, message, text, signal) {
    const session = agent.session
    const sessionKey = String(session.id ?? agent.id ?? 'unknown')
    const previous = state.restrictions.get(sessionKey)
    if (previous) {
      try { previous?.dispose?.() } catch { /* ignore stale restriction */ }
      state.restrictions.delete(sessionKey)
    }
    state.selections.delete(sessionKey)
    let translated = ''
    if (state.translator && message.source?.kind === 'user') {
      const events = sessionEventsOf(session)
      translated = await requestTranslation(selectionOf(agent), text, previousContextOf(events, message), signal)
      if (translated) {
        state.translations++
        if (message.id) state.translated.set(message.id, translated)
      } else {
        state.translationFailures++
      }
    }
    const task = translated || text
    const selection = await selectForTask(agent, task, signal, text)
    if (!selection) {
      state.trimFailures++
      return
    }
    let applied = null
    try {
      applied = applyRestriction(agent, selection)
    } catch {
      applied = null
    }
    if (!applied) {
      state.trimFailures++
      return
    }
    state.selections.set(sessionKey, selection)
    state.restrictions.set(sessionKey, { dispose: applied.dispose })
    state.trims++
  }

  function onInboxInserted(payload) {
    if (!state.dynamic) return
    try {
      const agent = payload?.agent
      const message = payload?.message
      if (!agent || !message || !agent.session) return
      if (!enabledFor(agent.session)) return
      if (!isTaskMessage(message)) return
      const text = messageText(message).trim()
      if (!text || text.includes(TRANSLATE_MARK)) return
      let queued = false
      try {
        queued = Array.isArray(agent.inbox?.nextTurn) && agent.inbox.nextTurn.some(item => item && item.id === message.id)
      } catch {
        queued = false
      }
      if (!queued) return
      if (typeof agent.runMaintenance !== 'function') return
      if (hasPriorTurns(agent.session)) return
      try {
        const job = agent.runMaintenance(async (signal) => {
          try {
            await runDynamicTrim(agent, message, text, signal)
          } catch {
            state.trimFailures++
          }
        })
        if (job && typeof job.catch === 'function') job.catch(() => {})
      } catch {
        // another plugin is holding this turn; fail open
        return
      }
    } catch {
      // never break message delivery
    }
  }

  async function onPreStep(payload, next) {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    if (!payload?.agent?.session || !enabledFor(payload.agent.session)) return decision
    let out = decision
    if (state.dynamic) {
      const key = String(payload.agent.session.id ?? payload.agent.id ?? 'unknown')
      const selection = state.selections.get(key)
      if (selection && Array.isArray(decision.messages)) {
        const messages = applySkillTrim(decision.messages, selection.skills, payload?.step)
        if (messages !== decision.messages) out = { ...decision, messages }
      }
    }
    if (!state.translator) return out
    const claimed = Array.isArray(payload.messages) ? payload.messages : []
    const candidates = claimed.filter(isTranslatableUserMessage)
    if (candidates.length === 0) return out
    const events = sessionEventsOf(payload.agent.session)
    const replacements = new Map()
    for (const message of candidates) {
      const cached = message.id ? state.translated.get(message.id) : undefined
      let translated = ''
      if (cached) {
        translated = cached
      } else {
        translated = await requestTranslation(payload?.modelSelection, messageText(message).trim(), previousContextOf(events, message), payload?.signal)
        if (!translated) { state.translationFailures++; continue }
        state.translations++
        // Keep the translation keyed by message id so a retried or replayed
        // step reuses it instead of calling the translator again.
        if (message.id) state.translated.set(message.id, translated)
      }
      replacements.set(message, withTranslatedText(message, translated))
    }
    if (replacements.size === 0) return out
    let changed = 0
    const messages = out.messages.map((message) => {
      const replaced = replacements.get(message)
      if (replaced) { changed++; return replaced }
      return message
    })
    if (changed === 0) return out
    return { ...out, messages }
  }

  ctx.effect(() => ctx.on('agent/turn-stopping', onTurnStopping), 'dsh-poteto-gate turn-stopping')
  ctx.effect(() => ctx.on('tools/pre-execute', onPreExecute), 'dsh-poteto-gate pre-execute')
  ctx.effect(() => ctx.on('agent/pre-step', onPreStep, { prepend: true }), 'dsh-poteto-gate pre-step translator')
  ctx.effect(() => ctx.on('agent/inbox/inserted', onInboxInserted), 'dsh-poteto-gate inbox trim')
  ctx.effect(() => () => {
    for (const entry of state.restrictions.values()) {
      try { entry?.dispose?.() } catch { /* ignore */ }
    }
    state.restrictions.clear()
  }, 'dsh-poteto-gate restriction cleanup')

  ctx.effect(() => ctx.commands.register({
    name: 'poteto',
    description: '查看 dsh-poteto-gate 状态（/poteto on | off）',
    handler(invocation) {
      const arg = String(invocation.rawInput ?? '').trim().toLowerCase()
      const session = invocation.agent?.session
      if (arg === 'off' || arg === 'on') {
        if (!session) fallbackEnabled = arg === 'on'
        return { kind: 'success', text: 'dsh-poteto-gate：已' + (arg === 'on' ? '开启' : '关闭') + '。' }
      }
      if (arg === 'reset') { state.nudges = 0; state.denials = 0; state.translations = 0; state.translationFailures = 0; state.trims = 0; state.trimFailures = 0; return { kind: 'success', text: 'dsh-poteto-gate：计数已清零。' } }
      const sk = String(invocation.agent?.session?.id ?? invocation.agent?.id ?? '')
      const r = state.reports.get(sk)
      const tail = r ? ('最近检查：turn ' + r.turn + '，lastEditSeq ' + r.lastEditSeq + '，lastVerifySeq ' + r.lastVerifySeq + '，claim ' + r.claim) : '本会话还没有检查记录'
      return { kind: 'success', text: 'dsh-poteto-gate v' + VERSION + '：' + (enabledFor(session) ? '开启' : '关闭') + '；本进程打回 ' + state.nudges + ' 次，拦截 ' + state.denials + ' 次，翻译 ' + state.translations + ' 次，裁剪 ' + state.trims + ' 次（失败 ' + state.trimFailures + '）。' + tail }
    },
  }), 'dsh-poteto-gate command')
}
