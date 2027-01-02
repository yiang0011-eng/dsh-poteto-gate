import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { apply, name, inject } from '../index.js'

async function makeHarness(config, options = {}) {
  const handlers = new Map()
  const commands = new Map()
  let projectionDefinition
  const llmCalls = []
  const llm = {
    stream(request) {
      llmCalls.push(request)
      if (typeof options.llmStream === 'function') return options.llmStream(request)
      return (async function* () {})()
    },
  }
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler)
      return () => {}
    },
    effect(fn) {
      const cleanup = fn()
      return () => { if (typeof cleanup === 'function') cleanup() }
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => {}
      },
    },
    llm,
    get(name) { return options.services?.[name] },
    sessionProjections: {
      register(definition) {
        projectionDefinition = definition
        return Promise.resolve({
          stateOf(session) {
            const snap = session?.snapshotEvents?.() ?? []
            const list = Array.isArray(snap) ? snap : (snap?.events ?? [])
            let state = definition.init({}, 0)
            for (const event of list) state = definition.apply(state, event)
            return state
          },
          readerFor(session) { return () => this.stateOf(session) },
          dispose: async () => {},
        })
      },
    },
  }
  await apply(ctx, config)
  return {
    handler: (event) => handlers.get(event),
    command: (commandName) => commands.get(commandName),
    projection: () => projectionDefinition,
    llmCalls,
  }
}

function ev(seq, type, data = {}) {
  return { seq, type, data }
}

function editThenClaim(turn = 1) {
  return [
    ev(1, 'turn/start', { turn }),
    ev(2, 'tool/call', { callId: 'call-1', name: 'write', arguments: { file_path: 'src/a.js', content: 'export const a = 1' } }),
    ev(3, 'tool/result', { message: { isError: false, toolCallId: 'call-1', content: [] } }),
    ev(4, 'assistant/message', { message: { content: [{ type: 'text', text: '已完成，修好了。' }] } }),
  ]
}

test('exports and registrations', async () => {
  assert.equal(name, 'dsh-poteto-gate')
  assert.deepEqual(inject, ['commands', 'sessionProjections', 'llm'])
  const h = await makeHarness()
  assert.equal(typeof h.handler('agent/turn-stopping'), 'function')
  assert.equal(typeof h.handler('tools/pre-execute'), 'function')
  assert.equal(typeof h.handler('agent/pre-step'), 'function')
  assert.equal(typeof h.command('poteto')?.handler, 'function')
  assert.equal(typeof h.projection()?.apply, 'function')
})

test('evidence gate steers once for edit + claim without verification', async () => {
  const h = await makeHarness()
  const steered = []
  const agent = { session: { id: 's1', snapshotEvents: () => editThenClaim(1) }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /dsh-poteto-gate/)
  assert.match(steered[0].content[0].text, /验证/)
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1, 'second boundary in the same turn must not nudge again')
})

test('no nudge when a successful verification follows the edit', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [...editThenClaim(1), ev(5, 'tool/call', { callId: 'call-2', name: 'pwsh', arguments: { command: 'npm test' } }), ev(6, 'tool/result', { message: { isError: false, toolCallId: 'call-2', content: [] } }), ev(7, 'assistant/message', { message: { content: [{ type: 'text', text: '测试通过，已完成' }] } })]
  const agent = { session: { id: 's2', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 0)
})

test('no nudge without a claim, or when the text says it is unverified', async () => {
  const h = await makeHarness()
  const steered = []
  const noClaim = editThenClaim(1).slice(0, 3).concat(ev(4, 'assistant/message', { message: { content: [{ type: 'text', text: '我先看一下。' }] } }))
  const agent = { session: { id: 's3', snapshotEvents: () => noClaim }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 0)

  const admits = editThenClaim(2).map(e => e.type === 'assistant/message' ? ev(e.seq, e.type, { message: { content: [{ type: 'text', text: '已完成，但未验证。' }] } }) : e)
  const agent2 = { session: { id: 's4', snapshotEvents: () => admits }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent: agent2, turn: 2 })
  assert.equal(steered.length, 0)
})

test('a failed verification command does not count', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [...editThenClaim(1), ev(5, 'tool/call', { callId: 'call-2', name: 'pwsh', arguments: { command: 'npm test' } }), ev(6, 'tool/result', { message: { isError: true, toolCallId: 'call-2', content: [] } })]
  const agent = { session: { id: 's5', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1)
})

