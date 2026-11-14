import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply } from '../lib/index.js'

const CONFIG = { disable: ['web'] }
const KNOWN = ['bash', 'read', 'web_search', 'web_fetch']

/**
 * Multi-agent fake: shared tools registry, per-agent restrictions, a session
 * lookup that outlives an agent, and a projection folding each session's
 * command events.
 */
async function world() {
  const allAgents = []
  const offline = new Set()
  const hiddenBySession = new Map()
  const eventsBySession = new Map()
  const listeners = new Map()
  let command

  const view = (agent) => {
    const hidden = hiddenBySession.get(agent.session.id) ?? new Set()
    return {
      restrictableNames: new Set(KNOWN),
      visible: new Map(KNOWN.filter(name => !hidden.has(name)).map(name => [name, {}])),
    }
  }

  const addAgent = (id, header) => {
    const hidden = new Set()
    hiddenBySession.set(id, hidden)
    eventsBySession.set(id, [])
    const agent = {
      id,
      session: { id, header },
      ctx: {
        tools: {
          view: () => view(agent),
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
    allAgents.push(agent)
    return agent
  }

  const parent = addAgent('parent', { id: 'parent', isSeeded: false })

  const ctx = {
    tools: {
      view,
      register() { throw new Error('tool-gate must not register a model tool') },
    },
    sessionProjections: {
      async register(definition) {
        return {
          stateOf(session) {
            let state = definition.init()
            for (const event of eventsBySession.get(session.id) ?? []) {
              state = definition.apply(state, event)
            }
            return state
          },
        }
      },
    },
    get(name) {
      if (name !== 'permissionPresets') return undefined
      return { names: [], current: () => 'workspace-write' }
    },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {}
    },
    agents: {
      list: () => allAgents.filter(agent => !offline.has(agent.session.id)),
      get: id => (offline.has(id) ? undefined : allAgents.find(agent => agent.session.id === id)),
    },
    sessions: {
      get: id => allAgents.find(agent => agent.session.id === id)?.session,
    },
    inject(_services, callback) {
      callback({ commands: { register(definition) { command = definition; return () => {} } } })
    },
  }

  await apply(ctx, CONFIG)

  return {
    parent,
    addAgent,
    goOffline: id => offline.add(id),
    hidden: id => hiddenBySession.get(id),
    emit(name, payload) {
      for (const handler of listeners.get(name) ?? []) handler(payload)
    },
    async run(agent, rawInput) {
      const events = eventsBySession.get(agent.session.id)
      events.push({
        type: 'command/run',
        data: { commandId: `cmd-${events.length}`, name: 'tool-gate', args: rawInput },
      })
      return command.handler({ agent, rawInput })
    },
  }
}

const addSubagent = (w, id, parentSession) => {
  const agent = w.addAgent(id, {
    id,
    isSeeded: false,
    origin: 'subagent',
    parentSession,
  })
  w.emit('agent/created', { agent })
  return agent
}

test('a subagent inherits the parent\'s current hidden tools', async () => {
  const w = await world()
  assert.deepEqual([...w.hidden('parent')].sort(), ['web_fetch', 'web_search'])

  const result = await w.run(w.parent, 'disable bash')
  assert.equal(result.kind, 'success')
  assert.deepEqual([...w.hidden('parent')].sort(), ['bash', 'web_fetch', 'web_search'])

  addSubagent(w, 'child', 'parent')

  // The child's own config would hide only `web`; `bash` proves the parent's
  // session override was inherited.
  assert.deepEqual([...w.hidden('child')].sort(), ['bash', 'web_fetch', 'web_search'])
})

test('nested subagents inherit through their parent', async () => {
  const w = await world()
  await w.run(w.parent, 'disable read')
  addSubagent(w, 'child', 'parent')
  addSubagent(w, 'grandchild', 'child')

  assert.deepEqual([...w.hidden('child')].sort(), ['read', 'web_fetch', 'web_search'])
  assert.deepEqual([...w.hidden('grandchild')].sort(), ['read', 'web_fetch', 'web_search'])
})

test('an offline parent session still provides its recorded restriction', async () => {
  const w = await world()
  await w.run(w.parent, 'disable bash')
  w.goOffline('parent')
  addSubagent(w, 'child', 'parent')

  assert.deepEqual([...w.hidden('child')].sort(), ['bash', 'web_fetch', 'web_search'])
})

test('an ordinary fork with parentSession metadata does not inherit', async () => {
  const w = await world()
  await w.run(w.parent, 'disable bash')

  const fork = w.addAgent('fork', {
    id: 'fork',
    isSeeded: true,
    parentSession: 'parent',
  })
  w.emit('agent/created', { agent: fork })

  assert.deepEqual([...w.hidden('fork')].sort(), ['web_fetch', 'web_search'])
})
