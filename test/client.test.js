// The browser half (lib/client.js), loaded the way the web client's module system
// loads it, against stand-ins for the shared modules and the client services.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function loadClient() {
  let registration
  const window = { __ModuleLoader__: { load: (record) => { registration = record } } }
  vm.runInNewContext(readFileSync(path.join(root, 'lib', 'client.js'), 'utf8'), { window })
  const shared = {
    '@deepseek-ai/dsh-client-store': {
      createSnapshotStore: (initial) => {
        let value = structuredClone(initial)
        return {
          getSnapshot: () => value,
          update: (fn) => {
            const draft = structuredClone(value)
            fn(draft)
            value = draft
          },
        }
      },
    },
    'react/jsx-runtime': { jsx: (type, props, key) => ({ type, props, key }), jsxs: (type, props, key) => ({ type, props, key }) },
    '@deepseek-ai/dsh-client-ui-primitives': { Switch: 'Switch', Toast: 'Toast' },
  }
  const requested = []
  const exports = registration.factory((id) => {
    requested.push(id)
    if (!(id in shared)) throw new Error(`not in the shared module table: ${id}`)
    return shared[id]
  })
  return { registration, exports, requested }
}

function fakeContext(form) {
  const slots = []
  const locales = []
  const served = []
  const ctx = {
    effect: (fn) => fn(),
    locale: { register: (key, tables) => { locales.push({ key, tables }); return () => {} } },
    configForms: {
      get: (ns) => { assert.equal(ns, 'persistent-memory'); return form },
      whileServed: (namespaces, register) => { served.push(namespaces); return register(new Set(namespaces)) },
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (options, component) => { slots.push({ options, component }); return () => {} },
    },
  }
  return { ctx, slots, locales, served }
}

test('the browser half registers under the package name and uses only shared modules', () => {
  const { registration, exports, requested } = loadClient()
  assert.equal(registration.id, 'dsh-persistent-memory')
  assert.deepEqual([...exports.inject], ['slots', 'locale', 'configForms'])
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(requested.sort(), ['@deepseek-ai/dsh-client-store', '@deepseek-ai/dsh-client-ui-primitives', 'react/jsx-runtime'])

  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./client'], './lib/client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.bundle.patch, 'still a bundle')
})

test('Settings → General gets an Auto memory switch that saves the enabled field', async () => {
  const { exports } = loadClient()
  const writes = []
  let accept = true
  const form = {
    set: async (field, value) => { writes.push([field, value]); return accept },
    mutate: async (ops) => { writes.push(JSON.parse(JSON.stringify(ops))); return accept },
  }
  const { ctx, slots, locales, served } = fakeContext(form)
  exports.apply(ctx)

  // (Arrays from the sandbox have another realm's prototype, so compare copies.)
  assert.deepEqual(served.map((namespaces) => [...namespaces]), [['persistent-memory']], 'shown only while the Host serves the plugin settings')
  const rows = slots.filter((s) => s.options.name === 'settings.general.item')
  assert.deepEqual(rows.map((r) => [r.options.id, r.options.order]), [['persistent-memory', 40], ['persistent-memory-consolidation', 41]])
  const [row, consolidationRow] = rows
  const tables = locales.find((l) => l.key === row.options.locale).tables
  assert.equal(tables.en.title, 'Auto memory')
  assert.deepEqual(Object.keys(tables.zh).sort(), Object.keys(tables.en).sort())

  // Rendering: the switch shows the accepted value and is disabled until the form is ready.
  const face = row.options.inject()
  const flips = []
  const render = (snapshot, busy = false) => row.component({
    useMemory: (select) => select(snapshot),
    useMutation: (select) => select({ busy, notice: null, sequence: 0 }),
    setEnabled: (value) => flips.push(value),
    t: (key) => tables.en[key],
  })
  const ready = render({ status: 'ready', writable: true, value: { enabled: true } })
  const toggle = ready.props.children[1]
  assert.equal(toggle.type, 'Switch')
  assert.equal(toggle.props.checked, true)
  assert.equal(toggle.props.disabled, false)
  assert.equal(toggle.props.label, 'Auto memory')
  toggle.props.onChange(false)
  assert.deepEqual(flips, [false])
  assert.equal(render({ status: 'ready', writable: true, value: { enabled: false } }).props.children[1].props.checked, false)
  assert.equal(render({ status: 'loading', writable: true }).props.children[1].props.disabled, true)
  assert.equal(render({ status: 'ready', writable: false, value: { enabled: true } }).props.children[1].props.disabled, true)
  assert.equal(render({ status: 'ready', writable: true, value: { enabled: true } }, true).props.children[1].props.disabled, true)

  // Saving goes through the shared form; the outcome shows as a toast.
  await face.setEnabled(false)
  assert.deepEqual(writes, [['enabled', false]])
  assert.equal(face.hooks.mutation.getSnapshot().notice, 'saved')
  accept = false
  await face.setEnabled(true)
  assert.deepEqual(writes, [['enabled', false], ['enabled', true]])
  assert.equal(face.hooks.mutation.getSnapshot().notice, 'failed')

  // Memory consolidation: the nested field, editable only while auto memory is on.
  const renderConsolidation = (snapshot) => consolidationRow.component({
    useMemory: (select) => select(snapshot),
    useMutation: (select) => select({ busy: false, notice: null, sequence: 0 }),
    setConsolidation: (value) => flips.push(['consolidation', value]),
    t: (key) => tables.en[key],
  }).props.children[1]
  const on = renderConsolidation({ status: 'ready', writable: true, value: { enabled: true, consolidation: { enabled: true } } })
  assert.equal(on.props.label, 'Memory consolidation')
  assert.equal(on.props.checked, true)
  assert.equal(on.props.disabled, false)
  on.props.onChange(false)
  assert.deepEqual(flips.at(-1), ['consolidation', false])
  const memoryOff = renderConsolidation({ status: 'ready', writable: true, value: { enabled: false, consolidation: { enabled: true } } })
  assert.equal(memoryOff.props.disabled, true, 'nothing to consolidate while auto memory is off')
  accept = true
  await row.options.inject().setConsolidation(false)
  assert.deepEqual(writes.at(-1), [{ op: 'set', path: ['consolidation', 'enabled'], value: false }])

  const toast = slots.find((s) => s.options.name === 'shell.overlay')
  const showToast = (state) => toast.component({ useMutation: (select) => select(state), dismiss: () => {}, t: (key) => tables.en[key] })
  assert.equal(showToast({ notice: null, sequence: 0 }), null)
  const shown = showToast({ notice: 'saved', sequence: 2 })
  assert.equal(shown.type, 'Toast')
  assert.equal(shown.props.text, 'Preference saved')
  assert.equal(shown.props.tone, 'success')
  assert.equal(shown.key, 2)
  face.dismiss()
  assert.equal(face.hooks.mutation.getSnapshot().notice, null)
})