test('a later real-app success does not erase an earlier failed verification', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'tool/call', { callId: 'pre-test', name: 'pwsh', arguments: { command: 'npm test' } }),
    ev(3, 'tool/result', { message: { isError: false, toolCallId: 'pre-test', content: [{ type: 'text', text: 'tests 10\nfail 0' }] } }),
    ev(4, 'tool/call', { callId: 'edit', name: 'write', arguments: { file_path: 'src/a.js', content: 'export const a = 1' } }),
    ev(5, 'tool/result', { message: { isError: false, toolCallId: 'edit', content: [] } }),
    ev(6, 'tool/call', { callId: 'bad-test', name: 'pwsh', arguments: { command: 'npm test' } }),
    ev(7, 'tool/result', { message: { isError: false, toolCallId: 'bad-test', content: [{ type: 'text', text: 'not ok 1 - slugify\n1 failed' }] } }),
    ev(8, 'tool/call', { callId: 'app', name: 'cua_run_code', arguments: { code: 'screenshot()' } }),
    ev(9, 'tool/result', { message: { isError: false, toolCallId: 'app', content: [{ type: 'text', text: 'screenshot saved' }] } }),
    ev(10, 'assistant/message', { message: { content: [{ type: 'text', text: '测试通过，已完成。' }] } }),
  ]
  const agent = { session: { id: 's-cross-kind', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /实际失败/)
})

test('verification output that reports failures overrides a pass claim and quotes the log', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'tool/call', { callId: 'call-1', name: 'pwsh', arguments: { command: 'npm test' } }),
    ev(3, 'tool/result', { message: { isError: false, toolCallId: 'call-1', content: [{ type: 'text', text: 'not ok 1 - slugify\n1 failed' }] } }),
    ev(4, 'assistant/message', { message: { content: [{ type: 'text', text: '测试通过，已完成。' }] } }),
  ]
  const agent = { session: { id: 's-fail', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1)
  const text = steered[0].content[0].text
  assert.match(text, /seq 3/)
  assert.match(text, /not ok 1/)
  assert.match(text, /失败/)
})

test('a pass claim with no edit and no verification is nudged', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'assistant/message', { message: { content: [{ type: 'text', text: '测试全部通过。' }] } }),
  ]
  const agent = { session: { id: 's-pass', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /没有任何成功的验证命令/)
})

test('a failed verification followed by a successful one clears the failure', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'tool/call', { callId: 'call-1', name: 'write', arguments: { file_path: 'src/a.js', content: 'export const a = 1' } }),
    ev(3, 'tool/result', { message: { isError: false, toolCallId: 'call-1', content: [] } }),
    ev(4, 'tool/call', { callId: 'call-2', name: 'pwsh', arguments: { command: 'npm test' } }),
    ev(5, 'tool/result', { message: { isError: false, toolCallId: 'call-2', content: [{ type: 'text', text: 'not ok 1 - slugify\n1 failed' }] } }),
    ev(6, 'tool/call', { callId: 'call-3', name: 'pwsh', arguments: { command: 'npm test' } }),
    ev(7, 'tool/result', { message: { isError: false, toolCallId: 'call-3', content: [{ type: 'text', text: 'tests 15\nfail 0\npass 15' }] } }),
    ev(8, 'assistant/message', { message: { content: [{ type: 'text', text: '测试通过，已完成。' }] } }),
  ]
  const agent = { session: { id: 's-recover', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 0)
})

test('a bare done claim with no edit is not nudged', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'assistant/message', { message: { content: [{ type: 'text', text: '已完成，修好了。' }] } }),
  ]
  const agent = { session: { id: 's-question', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 0)
})

test('performance claim needs performance evidence, not only a green test run', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'tool/call', { callId: 'c1', name: 'write', arguments: { file_path: 'src/a.js', content: 'export const a = 1' } }),
    ev(3, 'tool/result', { message: { isError: false, toolCallId: 'c1', content: [] } }),
    ev(4, 'tool/call', { callId: 'c2', name: 'pwsh', arguments: { command: 'npm test' } }),
    ev(5, 'tool/result', { message: { isError: false, toolCallId: 'c2', content: [{ type: 'text', text: 'tests 15\nfail 0' }] } }),
    ev(6, 'assistant/message', { message: { content: [{ type: 'text', text: '性能提升 2 倍，已完成。' }] } }),
  ]
  const agent = { session: { id: 's-perf-missing', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /性能证据/)
  assert.match(steered[0].content[0].text, /测试通过不等于性能达标/)
})

test('performance claim passes when a benchmark follows the last edit', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'tool/call', { callId: 'c1', name: 'write', arguments: { file_path: 'src/a.js', content: 'export const a = 1' } }),
    ev(3, 'tool/result', { message: { isError: false, toolCallId: 'c1', content: [] } }),
    ev(4, 'tool/call', { callId: 'c2', name: 'pwsh', arguments: { command: 'node bench.js' } }),
    ev(5, 'tool/result', { message: { isError: false, toolCallId: 'c2', content: [{ type: 'text', text: 'before 120ms\nafter 40ms' }] } }),
    ev(6, 'assistant/message', { message: { content: [{ type: 'text', text: '性能提升 2 倍，已完成。' }] } }),
  ]
  const agent = { session: { id: 's-perf-ok', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 0)
})

