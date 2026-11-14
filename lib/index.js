/**
 * dsh-tool-gate — a human-controlled, per-session tool gate.
 *
 * The gate has NO model-facing tool. A person issues `/tool-gate` in the
 * composer; the model only ever sees the resulting tool schemas. Each agent's
 * scoped `ctx.tools.restrict()` hides inherited global and preset tools for
 * that session, and the restriction is re-applied when the session's permission
 * preset changes.
 *
 * Per-session overrides are durable: `/tool-gate` commands are committed as
 * ordinary `command/run` events, and a host-only session projection folds them
 * into an operation list. Resume, restart, and fork therefore rebuild the same
 * toggles from the session log rather than from memory.
 *
 * @module dsh-tool-gate
 */

import {
  applyGateCommandEvent,
  describeGroups,
  effectiveDisabledTools,
  normalizeConfig,
  parseGateCommand,
  replayOperations,
  resolveSelectors,
  summarizeAction,
} from './gate.js'

/** Cordis services the gate needs. Commands are optional and attached late. */
export const inject = ['tools', 'agents', 'sessionProjections']

const COMMAND_NAME = 'tool-gate'
const COMMAND_DESCRIPTION = 'Hide or enable tools for this session (never sent to the model)'
const INPUT_HINT = '<list|tools|enable|disable|reset> [names…]'
const HELP = [
  'Usage: /tool-gate [list | tools | enable | disable | reset] [names…]',
  '',
  '  list                 show groups, hidden tools and the current permission preset',
  '  tools                list every tool name this session can gate (for configuration)',
  '  disable <names…>     hide auto groups or individual tools in this session',
  '  enable <names…>      make them available again in this session',
  '  reset                drop this session\'s overrides',
  '',
  'Names are auto-group names or tool names. Defaults and permission-preset',
  'exceptions are set in the plugin configuration; the model never sees this command.',
].join('\n')

/** Host-only projection state: the user\'s tool-gate operations, oldest first. */
const PROJECTION_KEY = 'toolGate'
const PROJECTION_VERSION = 1

/** Checkpoints are own-format data; trust array shape and reset anything else. */
const PROJECTION_SCHEMA = {
  parse(value) {
    if (value !== null && typeof value === 'object' && Array.isArray(value.ops)) return value
    return { ops: [] }
  },
}

/**
 * Read the session's permission preset and the selectable preset names.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {import('@deepseek-ai/dsh-agent/types').Agent} agent - owning agent.
 * @returns {{ preset: string | null, presets: string[] }} current preset information.
 */
function readPreset(ctx, agent) {
  const service = ctx.get('permissionPresets')
  if (!service) return { preset: null, presets: [] }
  try {
    const presets = Array.isArray(service.names) ? [...service.names] : []
    return { preset: service.current(agent.session), presets }
  } catch {
    return { preset: null, presets: [] }
  }
}

/**
 * Read the durable operation list for one session.
 * @param {{ stateOf: (session: object) => object }} projection - gate projection handle.
 * @param {import('@deepseek-ai/dsh-agent/types').Agent} agent - owning agent.
 * @returns {Array<{ action: string, names: string[] }>} folded operations.
 */
function readOps(projection, agent) {
  try {
    const state = projection.stateOf(agent.session)
    return Array.isArray(state?.ops) ? state.ops : []
  } catch {
    return []
  }
}

/**
 * @param {unknown} error - thrown value.
 * @returns {string} a user-facing message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Resolve (or create) the gate state for one live agent.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {Map<object, object>} states - per-agent state map.
 * @param {Map<string, object>} agentsBySession - session-id index for event routing.
 * @param {import('@deepseek-ai/dsh-agent/types').Agent} agent - owning agent.
 * @returns {object} mutable state.
 */
function ensureState(ctx, states, agentsBySession, agent) {
  let state = states.get(agent)
  if (state !== undefined) return state

  state = {
    preset: readPreset(ctx, agent).preset,
    restriction: undefined,
    appliedKey: undefined,
    applying: false,
    error: undefined,
    missing: [],
  }
  states.set(agent, state)
  agentsBySession.set(agent.session.id, { agent, state })
  return state
}

