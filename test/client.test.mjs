import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.join(here, '..', 'client.js')

function loadDefinition() {
  let definition
  const source = fs.readFileSync(clientPath, 'utf8')
  const context = {
    window: { __ModuleLoader__: { load(input) { definition = input } } },
  }
  vm.runInNewContext(source, context, { filename: clientPath })
  return definition
}

function reactStub() {
  return {
    createElement(type, props, ...children) { return { type, props, children } },
    useState(initial) { return [initial, () => {}] },
    useRef(initial) { return { current: initial } },
    useEffect() {},
    useCallback(fn) { return fn },
  }
}

test('client module shape: export name, inject and slot registration', () => {
  const definition = loadDefinition()
  assert.equal(definition.id, 'dsh-poteto-gate')

  const mod = definition.factory((id) => {
    assert.equal(id, 'react')
    return reactStub()
  })
  assert.equal(Array.from(mod.inject).join(','), 'slots,locale,remote,remote.commands')

  let registered = null
  const effects = []
  const dictionaries = []
  const ctx = {
    effect(fn) { const cleanup = fn(); effects.push(cleanup); return () => { if (typeof cleanup === 'function') cleanup() } },
    locale: { register(ns, dict) { dictionaries.push([ns, dict]); return () => {} } },
    slots: {
      inject(name, fn) { assert.equal(name, 'conversation.input.left'); const entry = fn(); return () => { if (typeof entry === 'function') entry() } },
      register(options, component) { registered = { options, component }; return () => {} },
    },
    remote: { commands: { execute() { return Promise.resolve({ ok: true, value: { result: { kind: 'success', text: 'dsh-poteto-gate v0.1.0：开启；本进程打回 0 次，拦截 0 次。' } } }) } } },
  }
  mod.apply(ctx)

  assert.deepEqual(dictionaries.map(([ns]) => ns), ['potetoGate'])
  assert.equal(registered.options.name, 'conversation.input.left')
  assert.equal(registered.options.id, 'poteto-gate-toggle')
  assert.equal(registered.options.order, 100)
  assert.equal(registered.options.locale, 'potetoGate')
  assert.equal(typeof registered.component, 'function')

  // Render smoke: the component must close over its applied ctx (not a bare module-level name).
  const view = registered.component({ sessionId: 's1', t: (key) => key, useProjection: () => ({ enabled: false }) })
  assert.equal(view.type, 'button')
  assert.equal(view.props['aria-pressed'], false)
  assert.equal(view.children[1], 'labelOff')
  assert.match(String(view.props.style.color), /state-warn-primary/)
  assert.match(String(view.props.style.background), /state-warn-tertiary/)

  const onView = registered.component({ sessionId: 's1', t: (key) => key, useProjection: () => ({ enabled: true }) })
  assert.equal(onView.children[1], 'labelOn')
  assert.match(String(onView.props.style.color), /state-success-primary/)
  assert.match(String(onView.props.style.background), /state-success-tertiary/)
  assert.equal(dictionaries[0][1].zh.labelOn, 'Potato 开')
  assert.equal(dictionaries[0][1].zh.labelOff, 'Potato 关')
})