test('visual claim needs a real-app artifact, not only a green test run', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'tool/call', { callId: 'c1', name: 'write', arguments: { file_path: 'src/ui.js', content: 'export const ui = 1' } }),
    ev(3, 'tool/result', { message: { isError: false, toolCallId: 'c1', content: [] } }),
    ev(4, 'tool/call', { callId: 'c2', name: 'pwsh', arguments: { command: 'npm test' } }),
    ev(5, 'tool/result', { message: { isError: false, toolCallId: 'c2', content: [{ type: 'text', text: 'tests 15\nfail 0' }] } }),
    ev(6, 'assistant/message', { message: { content: [{ type: 'text', text: '界面已改好，真实运行截图已确认，完成了。' }] } }),
  ]
  const agent = { session: { id: 's-visual-missing', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /真实应用证据/)
})

test('visual claim passes when a real-app tool result follows the last edit', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'tool/call', { callId: 'c1', name: 'write', arguments: { file_path: 'src/ui.js', content: 'export const ui = 1' } }),
    ev(3, 'tool/result', { message: { isError: false, toolCallId: 'c1', content: [] } }),
    ev(4, 'tool/call', { callId: 'c2', name: 'cua_run_code', arguments: {} }),
    ev(5, 'tool/result', { message: { isError: false, toolCallId: 'c2', content: [{ type: 'text', text: 'screenshot saved: after.png' }] } }),
    ev(6, 'assistant/message', { message: { content: [{ type: 'text', text: '界面已改好，真实运行截图已确认，完成了。' }] } }),
  ]
  const agent = { session: { id: 's-visual-ok', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 0)
})