/**
 * Re-apply one agent's restriction when the effective deny set changed.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {ReturnType<typeof normalizeConfig>} config - normalized config.
 * @param {import('@deepseek-ai/dsh-agent/types').Agent} agent - owning agent.
 * @param {object} state - mutable per-session state.
 * @param {{ stateOf: (session: object) => object }} projection - gate projection handle.
 * @returns {void}
 */
function applyRestriction(ctx, config, agent, state, projection) {
  let view
  try {
    view = ctx.tools.view(agent)
  } catch (error) {
    state.error = messageOf(error)
    return
  }

  const known = view.restrictableNames
  const overrides = replayOperations(readOps(projection, agent), known)
  const desired = effectiveDisabledTools(
    config,
    { preset: state.preset, enabledTools: overrides.enabledTools, disabledTools: overrides.disabledTools },
    known,
  )
  const present = [...desired].filter(name => known.has(name)).sort()
  const missing = [...desired].filter(name => !known.has(name)).sort()
  state.missing = missing

  const key = present.join('\u0000')
  if (state.applying || key === state.appliedKey) return

  state.applying = true
  try {
    state.restriction?.()
    state.restriction = undefined
    if (present.length > 0) {
      state.restriction = agent.ctx.tools.restrict({ deny: present })
    }
    state.appliedKey = key
    state.error = undefined
  } catch (error) {
    // Leave appliedKey unset so the next tools/change or command retries.
    state.appliedKey = undefined
    state.restriction = undefined
    state.error = messageOf(error)
  } finally {
    state.applying = false
  }
}

/**
 * Join names on one bounded line.
 * @param {string[]} names - names to join.
 * @param {number} [max] - largest number of names before truncating.
 * @returns {string} comma-separated names.
 */
function clipList(names, max = 16) {
  return names.length <= max
    ? names.join(', ')
    : `${names.slice(0, max).join(', ')} … +${names.length - max} more`
}

/**
 * Print a long list in readable rows.
 * @param {string[]} names - names to print.
 * @param {number} [perLine] - names per row.
 * @returns {string} wrapped lines.
 */
function blockList(names, perLine = 6) {
  const rows = []
  for (let index = 0; index < names.length; index += perLine) {
    rows.push(names.slice(index, index + perLine).join(', '))
  }
  return rows.join('\n')
}

/**
 * Format a compact state view for the human who ran `/tool-gate`.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {ReturnType<typeof normalizeConfig>} config - normalized config.
 * @param {import('@deepseek-ai/dsh-agent/types').Agent} agent - owning agent.
 * @param {object} state - mutable per-session state.
 * @param {{ stateOf: (session: object) => object }} projection - gate projection handle.
 * @returns {string} multi-line status.
 */
function formatStatus(ctx, config, agent, state, projection) {
  const view = ctx.tools.view(agent)
  const known = view.restrictableNames
  const overrides = replayOperations(readOps(projection, agent), known)
  const hidden = effectiveDisabledTools(
    config,
    { preset: state.preset, enabledTools: overrides.enabledTools, disabledTools: overrides.disabledTools },
    known,
  )
  const hiddenPresent = [...hidden].filter(name => known.has(name)).sort()
  const missing = [...hidden].filter(name => !known.has(name)).sort()
  const presetInfo = readPreset(ctx, agent)
  const groups = describeGroups(known, hidden)

  const lines = []
  lines.push(`Tool gate — ${hiddenPresent.length} hidden`
    + `${state.preset === null ? '' : ` · permission preset: ${state.preset}`}`)
  if (presetInfo.presets.length > 0) lines.push(`presets: ${clipList(presetInfo.presets)}`)
  if (hiddenPresent.length > 0) lines.push(`hidden: ${clipList(hiddenPresent)}`)
  if (missing.length > 0) lines.push(`not present in this session: ${clipList(missing)}`)
  if (overrides.enabledTools.size > 0) {
    lines.push(`session enabled: ${clipList([...overrides.enabledTools].sort())}`)
  }
  if (overrides.disabledTools.size > 0) {
    lines.push(`session disabled: ${clipList([...overrides.disabledTools].sort())}`)
  }
  for (const group of groups) {
    lines.push(`- ${group.name}: ${group.state} — ${group.disabledCount}/${group.toolCount} disabled`)
  }
  if (state.error !== undefined) lines.push(`restriction error: ${state.error}`)
  return lines.join('\n')
}

