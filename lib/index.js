/**
 * dsh-tool-gate — a per-session, model-facing tool that decides which tool
 * capabilities an agent may call.
 *
 * The gate never unloads plugin packages. It applies `ctx.tools.restrict()` on
 * each agent's scoped context, which is the Harness mechanism for hiding
 * inherited tools from one agent while keeping schema presentation, lookup and
 * execution aligned. Restrictions are re-applied when the session's permission
 * preset changes, so a preset such as `custom-preset` can enable configured
 * plugins over the profile defaults.
 *
 * @module dsh-tool-gate
 */

import {
  ACTIONS,
  GATE_TOOL_NAME,
  applyToggle,
  describeGroups,
  effectiveDisabledTools,
  normalizeConfig,
  resolveSelectors,
  summarizeAction,
} from './gate.js'

/** Cordis services this plugin reads. */
export const inject = ['tools', 'agents']

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: [...ACTIONS],
      description: 'list: report groups and hidden tools. enable/disable: change this session. reset: drop this session\'s overrides.',
    },
    names: {
      type: 'array',
      items: { type: 'string' },
      description: 'Plugin group names from `list`, or individual tool names. Required for enable and disable.',
    },
    verbose: {
      type: 'boolean',
      description: 'Include every selectable tool name in the result. Defaults to false.',
    },
  },
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'action',
    'summary',
    'preset',
    'presets',
    'defaults',
    'sessionEnabled',
    'sessionDisabled',
    'disabledTools',
    'missingTools',
    'groups',
    'visibleCount',
  ],
  properties: {
    action: { type: 'string', enum: [...ACTIONS] },
    summary: { type: 'string' },
    preset: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    presets: { type: 'array', items: { type: 'string' } },
    defaults: { type: 'array', items: { type: 'string' } },
    sessionEnabled: { type: 'array', items: { type: 'string' } },
    sessionDisabled: { type: 'array', items: { type: 'string' } },
    disabledTools: { type: 'array', items: { type: 'string' } },
    missingTools: { type: 'array', items: { type: 'string' } },
    groups: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'title', 'state', 'toolCount', 'disabledCount'],
        properties: {
          name: { type: 'string' },
          title: { type: 'string' },
          state: { type: 'string', enum: ['on', 'off', 'partial', 'unavailable'] },
          toolCount: { type: 'integer' },
          disabledCount: { type: 'integer' },
        },
      },
    },
    visibleCount: { type: 'integer' },
    tools: { type: 'array', items: { type: 'string' } },
    error: { type: 'string' },
  },
}

const DESCRIPTION = [
  'Toggle which plugin capabilities this session\'s agent can call.',
  'Tools are hidden per session, not uninstalled from the profile.',
  '`list` reports configured plugin groups, hidden tools and the current permission preset.',
  '`disable` hides the named plugin groups or individual tools from this session;',
  '`enable` makes them callable again, overriding the profile defaults and the selected permission preset;',
  '`reset` drops this session\'s overrides.',
  'Tools disabled by default are set in the tool gate plugin config, and a permission preset such as `custom-preset`',
  'can enable configured plugins over those defaults.',
  'This gate tool always stays available.',
].join(' ')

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
 * @param {unknown} error - thrown value.
 * @returns {string} a model-facing message.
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
 * @param {ReturnType<typeof normalizeConfig>} config - normalized config.
 * @returns {object} mutable state.
 */