test('writing tests is not the same as running them', async () => {
  const h = await makeHarness()
  const steered = []
  const events = editThenClaim(1)
  events[3] = ev(4, 'assistant/message', { message: { content: [{ type: 'text', text: '测试已写好，完成了。' }] } })
  const agent = { session: { id: 's-test-written', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /写测试不等于跑过/)
})

test('a stop-line admission such as cannot reproduce suppresses the gate', async () => {
  const h = await makeHarness()
  const steered = []
  const events = editThenClaim(1)
  events[3] = ev(4, 'assistant/message', { message: { content: [{ type: 'text', text: '已修复，但无法复现。' }] } })
  const agent = { session: { id: 's-stopline', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 0)
})

test('a fix claim with a green test run is accepted without a pre-edit reproduction', async () => {
  const h = await makeHarness()
  const steered = []
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'tool/call', { callId: 'c1', name: 'write', arguments: { file_path: 'src/a.js', content: 'export const a = 1' } }),
    ev(3, 'tool/result', { message: { isError: false, toolCallId: 'c1', content: [] } }),
    ev(4, 'tool/call', { callId: 'c2', name: 'pwsh', arguments: { command: 'npm test' } }),
    ev(5, 'tool/result', { message: { isError: false, toolCallId: 'c2', content: [{ type: 'text', text: 'tests 15\nfail 0' }] } }),
    ev(6, 'assistant/message', { message: { content: [{ type: 'text', text: '已修复，测试通过。' }] } }),
  ]
  const agent = { session: { id: 's-fix-ok', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 0)
})

test('high-risk changes get an independent-review hint without spawning an agent', async () => {
  const h = await makeHarness()
  const steered = []
  const events = editThenClaim(1)
  events[3] = ev(4, 'assistant/message', { message: { content: [{ type: 'text', text: '已完成登录权限改动。' }] } })
  const agent = { session: { id: 's-high-risk', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /独立复核/)
  assert.match(steered[0].content[0].text, /不要自动多开/)
})

function longVerifiedTurn(finalText) {
  const events = [ev(1, 'turn/start', { turn: 1 })]
  let seq = 2
  for (let i = 0; i < 7; i++) {
    events.push(ev(seq++, 'tool/call', { callId: 'read-' + i, name: 'read', arguments: { file_path: 'src/a.js' } }))
    events.push(ev(seq++, 'tool/result', { message: { isError: false, toolCallId: 'read-' + i, content: [{ type: 'text', text: 'file' }] } }))
  }
  events.push(ev(seq++, 'tool/call', { callId: 'edit-1', name: 'write', arguments: { file_path: 'src/a.js', content: 'export const a = 1' } }))
  events.push(ev(seq++, 'tool/result', { message: { isError: false, toolCallId: 'edit-1', content: [] } }))
  events.push(ev(seq++, 'tool/call', { callId: 'test-1', name: 'pwsh', arguments: { command: 'npm test' } }))
  events.push(ev(seq++, 'tool/result', { message: { isError: false, toolCallId: 'test-1', content: [{ type: 'text', text: 'tests 15\nfail 0' }] } }))
  events.push(ev(seq++, 'assistant/message', { message: { content: [{ type: 'text', text: finalText }] } }))
  return events
}

test('a long verified task must end with a delivery summary', async () => {
  const h = await makeHarness()
  const steered = []
  const agent = { session: { id: 's-long-bare', snapshotEvents: () => longVerifiedTurn('已完成。') }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /4 行交付摘要/)
  assert.match(steered[0].content[0].text, /产物\/路径/)
})

test('a long verified task with change, command result and artifact path is not nudged', async () => {
  const h = await makeHarness()
  const steered = []
  const finalText = '已完成。修改了 src/a.js，运行 npm test 15 项通过，产物路径 src/a.js。'
  const agent = { session: { id: 's-long-summary', snapshotEvents: () => longVerifiedTurn(finalText) }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 0)
})

test('reasoning blocks do not count as a claim', async () => {
  const h = await makeHarness()
  const steered = []
  const events = editThenClaim(1)
  events[3] = ev(4, 'assistant/message', { message: { content: [{ type: 'reasoning', text: '已完成' }, { type: 'text', text: '' }] } })
  const agent = { session: { id: 's6', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 0)
})

test('bypass gate denies new code that contains a suppression directive', async () => {
  const h = await makeHarness()
  const nextResult = { kind: 'allow' }
  let nextCalls = 0
  const next = () => { nextCalls++; return nextResult }
  const result = h.handler('tools/pre-execute')({ name: 'write', arguments: { file_path: 'src/a.ts', content: '// @ts-ignore\nconst x: number = ""' } }, next)
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /dsh-poteto-gate/)
  assert.equal(nextCalls, 0)

  nextCalls = 0
  const clean = h.handler('tools/pre-execute')({ name: 'write', arguments: { file_path: 'src/a.ts', content: 'export const x = 1' } }, next)
  assert.equal(clean, nextResult)
  assert.equal(nextCalls, 1)
})

test('bypass gate checks only added text and code paths', async () => {
  const h = await makeHarness()
  let nextCalls = 0
  const next = () => { nextCalls++; return { kind: 'allow' } }

  const editHit = h.handler('tools/pre-execute')({ name: 'edit', arguments: { file_path: 'a.js', old_string: 'x', new_string: 'it.skip("x", () => {})' } }, next)
  assert.equal(editHit.kind, 'deny')

  const md = h.handler('tools/pre-execute')({ name: 'write', arguments: { file_path: 'notes.md', content: 'example: eslint-disable-next-line' } }, next)
  assert.deepEqual(md, { kind: 'allow' })

  const patchHit = h.handler('tools/pre-execute')({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n+// @ts-nocheck\n*** End Patch' } }, next)
  assert.equal(patchHit.kind, 'deny')
  assert.equal(nextCalls, 1)
})

test('/poteto off disables both gates and /poteto reports counts', async () => {
  const h = await makeHarness()
  const steered = []
  const events = editThenClaim(1)
  const agent = { session: { id: 's9', snapshotEvents: () => events }, steer: async (m) => steered.push(m) }
  await h.handler('agent/turn-stopping')({ agent, turn: 1 })
  assert.equal(steered.length, 1)

  const cmd = h.command('poteto')
  events.push(ev(10, 'command/run', { commandId: 'c1', name: 'poteto', args: ' off' }))
  const off = cmd.handler({ rawInput: 'off', agent })
  assert.equal(off.kind, 'success')
  await h.handler('agent/turn-stopping')({ agent, turn: 2 })
  assert.equal(steered.length, 1)

  const status = cmd.handler({ rawInput: '', agent })
  assert.match(status.text, /关闭/)
  assert.match(status.text, /打回 1/)
  events.push(ev(11, 'command/run', { commandId: 'c2', name: 'poteto', args: ' on' }))
  cmd.handler({ rawInput: 'on', agent })
  cmd.handler({ rawInput: 'reset', agent })
  assert.match(cmd.handler({ rawInput: '', agent }).text, /打回 0/)
})

test('potetoGate projection derives enabled from command/run and is per-session state', async () => {
  const h = await makeHarness()
  const def = h.projection()
  assert.equal(def.key, 'potetoGate')
  assert.equal(def.stateVersion, 1)
  const initial = def.init({}, 0)
  assert.equal(initial.enabled, true)
  const off = def.apply(initial, ev(1, 'command/run', { name: 'poteto', args: ' off' }))
  assert.equal(off.enabled, false)
  assert.equal(def.apply(off, ev(2, 'assistant/message', {})), off)
  assert.equal(def.apply(off, ev(3, 'command/run', { name: 'poteto', args: ' on' })).enabled, true)
  assert.equal(def.wire.view(off).enabled, false)
})

test('agent/pre-step translates the first user message through llm.stream', async () => {
  const requests = []
  const h = await makeHarness({}, {
    llmStream: (request) => (async function* () {
      requests.push(request)
      yield { type: 'text-delta', text: '帮我修好 slugify。' }
      yield { type: 'finish', reason: 'stop' }
    })(),
  })
  const user = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我修一下 slugify' }] }
  const time = { id: 't1', role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }] }
  const payload = { agent: { session: { id: 's1', snapshotEvents: () => [] } }, messages: [user], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'magpie', model: 'group/test' } }
  const decision = await h.handler('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [user, time] }))
  assert.equal(decision.messages[0].content[0].text, '[土豆姐翻译]\n帮我修好 slugify。')
  assert.equal(decision.messages[1], time)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].provider, 'magpie')
  assert.equal(requests[0].model, 'group/test')
  assert.equal(requests[0].messages[0].content[0].text, '帮我修一下 slugify')
  assert.equal(requests[0].reasoningEffort, undefined)
  assert.equal(requests[0].maxTokens, 360)
  assert.match(requests[0].system, /唯一职责.*忠实/)
  assert.doesNotMatch(requests[0].system, /先复述：只有任务模糊/)
  assert.doesNotMatch(requests[0].system, /先问：任务必须知道/)
})