/**
 * Count effective hidden tools that actually exist in this agent's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {ReturnType<typeof normalizeConfig>} config - normalized config.
 * @param {import('@deepseek-ai/dsh-agent/types').Agent} agent - owning agent.
 * @param {object} state - mutable per-session state.
 * @param {{ stateOf: (session: object) => object }} projection - gate projection handle.
 * @returns {number} count of hidden, restrictable tools.
 */
function hiddenCount(ctx, config, agent, state, projection) {
  const known = ctx.tools.view(agent).restrictableNames
  const overrides = replayOperations(readOps(projection, agent), known)
  return [...effectiveDisabledTools(
    config,
    { preset: state.preset, enabledTools: overrides.enabledTools, disabledTools: overrides.disabledTools },
    known,
  )].filter(name => known.has(name)).length
}

/**
 * Execute one `/tool-gate` invocation. This never reaches the model: the
 * command runtime runs the handler against the receiving agent and renders the
 * returned text in the human UI. The command's `command/run` event has already
 * been committed, so the projection includes this operation.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {ReturnType<typeof normalizeConfig>} config - normalized config.
 * @param {Map<object, object>} states - per-agent state map.
 * @param {Map<string, object>} agentsBySession - session-id index.
 * @param {{ stateOf: (session: object) => object }} projection - gate projection handle.
 * @param {{ agent: import('@deepseek-ai/dsh-agent/types').Agent, rawInput: string }} invocation -
 *   the command invocation.
 * @returns {{ kind: 'success' | 'error', text: string }} human-facing outcome.
 */
function runCommand(ctx, config, states, agentsBySession, projection, invocation) {
  const { action, names } = parseGateCommand(invocation.rawInput)
  const agent = invocation.agent
  if (!agent) return { kind: 'error', text: '`/tool-gate` needs an owning session' }

  const state = ensureState(ctx, states, agentsBySession, agent)
  const currentPreset = readPreset(ctx, agent).preset
  if (currentPreset !== state.preset) state.preset = currentPreset

  if (action === 'help' || action === '?' || action === '--help') {
    return { kind: 'success', text: HELP }
  }

  if (action === 'tools' || action === 'available') {
    try {
      const view = ctx.tools.view(agent)
      const known = view.restrictableNames
      const overrides = replayOperations(readOps(projection, agent), known)
      const hidden = effectiveDisabledTools(
        config,
        { preset: state.preset, enabledTools: overrides.enabledTools, disabledTools: overrides.disabledTools },
        known,
      )
      const rows = [...known].sort().map(name => hidden.has(name) ? `${name} (hidden)` : name)
      return {
        kind: 'success',
        text: `Gatable tools (${rows.length}); names are accepted by enable/disable:\n`
          + blockList(rows),
      }
    } catch (error) {
      return { kind: 'error', text: messageOf(error) }
    }
  }

  if (action === 'list' || action === 'status') {
    try {
      applyRestriction(ctx, config, agent, state, projection)
      return { kind: 'success', text: formatStatus(ctx, config, agent, state, projection) }
    } catch (error) {
      return { kind: 'error', text: messageOf(error) }
    }
  }

  if (action === 'reset') {
    try {
      applyRestriction(ctx, config, agent, state, projection)
      const count = hiddenCount(ctx, config, agent, state, projection)
      return {
        kind: 'success',
        text: `${summarizeAction('reset', 0, count, state.preset)}\n`
          + formatStatus(ctx, config, agent, state, projection),
      }
    } catch (error) {
      return { kind: 'error', text: messageOf(error) }
    }
  }

  if (action === 'enable' || action === 'disable') {
    if (names.length === 0) {
      return {
        kind: 'error',
        text: `\`/tool-gate ${action}\` needs at least one auto group or tool name. ${HELP}`,
      }
    }
    let selectors
    try {
      selectors = resolveSelectors(names, ctx.tools.view(agent).restrictableNames)
    } catch (error) {
      return { kind: 'error', text: messageOf(error) }
    }
    try {
      applyRestriction(ctx, config, agent, state, projection)
      const count = hiddenCount(ctx, config, agent, state, projection)
      const groupName = selectors.groups.length === 1 && selectors.tools.length === 0
        ? selectors.groups[0]
        : undefined
      return {
        kind: 'success',
        text: `${summarizeAction(action, selectors.targets.size, count, state.preset, groupName)}\n`
          + formatStatus(ctx, config, agent, state, projection),
      }
    } catch (error) {
      return { kind: 'error', text: messageOf(error) }
    }
  }

  return {
    kind: 'error',
    text: `unknown action "${action}". ${HELP}`,
  }
}

