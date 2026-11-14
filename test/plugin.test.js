import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply } from '../lib/index.js'

/**
 * Minimal Cordis-shaped context for the command-only gate. It models the one
 * Harness behavior the plugin relies on: a scoped restriction hides inherited
 * tools and its disposer lifts it.
 */
function harness(config, currentPreset = () => 'locked') {
  const known = new Set(['bash', 'read', 'web_search', 'web_fetch'])
  const hidden = new Set()
  let command

  const view = () => ({
    restrictableNames: new Set(known),
    visible: new Map([...known].filter(name => !hidden.has(name)).map(name => [name, {}])),
  })

  const agent = {
    session: { id: 'session-1' },
    ctx: {
      tools: {
        view,
        restrict({ deny }) {
          const added = []
          for (const name of deny) {
            if (!hidden.has(name)) {
              hidden.add(name)
              added.push(name)
            }
          }
          return () => {
            for (const name of added) hidden.delete(name)
          }
        },
      },
    },
  }

  const ctx = {
    tools: {
      view,
      // The redesign must never register a model-facing tool.
      register() { throw new Error('tool-gate must not register a model tool') },
    },
    on() { return () => {} },
    get(name) {
      if (name !== 'permissionPresets') return undefined
      return { names: ['locked', 'compute', 'custom-preset'], current: () => currentPreset() }
    },
    agents: { list: () => [agent] },
    inject(_services, callback) {
      callback({ commands: { register(definition) { command = definition; return () => {} } } })
    },
  }

  const cleanup = apply(ctx, config)
  return {
    agent,
    hidden,
    get command() { return command },
    cleanup,
  }
}

const CONFIG = {
  plugins: {
    shell: { title: 'Shell', tools: ['bash'] },
    browser: { title: 'Web browsing', tools: ['web_search', 'web_fetch'] },
  },
  disabledByDefault: ['browser'],
  permissionPresets: { 'custom-preset': { enable: ['browser'] } },
}

const run = (gate, rawInput) => gate.command.handler({ agent: gate.agent, rawInput })

test('registers a human command and applies defaults to a live agent', () => {
  const gate = harness(CONFIG)
  assert.equal(gate.command.name, 'tool-gate')
  assert.equal(gate.command.definitionId, 'dsh-tool-gate')
  assert.equal(typeof gate.command.handler, 'function')
  assert.deepEqual([...gate.hidden].sort(), ['web_fetch', 'web_search'])
})

test('bare invocation lists groups and hidden tools', () => {
  const gate = harness(CONFIG)
  const result = run(gate, '')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /2 hidden/)
  assert.match(result.text, /permission preset: locked/)
  assert.match(result.text, /browser \(Web browsing\): off/)
  assert.match(result.text, /shell \(Shell\): on/)
})

test('disable and enable change only this session', () => {
  const gate = harness(CONFIG)
  const disabled = run(gate, 'disable bash')
  assert.equal(disabled.kind, 'success')
  assert.match(disabled.text, /Disabled 1 tool/)
  assert.deepEqual([...gate.hidden].sort(), ['bash', 'web_fetch', 'web_search'])

  const enabled = run(gate, 'enable bash')
  assert.equal(enabled.kind, 'success')
  assert.match(enabled.text, /Enabled 1 tool/)
  assert.deepEqual([...gate.hidden].sort(), ['web_fetch', 'web_search'])
})

test('reset drops session overrides and restores the configured defaults', () => {
  const gate = harness(CONFIG)
  run(gate, 'enable browser')
  assert.deepEqual([...gate.hidden], [])

  const result = run(gate, 'reset')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /Reset this session's overrides/)
  assert.deepEqual([...gate.hidden].sort(), ['web_fetch', 'web_search'])
})

test('a permission preset relaxes the defaults for the selected session', () => {
  let preset = 'locked'
  const gate = harness(CONFIG, () => preset)
  assert.deepEqual([...gate.hidden].sort(), ['web_fetch', 'web_search'])

  preset = 'custom-preset'
  const result = run(gate, 'list')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /permission preset: custom-preset/)
  assert.deepEqual([...gate.hidden], [])
})

test('unknown names and actions fail with a human-readable error', () => {
  const gate = harness(CONFIG)
  const unknown = run(gate, 'disable nope')
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.text, /unknown plugin group or tool/)

  const badAction = run(gate, 'frobnicate')
  assert.equal(badAction.kind, 'error')
  assert.match(badAction.text, /unknown action "frobnicate"/)
})

test('an empty config hides nothing and lists gatable tools', () => {
  const gate = harness({})
  assert.deepEqual([...gate.hidden], [])

  const list = run(gate, 'list')
  assert.equal(list.kind, 'success')
  assert.match(list.text, /0 hidden/)

  const tools = run(gate, 'tools')
  assert.equal(tools.kind, 'success')
  assert.match(tools.text, /Gatable tools \(4\)/)
  assert.match(tools.text, /bash/)
  assert.match(tools.text, /web_search/)

  const disabled = run(gate, 'disable bash')
  assert.equal(disabled.kind, 'success')
  assert.deepEqual([...gate.hidden], ['bash'])
})