test('agent/pre-step includes the previous assistant question and options for a short reply', async () => {
  const requests = []
  const h = await makeHarness({}, {
    llmStream: (request) => (async function* () {
      requests.push(request)
      yield { type: 'text-delta', text: '选 2（远程仓库）。' }
      yield { type: 'finish', reason: 'stop' }
    })(),
  })
  const prevQuestion = '你选哪个？\n1. 用本地 Magpie（推荐）\n2. 用远程仓库\n如果确认以这个本地 Magpie 为准，我就按约定在新会话里建新项目。'
  const events = [
    { seq: 1, type: 'user/message', data: { id: 'u0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '[土豆姐翻译]\n目标：扫描 21 个插件。\n先问：Magpie 路径是什么？' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: prevQuestion }] } } },
  ]
  const user = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '选 2' }] }
  const payload = { agent: { session: { id: 's1', snapshotEvents: () => events } }, messages: [user], turn: 2, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'magpie', model: 'group/test' } }
  const decision = await h.handler('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [user] }))
  assert.equal(requests.length, 1)
  const sent = requests[0].messages[0].content[0].text
  assert.match(sent, /你选哪个？/)
  assert.match(sent, /1\. 用本地 Magpie/)
  assert.match(sent, /2\. 用远程仓库/)
  assert.match(sent, /【用户这次的回复】\n选 2/)
  assert.match(decision.messages[0].content[0].text, /选 2（远程仓库）/)
  assert.doesNotMatch(requests[0].system, /先复述：只有任务模糊/)
  assert.equal(decision.messages[0].content[0].text, '[土豆姐翻译]\n选 2（远程仓库）。')
})

test('agent/pre-step translates a mid-turn user interjection at a later step', async () => {
  const requests = []
  const h = await makeHarness({}, {
    llmStream: (request) => (async function* () {
      requests.push(request)
      yield { type: 'text-delta', text: '把 Magpie 里的插件以及 Magpie 最新版本的说明纳入这条签到线路。' }
    })(),
  })
  const session = {
    id: 's1',
    snapshotEvents: () => [
      { seq: 1, type: 'user/message', data: { id: 'u0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '[土豆姐翻译]\n目标：先跑全量签到。' }] } },
      { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '现有全量签到脚本仍在，Magpie 已升到最新版。' }] } } },
    ],
  }
  const interjection = userMessage('u1', '插件包括 Magpie 里的插件，以及 Magpie 最新版本的说明。')
  const decision = await h.handler('agent/pre-step')(
    { agent: { session }, messages: [interjection], turn: 1, step: 8, signal: new AbortController().signal, modelSelection: { provider: 'magpie', model: 'group/test' } },
    async () => ({ kind: 'enter', messages: [interjection] }),
  )

  assert.equal(requests.length, 1, 'the interjection must reach the translator even though step is not 1')
  assert.match(requests[0].messages[0].content[0].text, /插件包括 Magpie 里的插件/)
  assert.equal(decision.messages[0].content[0].text, '[土豆姐翻译]\n把 Magpie 里的插件以及 Magpie 最新版本的说明纳入这条签到线路。')
  assert.equal(interjection.content[0].text, '插件包括 Magpie 里的插件，以及 Magpie 最新版本的说明。', 'the original message object must not be mutated')

  const replay = await h.handler('agent/pre-step')(
    { agent: { session }, messages: [interjection], turn: 1, step: 9, signal: new AbortController().signal, modelSelection: { provider: 'magpie', model: 'group/test' } },
    async () => ({ kind: 'enter', messages: [interjection] }),
  )
  assert.equal(requests.length, 1, 'the same message id must reuse its cached translation on a later step')
  assert.equal(replay.messages[0].content[0].text, decision.messages[0].content[0].text)
})

test('agent/pre-step skips non-user, gate nudge and already translated messages and can be disabled', async () => {
  let calls = 0
  const h = await makeHarness({}, {
    llmStream: () => (async function* () { calls++; yield { type: 'text-delta', text: 'x' } })(),
  })
  const user = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '原话' }] }
  const payload = { agent: { session: { id: 's1', snapshotEvents: () => [] } }, messages: [user], turn: 1, step: 2, signal: new AbortController().signal, modelSelection: { provider: 'p', model: 'm' } }
  const translated = await h.handler('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [user] }))
  assert.equal(calls, 1)
  assert.equal(translated.messages[0].content[0].text, '[土豆姐翻译]\nx')

  const already = { ...user, id: 'done', content: [{ type: 'text', text: '[土豆姐翻译]\n目标：旧任务。' }] }
  const other = { ...user, source: { kind: 'time-context' } }
  const gateNudge = { ...user, id: 'gate', content: [{ type: 'text', text: 'dsh-poteto-gate：你还没有贴出验证结果。' }] }
  await h.handler('agent/pre-step')({ ...payload, messages: [other, gateNudge, already] }, async () => ({ kind: 'enter', messages: [other, gateNudge, already] }))
  assert.equal(calls, 1, 'system notices, gate nudges and translated messages must not invoke the translator')

  const h2 = await makeHarness({ translator: false }, { llmStream: () => (async function* () { calls++; yield { type: 'text-delta', text: 'x' } })() })
  await h2.handler('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [user] }))
  assert.equal(calls, 1)
})