/**
 * Register the gate projection and human command, apply configured defaults to
 * every live agent, and follow newly created or resumed agents.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {unknown} rawConfig - Loader-supplied plugin config.
 * @returns {Promise<() => void>} plugin cleanup.
 */
export async function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const states = new Map()
  const agentsBySession = new Map()
  const disposers = []

  // Host-only projection: durable per-session operations reconstructed from
  // committed `command/run` events on resume. It is checkpointed like any other
  // session projection and carries no client view.
  const projection = await ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateSchema: PROJECTION_SCHEMA,
    stateVersion: PROJECTION_VERSION,
    init: () => ({ ops: [] }),
    apply: (state, event) => applyGateCommandEvent(state, event),
  })

  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: 'dsh-tool-gate',
      name: COMMAND_NAME,
      description: COMMAND_DESCRIPTION,
      input: { hint: INPUT_HINT },
      handler: invocation => runCommand(ctx, config, states, agentsBySession, projection, invocation),
    })
  })

  disposers.push(ctx.on('agent/created', ({ agent }) => {
    const state = ensureState(ctx, states, agentsBySession, agent)
    applyRestriction(ctx, config, agent, state, projection)
  }))

  disposers.push(ctx.on('agent/disposed', ({ agent }) => {
    const state = states.get(agent)
    if (state !== undefined) {
      try {
        state.restriction?.()
      } catch {
        // The agent context unwinds on disposal; a failed manual lift is moot.
      }
      state.restriction = undefined
      states.delete(agent)
    }
    agentsBySession.delete(agent.session.id)
  }))

  disposers.push(ctx.on('session/event', (session, event) => {
    const type = event?.type
    if (type !== 'permission/preset' && type !== 'sandbox/mode' && type !== 'approval/policy') return
    const entry = agentsBySession.get(session.id)
    if (entry === undefined) return
    const { agent, state } = entry

    if (type === 'permission/preset') {
      const preset = typeof event.data?.preset === 'string' ? event.data.preset : null
      if (preset === state.preset) return
      state.preset = preset
      applyRestriction(ctx, config, agent, state, projection)
      return
    }

    // A direct knob change can move the effective preset to a derived one.
    // Re-read after listeners settle so the permission projection is current.
    queueMicrotask(() => {
      if (!states.has(agent)) return
      const preset = readPreset(ctx, agent).preset
      if (preset === state.preset) return
      state.preset = preset
      applyRestriction(ctx, config, agent, state, projection)
    })
  }))

  // A tool registered after activation (for example by a preset loading later)
  // becomes restrictable; retry names that were not present yet.
  disposers.push(ctx.on('tools/change', () => {
    for (const [agent, state] of states) {
      if (state.applying) continue
      applyRestriction(ctx, config, agent, state, projection)
    }
  }))

  for (const agent of ctx.agents.list()) {
    const state = ensureState(ctx, states, agentsBySession, agent)
    applyRestriction(ctx, config, agent, state, projection)
  }

  return () => {
    for (const state of states.values()) {
      try {
        state.restriction?.()
      } catch {
        // Best-effort cleanup; the plugin context unwinds registrations too.
      }
      state.restriction = undefined
    }
    states.clear()
    agentsBySession.clear()
    for (const dispose of disposers.reverse()) dispose()
  }
}
