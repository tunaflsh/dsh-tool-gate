import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply } from '../lib/index.js'
import { applyGateCommandEvent } from '../lib/gate.js'

/**
 * Minimal Cordis-shaped context for the command-only gate. It models the one
 * Harness behavior the plugin relies on: a scoped restriction hides inherited
 * tools and its disposer lifts it, and a host-only projection folds committed
 * command events.
 *
 * @param {object} config - plugin config.
 * @param {() => string} currentPreset - mutable permission preset reader.
 * @param {Array<object>} [initialEvents] - prior session events (for resume tests).
 */
async function harness(config, currentPreset = () => 'locked', initialEvents = []) {
  const known = new Set(['bash', 'read', 'web_search', 'web_fetch'])
  const hidden = new Set()
  const events = [...initialEvents]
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
      // The gate must never register a model-facing tool.
      register() { throw new Error('tool-gate must not register a model tool') },
    },
    sessionProjections: {
      async register(definition) {
        return {
          stateOf(session) {
            assert.equal(session, agent.session)
            let state = definition.init()
            for (const event of events) state = definition.apply(state, event)
            return state
          },
        }
      },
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

  const cleanup = await apply(ctx, config)
  return {
    agent,
    hidden,
    events,
    get command() { return command },
    /**
     * Mirror the command runtime: commit command/run, then invoke the handler.
     * @param {string} rawInput - text after the command name.
     * @returns {Promise<{ kind: string, text: string }>} handler result.
     */
    async run(rawInput) {
      events.push({ type: 'command/run', data: { name: 'tool-gate', args: rawInput } })
      return command.handler({ agent, rawInput })
    },
    cleanup,
  }
}

const CONFIG = {
  disabledByDefault: ['web'],
  permissionPresets: { 'custom-preset': { enable: ['web'] } },
}

test('registers a human command and applies defaults to a live agent', async () => {
  const gate = await harness(CONFIG)
  assert.equal(gate.command.name, 'tool-gate')
  assert.equal(gate.command.definitionId, 'dsh-tool-gate')
  assert.equal(typeof gate.command.handler, 'function')
  assert.deepEqual([...gate.hidden].sort(), ['web_fetch', 'web_search'])
})

test('bare invocation lists groups and hidden tools', async () => {
  const gate = await harness(CONFIG)
  const result = await gate.run('')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /2 hidden/)
  assert.match(result.text, /permission preset: locked/)
  assert.match(result.text, /web: off/)
})

test('disable and enable change only this session', async () => {
  const gate = await harness(CONFIG)
  const disabled = await gate.run('disable bash')
  assert.equal(disabled.kind, 'success')
  assert.match(disabled.text, /Disabled 1 tool/)
  assert.deepEqual([...gate.hidden].sort(), ['bash', 'web_fetch', 'web_search'])

  const enabled = await gate.run('enable bash')
  assert.equal(enabled.kind, 'success')
  assert.match(enabled.text, /Enabled 1 tool/)
  assert.deepEqual([...gate.hidden].sort(), ['web_fetch', 'web_search'])
})

test('reset drops session overrides and restores the configured defaults', async () => {
  const gate = await harness(CONFIG)
  await gate.run('enable web')
  assert.deepEqual([...gate.hidden], [])

  const result = await gate.run('reset')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /Reset this session's overrides/)
  assert.deepEqual([...gate.hidden].sort(), ['web_fetch', 'web_search'])
})

test('toggles are durable and replayed when the session resumes', async () => {
  const first = await harness(CONFIG)
  await first.run('disable bash')
  assert.deepEqual([...first.hidden].sort(), ['bash', 'web_fetch', 'web_search'])

  // A resumed process has no in-memory state; the same session events rebuild
  // the override through the host-only projection.
  const resumed = await harness(CONFIG, () => 'locked', first.events)
  assert.deepEqual([...resumed.hidden].sort(), ['bash', 'web_fetch', 'web_search'])

  const enabled = await resumed.run('enable bash')
  assert.equal(enabled.kind, 'success')
  assert.deepEqual([...resumed.hidden].sort(), ['web_fetch', 'web_search'])
})

test('a permission preset relaxes the defaults for the selected session', async () => {
  let preset = 'locked'
  const gate = await harness(CONFIG, () => preset)
  assert.deepEqual([...gate.hidden].sort(), ['web_fetch', 'web_search'])

  preset = 'custom-preset'
  const result = await gate.run('list')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /permission preset: custom-preset/)
  assert.deepEqual([...gate.hidden], [])
})

test('unknown names and actions fail with a human-readable error', async () => {
  const gate = await harness(CONFIG)
  const unknown = await gate.run('disable nope')
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.text, /unknown tool or auto group/)

  const badAction = await gate.run('frobnicate')
  assert.equal(badAction.kind, 'error')
  assert.match(badAction.text, /unknown action "frobnicate"/)
})

test('an empty config hides nothing and lists gatable tools', async () => {
  const gate = await harness({})
  assert.deepEqual([...gate.hidden], [])

  const list = await gate.run('list')
  assert.equal(list.kind, 'success')
  assert.match(list.text, /0 hidden/)

  const tools = await gate.run('tools')
  assert.equal(tools.kind, 'success')
  assert.match(tools.text, /Gatable tools \(4\)/)
  assert.match(tools.text, /bash/)
  assert.match(tools.text, /web_search/)

  const disabled = await gate.run('disable bash')
  assert.equal(disabled.kind, 'success')
  assert.deepEqual([...gate.hidden], ['bash'])
})

test('the projection folds only tool-gate commands', async () => {
  let state = { ops: [] }
  state = applyGateCommandEvent(state, {
    type: 'command/run',
    data: { commandId: 'c1', name: 'tool-gate', args: 'disable web' },
  })
  assert.deepEqual(state.ops, [{ commandId: 'c1', action: 'disable', names: ['web'] }])

  const same = applyGateCommandEvent(state, {
    type: 'command/run',
    data: { commandId: 'c2', name: 'permission', args: 'services' },
  })
  assert.equal(same, state)
})