function ensureState(ctx, states, agentsBySession, agent, config) {
  let state = states.get(agent)
  if (state !== undefined) return state

  const preset = readPreset(ctx, agent).preset
  state = {
    preset,
    enabledTools: new Set(),
    disabledTools: new Set(),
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
 * @returns {void}
 */
function applyRestriction(ctx, config, agent, state) {
  let view
  try {
    view = ctx.tools.view(agent)
  } catch (error) {
    state.error = messageOf(error)
    return
  }

  const known = view.restrictableNames
  const desired = effectiveDisabledTools(config, state)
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
    // Leave appliedKey unset so the next tools/change or call retries.
    state.appliedKey = undefined
    state.restriction = undefined
    state.error = messageOf(error)
  } finally {
    state.applying = false
  }
}

/**
 * Build the canonical tool result.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {ReturnType<typeof normalizeConfig>} config - normalized config.
 * @param {import('@deepseek-ai/dsh-agent/types').Agent} agent - owning agent.
 * @param {object} state - mutable per-session state.
 * @param {string} action - executed action.
 * @param {{ groups: string[], tools: string[], targets: Set<string> } | undefined} selectors - resolved selectors.
 * @param {boolean} verbose - include every selectable tool name.
 * @returns {object} canonical value matching {@link OUTPUT_SCHEMA}.
 */
function buildReport(ctx, config, agent, state, action, selectors, verbose) {
  const view = ctx.tools.view(agent)
  const known = view.restrictableNames
  const hidden = effectiveDisabledTools(config, state)
  const hiddenPresent = [...hidden].filter(name => known.has(name)).sort()
  const missing = [...hidden].filter(name => !known.has(name)).sort()
  const presetInfo = readPreset(ctx, agent)
  const groups = describeGroups(config, hidden, known)
  const selectorsGroup = selectors !== undefined && selectors.groups.length === 1 && selectors.tools.length === 0
    ? config.groups.get(selectors.groups[0])
    : undefined
  const changed = selectors === undefined
    ? []
    : [...selectors.targets].filter(name => known.has(name)).sort()

  const progress = state.error === undefined
    ? ''
    : ` Restricting tools failed: ${state.error}`
  const summary = summarizeAction(
    action,
    changed.length,
    hiddenPresent.length,
    state.preset,
    selectorsGroup?.title,
  ) + progress

  const value = {
    action,
    summary,
    preset: state.preset,
    presets: presetInfo.presets,
    defaults: config.disabledByDefault,
    sessionEnabled: [...state.enabledTools].sort(),
    sessionDisabled: [...state.disabledTools].sort(),
    disabledTools: hiddenPresent,
    missingTools: missing,
    groups,
    visibleCount: view.visible.size,
  }
  if (verbose) value.tools = [...known].sort()
  if (state.error !== undefined) value.error = state.error
  return value
}

/**
 * Create the model-facing tool definition.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {ReturnType<typeof normalizeConfig>} config - normalized config.
 * @param {Map<object, object>} states - per-agent state map.
 * @param {Map<string, object>} agentsBySession - session-id index for event routing.
 * @returns {object} tool definition registered on the global tools registry.
 */
function createTool(ctx, config, states, agentsBySession) {
  return {
    name: GATE_TOOL_NAME,
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => {
        const list = (names) => names.length <= 16
          ? names.join(', ')
          : `${names.slice(0, 16).join(', ')} … +${names.length - 16} more`
        const lines = [value.summary, `preset: ${value.preset === null ? '(none)' : value.preset}`]
        if (value.presets.length > 0) lines.push(`presets: ${list(value.presets)}`)
        if (value.disabledTools.length > 0) lines.push(`hidden: ${list(value.disabledTools)}`)
        if (value.missingTools.length > 0) lines.push(`not present in this session: ${list(value.missingTools)}`)
        if (value.sessionEnabled.length > 0) lines.push(`session enabled: ${list(value.sessionEnabled)}`)
        if (value.sessionDisabled.length > 0) lines.push(`session disabled: ${list(value.sessionDisabled)}`)
        for (const group of value.groups) {
          lines.push(`- ${group.name} (${group.title}): ${group.state} — ${group.disabledCount}/${group.toolCount} disabled`)
        }
        if (Array.isArray(value.tools) && value.tools.length > 0) lines.push(`tools: ${list(value.tools)}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const action = typeof args?.action === 'string' ? args.action : ''
      if (!ACTIONS.includes(action)) {
        throw new Error(`action must be one of ${ACTIONS.join(', ')}`)
      }
      const verbose = args?.verbose === true
      const names = Array.isArray(args?.names) ? args.names : []
      if ((action === 'enable' || action === 'disable') && names.length === 0) {
        throw new Error(`action "${action}" requires a non-empty names array`)
      }

      const agent = exec.agent
      if (!agent) throw new Error(`${GATE_TOOL_NAME} requires an owning agent session`)

      const state = ensureState(ctx, states, agentsBySession, agent, config)

      // The permission projection is the authority between steps: a mid-session
      // `/permission` switch may have happened while the agent was idle.
      const currentPreset = readPreset(ctx, agent).preset
      if (currentPreset !== state.preset) state.preset = currentPreset

      let selectors
      if (action === 'enable' || action === 'disable') {
        const view = ctx.tools.view(agent)
        selectors = resolveSelectors(config, names, view.restrictableNames)
        applyToggle(state, selectors.targets, action === 'enable')
      } else if (action === 'reset') {
        state.enabledTools.clear()
        state.disabledTools.clear()
      }

      applyRestriction(ctx, config, agent, state)
      return buildReport(ctx, config, agent, state, action, selectors, verbose)
    },
  }
}

/**
 * Register the gate tool, apply configured defaults to every live agent, and
 * follow newly created or resumed agents.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {unknown} rawConfig - Loader-supplied plugin config.
 * @returns {() => void} plugin cleanup.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const states = new Map()
  const agentsBySession = new Map()
  const disposers = []

  disposers.push(ctx.tools.register(createTool(ctx, config, states, agentsBySession)))

  disposers.push(ctx.on('agent/created', ({ agent }) => {
    const state = ensureState(ctx, states, agentsBySession, agent, config)
    applyRestriction(ctx, config, agent, state)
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
      applyRestriction(ctx, config, agent, state)
      return
    }

    // A direct knob change can move the effective preset to a derived one.
    // Re-read after listeners settle so the permission projection is current.
    queueMicrotask(() => {
      if (!states.has(agent)) return
      const preset = readPreset(ctx, agent).preset
      if (preset === state.preset) return
      state.preset = preset
      applyRestriction(ctx, config, agent, state)
    })
  }))

  // A tool registered after activation (for example by a preset loading later)
  // becomes restrictable; retry names that were not present yet.
  disposers.push(ctx.on('tools/change', () => {
    for (const [agent, state] of states) {
      if (state.applying) continue
      applyRestriction(ctx, config, agent, state)
    }
  }))

  for (const agent of ctx.agents.list()) {
    const state = ensureState(ctx, states, agentsBySession, agent, config)
    applyRestriction(ctx, config, agent, state)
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