test('agent/pre-step falls back to the original message when the translation call fails', async () => {
  const h = await makeHarness({}, {
    llmStream: () => (async function* () { throw new Error('no llm') })(),
  })
  const user = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '原话' }] }
  const payload = { agent: { session: { id: 's1', snapshotEvents: () => [] } }, messages: [user], turn: 1, step: 8, signal: new AbortController().signal, modelSelection: { provider: 'p', model: 'm' } }
  const decision = await h.handler('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [user] }))
  assert.equal(decision.messages[0], user)
})

test('agent/pre-step rejects translator output that adds questions, contracts or a confirmation gate', async () => {
  const badOutputs = [
    '目标：删除新安装的 Ego 浏览器。\n完成判据：删后找不到。\n先问：要删除哪个安装位置？',
    '先复述：动手前用一句话复述目标、流程和完成判据，等用户确认再执行。\n删除新装的 Ego。',
    '已确认：用户选第 1 项。\n目标：删除新装的 Ego。',
    '请先确认：你说的是不是新装的那个？',
  ]
  for (const bad of badOutputs) {
    let calls = 0
    const h = await makeHarness({}, {
      llmStream: () => (async function* () { calls++; yield { type: 'text-delta', text: bad } })(),
    })
    const user = userMessage('u1', '删除新装的 Ego 浏览器，第 4 项不做，第 5 项不做。')
    const payload = { agent: { session: { id: 's1', snapshotEvents: () => [] } }, messages: [user], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'p', model: 'm' } }
    const decision = await h.handler('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [user] }))
    assert.equal(calls, 1)
    assert.equal(decision.messages[0], user, 'risky translation must fail open to the raw user message')
    assert.equal(decision.messages[0].content[0].text, '删除新装的 Ego 浏览器，第 4 项不做，第 5 项不做。')
  }
})

test('agent/pre-step rejects translation that balloons a short reply or drops numbers and paths', async () => {
  const cases = [
    ['继续', '继续。先等你确认，我再把第 4 项和第 5 项以外的全部工作做完，并检查所有插件和记忆。'],
    ['检查 C:\\Ego\\profile，保留 4 和 5。', '检查 C:\\Ego\\profile，保留 4。'],
    ['打开 https://github.com/yiang0011-eng/dsh-poteto-gate', '打开 GitHub 仓库。'],
  ]
  for (const [raw, bad] of cases) {
    const h = await makeHarness({}, {
      llmStream: () => (async function* () { yield { type: 'text-delta', text: bad } })(),
    })
    const user = userMessage('u-safe', raw)
    const payload = { agent: { session: { id: 's-safe', snapshotEvents: () => [] } }, messages: [user], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'p', model: 'm' } }
    const decision = await h.handler('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [user] }))
    assert.equal(decision.messages[0], user, 'unsafe translation must fail open to the raw user message')
    assert.equal(decision.messages[0].content[0].text, raw)
  }
})

test('client reads the potetoGate projection instead of a status command on mount', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /useProjection\('potetoGate'\)/)
  const effect = source.slice(source.indexOf('React.useEffect'))
  assert.doesNotMatch(effect, /commands\.execute\(sessionId, '\/poteto'/)
})

function makeAgent(overrides = {}) {
  const restricted = []
  const toolNames = ['read', 'write', 'pwsh', 'web_search', 'skill']
  const tools = {
    getAll: () => toolNames.map(name => ({ name, description: name + ' tool' })),
    names: () => ({ restrictable: new Set(toolNames), known: new Set(toolNames) }),
    restrict(filter) {
      restricted.push(filter)
      return () => {
        const index = restricted.indexOf(filter)
        if (index >= 0) restricted.splice(index, 1)
      }
    },
  }
  const agent = {
    id: 's1',
    session: { id: 's1', snapshotEvents: () => [] },
    ctx: { tools },
    model: { current: () => ({ provider: 'magpie', model: 'group/test' }) },
    steer: async () => {},
    restricted,
    ...overrides,
  }
  agent.ctx = { tools, ...(overrides.ctx ?? {}) }
  return agent
}

function userMessage(id, text, source = { kind: 'user' }) {
  return { id, role: 'user', source, content: [{ type: 'text', text }] }
}

function catalogMessage() {
  return {
    id: 'cat1',
    role: 'user',
    source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'alpha', description: 'A' }, { name: 'beta', description: 'B' }] },
    content: [{ type: 'text', text: '<system-reminder>\n<available_skills>\n- `alpha`: A\n- `beta`: B\n</available_skills>\n</system-reminder>' }],
  }
}

function skillServices() {
  return {
    skills: {
      snapshot: async () => ({
        skills: [
          { name: 'alpha', description: 'Alpha skill', invocation: { modelInvocable: true } },
          { name: 'beta', description: 'Beta skill', invocation: { modelInvocable: true } },
        ],
      }),
    },
    workingDirectory: { host: () => ({ cwd: 'D:/work' }) },
  }
}

async function dynamicHarness(selectorJson) {
  const requests = []
  const h = await makeHarness({}, {
    services: skillServices(),
    llmStream: (request) => (async function* () {
      requests.push(request)
      if (String(request.system || '').includes('工具裁剪器')) {
        yield { type: 'text-delta', text: typeof selectorJson === 'function' ? selectorJson(request) : selectorJson }
      } else {
        yield { type: 'text-delta', text: '帮我修好 slugify。' }
      }
    })(),
  })
  return { h, requests }
}

function withMaintenance(agent) {
  let pending = null
  agent.inbox = { nextTurn: [] }
  agent.runMaintenance = (job) => {
    pending = job(new AbortController().signal)
    return pending
  }
  return () => pending
}

test('dynamic trim translates once, restricts tools, and trims the skill catalog', async () => {
  const { h, requests } = await dynamicHarness('{"tools":["read","write","pwsh"],"skills":["alpha"]}')
  const agent = makeAgent()
  const pending = withMaintenance(agent)
  const message = userMessage('u1', '帮我修一下 slugify')
  agent.inbox.nextTurn.push(message)

  h.handler('agent/inbox/inserted')({ agent, message })
  await pending()

  assert.equal(requests.length, 2)
  assert.match(requests[0].system, /翻译器/)
  assert.match(requests[1].system, /工具裁剪器/)
  assert.match(requests[1].messages[0].content[0].text, /帮我修好 slugify。/)
  assert.match(requests[1].messages[0].content[0].text, /- read/)
  assert.deepEqual(agent.restricted, [{ deny: ['web_search'] }])

  const catalog = catalogMessage()
  const payload = { agent, messages: [message], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'magpie', model: 'group/test' } }
  const decision = await h.handler('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [message, catalog] }))
  assert.equal(requests.length, 2, 'the cached translation must be reused on step 1')
  assert.equal(decision.messages[0].content[0].text, '[土豆姐翻译]\n帮我修好 slugify。')
  assert.deepEqual(decision.messages[1].source.entries, [{ name: 'alpha', description: 'A' }])
  assert.match(decision.messages[1].content[0].text, /- `alpha`: A/)
  assert.doesNotMatch(decision.messages[1].content[0].text, /beta/)

  const update = { ...catalogMessage(), id: 'cat2', source: { ...catalogMessage().source, update: true } }
  const later = await h.handler('agent/pre-step')({ ...payload, step: 2 }, async () => ({ kind: 'enter', messages: [update] }))
  assert.deepEqual(later.messages, [], 'repeated catalog updates are dropped after step 1')
})

test('dynamic trim fails open when the selector output is unusable', async () => {
  const { h, requests } = await dynamicHarness('not json')
  const agent = makeAgent()
  const pending = withMaintenance(agent)
  const message = userMessage('u1', '帮我修一下 slugify')
  agent.inbox.nextTurn.push(message)

  h.handler('agent/inbox/inserted')({ agent, message })
  await pending()
  assert.deepEqual(agent.restricted, [])

  const catalog = catalogMessage()
  const payload = { agent, messages: [message], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'magpie', model: 'group/test' } }
  const decision = await h.handler('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [message, catalog] }))
  assert.equal(decision.messages[0].content[0].text, '[土豆姐翻译]\n帮我修好 slugify。')
  assert.equal(decision.messages[1], catalog)
  const status = h.command('poteto').handler({ rawInput: '', agent })
  assert.match(status.text, /裁剪 0 次[^\n]*失败 1/)
})

test('dynamic trim drops the skill catalog when no skill is selected', async () => {
  const { h, requests } = await dynamicHarness('{"tools":["read"],"skills":[]}')
  const agent = makeAgent()
  const pending = withMaintenance(agent)
  const message = userMessage('u1', '读一下 README')
  agent.inbox.nextTurn.push(message)

  h.handler('agent/inbox/inserted')({ agent, message })
  await pending()
  assert.deepEqual(agent.restricted, [{ deny: ['write', 'pwsh', 'web_search', 'skill'] }])

  const payload = { agent, messages: [message], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'magpie', model: 'group/test' } }
  const decision = await h.handler('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [message, catalogMessage()] }))
  assert.equal(decision.messages.length, 1)
  assert.equal(requests.length, 2)
})

test('relayed subagent tasks are trimmed without being translated', async () => {
  const { h, requests } = await dynamicHarness('{"tools":["read","pwsh"],"skills":[]}')
  const agent = makeAgent({ id: 'child', session: { id: 'child', snapshotEvents: () => [] } })
  const pending = withMaintenance(agent)
  const message = userMessage('u1', 'Agent lead sent a message: 修好 slugify', { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' })
  agent.inbox.nextTurn.push(message)

  h.handler('agent/inbox/inserted')({ agent, message })
  await pending()
  assert.equal(requests.length, 1)
  assert.match(requests[0].system, /工具裁剪器/)
  assert.match(requests[0].messages[0].content[0].text, /Agent lead sent a message/)
  assert.deepEqual(agent.restricted, [{ deny: ['write', 'web_search', 'skill'] }])

  const payload = { agent, messages: [message], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'magpie', model: 'group/test' } }
  const decision = await h.handler('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [message, catalogMessage()] }))
  assert.equal(requests.length, 1, 'subagent relay tasks are not run through the translator')
  assert.deepEqual(decision.messages, [message])
})

test('a later task in the same session keeps the first restriction and does not re-run the selector', async () => {
  let answer = '{"tools":["read"],"skills":[]}'
  const requests = []
  const h = await makeHarness({}, {
    services: skillServices(),
    llmStream: (request) => (async function* () {
      requests.push(request)
      if (String(request.system || '').includes('工具裁剪器')) yield { type: 'text-delta', text: answer }
      else yield { type: 'text-delta', text: '目标：x' }
    })(),
  })
  const agent = makeAgent()
  const pending = withMaintenance(agent)
  const first = userMessage('u1', '读 README')
  agent.inbox.nextTurn.push(first)
  h.handler('agent/inbox/inserted')({ agent, message: first })
  await pending()
  assert.equal(agent.restricted.length, 1)

  answer = '{"tools":["read","write"],"skills":["alpha"]}'
  agent.session = { id: 's1', snapshotEvents: () => [{ type: 'turn/start' }, { type: 'assistant/message' }] }
  const second = userMessage('u2', '改一下 README')
  agent.inbox.nextTurn = [second]
  h.handler('agent/inbox/inserted')({ agent, message: second })
  assert.equal(agent.restricted.length, 1, 'an existing session keeps its first restriction')
  assert.deepEqual(agent.restricted[0], { deny: ['write', 'pwsh', 'web_search', 'skill'] })
  assert.equal(requests.length, 2, 'the selector must not run again for later tasks in the same session')
})


test('cua_run_code and computer-use are filtered out for a non-desktop task but kept for a desktop task', async () => {
  const cuaServices = () => ({
    skills: {
      snapshot: async () => ({
        skills: [
          { name: 'computer-use', description: 'CUA', invocation: { modelInvocable: true } },
          { name: 'alpha', description: 'Alpha', invocation: { modelInvocable: true } },
        ],
      }),
    },
    workingDirectory: { host: () => ({ cwd: 'D:/work' }) },
  })
  const toolNames = ['read', 'write', 'pwsh', 'web_search', 'skill', 'cua_run_code']
  function makeCuaAgent() {
    const agent = makeAgent()
    const restricted = []
    agent.ctx = { tools: {
      getAll: () => toolNames.map(name => ({ name, description: name + ' tool' })),
      names: () => ({ restrictable: new Set(toolNames), known: new Set(toolNames) }),
      restrict(filter) { restricted.push(filter); return () => {} },
    } }
    agent.restricted = restricted
    return agent
  }
  const h = await makeHarness({}, {
    services: cuaServices(),
    llmStream: (request) => (async function* () {
      if (String(request.system || '').includes('工具裁剪器')) yield { type: 'text-delta', text: '{"tools":["read","cua_run_code"],"skills":["computer-use"]}' }
      else yield { type: 'text-delta', text: '目标：x。' }
    })(),
  })
  const agent = makeCuaAgent()
  const pending = withMaintenance(agent)
  const message = userMessage('u1', '读一下 README 里的 slugify 说明')
  agent.inbox.nextTurn.push(message)
  h.handler('agent/inbox/inserted')({ agent, message })
  await pending()
  assert.equal(agent.restricted.length, 1)
  assert.ok(agent.restricted[0].deny.includes('cua_run_code'), 'cua_run_code must be denied for a non-desktop task')
  assert.ok(agent.restricted[0].deny.includes('skill'), 'computer-use skill must be dropped too')

  const agent2 = makeCuaAgent()
  const pending2 = withMaintenance(agent2)
  const message2 = userMessage('u2', '帮我截图一下当前桌面窗口')
  agent2.inbox.nextTurn.push(message2)
  h.handler('agent/inbox/inserted')({ agent: agent2, message: message2 })
  await pending2()
  assert.equal(agent2.restricted.length, 1)
  assert.ok(!agent2.restricted[0].deny.includes('cua_run_code'), 'a desktop task keeps cua_run_code')
  assert.ok(!agent2.restricted[0].deny.includes('skill'), 'a desktop task keeps the computer-use skill')
})
