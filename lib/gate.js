/**
 * Pure configuration and state logic for the tool gate.
 *
 * Keeping this module free of Cordis imports makes the policy (defaults,
 * automatic namespace groups, permission-preset exceptions, per-session
 * overrides) testable with plain node, without booting a Harness process.
 *
 * Groups are derived from the current tool names, not configured by hand:
 * an MCP tool groups by its server (`mcp:cua-driver`), and other tools group by
 * the longest `_`-delimited namespace shared with another tool (`web`,
 * `global_todo`). A tool without such a namespace simply stays individual.
 *
 * @module dsh-tool-gate/gate
 */

/**
 * Return trimmed, de-duplicated, non-empty strings from an arbitrary value.
 * @param {unknown} value - candidate string array from configuration or a call.
 * @returns {string[]} normalized strings in first-seen order.
 */
export function uniqueStrings(value) {
  if (!Array.isArray(value)) return []
  const result = []
  const seen = new Set()
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

/**
 * @typedef {{ enable: string[], disable: string[] }} PresetOverride
 * @typedef {{
 *   disabledByDefault: string[],
 *   presetOverrides: Map<string, PresetOverride>,
 * }} GateConfig
 */

/**
 * Normalize the plugin row's raw configuration.
 * @param {unknown} raw - the Loader-supplied plugin config.
 * @returns {GateConfig} a config safe to query repeatedly.
 */
export function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}

  const presetOverrides = new Map()
  const rawPresets = source.permissionPresets
  if (rawPresets !== null && typeof rawPresets === 'object' && !Array.isArray(rawPresets)) {
    for (const [rawName, rawSpec] of Object.entries(rawPresets)) {
      const name = rawName.trim()
      if (name === '') continue
      const spec = rawSpec !== null && typeof rawSpec === 'object' && !Array.isArray(rawSpec) ? rawSpec : {}
      presetOverrides.set(name, {
        enable: uniqueStrings(spec.enable),
        disable: uniqueStrings(spec.disable),
      })
    }
  }

  return {
    disabledByDefault: uniqueStrings(source.disabledByDefault),
    presetOverrides,
  }
}

/**
 * Parse one `/tool-gate` command input.
 * @param {unknown} raw - raw input after the command name.
 * @returns {{ action: string, names: string[] }} normalized action and names.
 */
export function parseGateCommand(raw) {
  const tokens = typeof raw === 'string'
    ? raw.trim().split(/[\s,]+/u).filter(Boolean)
    : []
  const action = (tokens.shift() ?? 'list').toLowerCase()
  return { action, names: tokens }
}

/**
 * Fold one committed session event into the gate projection. Only user
 * `command/run` events named `tool-gate` change it; all other events return
 * the same state reference. This is the durable record of per-session toggles.
 * @param {{ ops: Array<{ action: 'enable' | 'disable', names: string[] }> }} state - current projection state.
 * @param {{ type?: string, data?: { name?: string, args?: string } }} event - one session event.
 * @returns {object} the same state, or the new operation list.
 */
export function applyGateCommandEvent(state, event) {
  if (event?.type === 'command/done' && event.data?.kind === 'error') {
    // A failed command must not become a durable override. The run event is
    // committed before the handler, so drop exactly that pending operation.
    const commandId = event.data.commandId
    const ops = state.ops.filter(operation => operation.commandId !== commandId)
    return ops.length === state.ops.length ? state : { ops }
  }
  if (event?.type !== 'command/run' || event.data?.name !== 'tool-gate') return state
  const { action, names } = parseGateCommand(event.data.args)
  if (action === 'reset') return state.ops.length === 0 ? state : { ops: [] }
  if ((action !== 'enable' && action !== 'disable') || names.length === 0) return state
  return { ops: [...state.ops, { commandId: event.data.commandId, action, names }] }
}

/**
 * Derive convenience groups from tool-name namespaces. The Harness tool registry
 * does not expose which plugin registered a tool, so this is a namespace
 * approximation: MCP tools group by server, and other tools group by the
 * shared namespace of their first `_` segment. One bucket never nests, so a
 * named group covers its whole bucket. Exact individual tool names always
 * remain usable.
 * @param {Iterable<string>} toolNames - currently restrictable tool names.
 * @returns {Map<string, Set<string>>} group name → sorted tool names.
 */
export function deriveAutoGroups(toolNames) {
  const names = [...new Set(toolNames)].sort()
  const groups = new Map()
  const buckets = new Map()

  const add = (group, tools) => {
    groups.set(group, new Set([...tools].sort()))
  }

  for (const name of names) {
    if (name.startsWith('mcp__')) {
      const rest = name.slice('mcp__'.length)
      const separator = rest.indexOf('__')
      const server = separator === -1 ? rest : rest.slice(0, separator)
      if (server !== '') {
        const group = `mcp:${server}`
        const tools = buckets.get(group) ?? []
        tools.push(name)
        buckets.set(group, tools)
      }
      continue
    }
    const separator = name.indexOf('_')
    if (separator <= 0) continue
    const bucket = name.slice(0, separator)
    const tools = buckets.get(bucket) ?? []
    tools.push(name)
    buckets.set(bucket, tools)
  }

  for (const [bucket, tools] of buckets) {
    if (bucket.startsWith('mcp:')) {
      add(bucket, tools)
      continue
    }
    if (tools.length < 2) continue
    // One stable group per bucket: shorten the name to the longest common
    // prefix of the bucket's tools, dropping the separator.
    let prefix = tools[0]
    for (const tool of tools.slice(1)) {
      let index = 0
      while (index < prefix.length && index < tool.length && prefix[index] === tool[index]) index++
      prefix = prefix.slice(0, index)
    }
    prefix = prefix.replace(/_+$/u, '')
    if (prefix === '') continue
    // An exact tool of the same name wins in every selector, so a colliding
    // group would be unreachable; leave that bucket individual instead.
    if (names.includes(prefix)) continue
    add(prefix, tools)
  }

  return new Map(
    [...groups].sort(([left], [right]) => left.localeCompare(right)),
  )
}

/**
 * Expand configured selectors to tool names. An exact tool name wins over a
 * same-named auto group; a group expands to its tools; anything else is kept
 * as-is so missing configuration can be reported rather than silently dropped.
 * @param {string[]} names - group names and/or tool names.
 * @param {Set<string>} knownTools - restrictable tool names for this agent.
 * @returns {Set<string>} expanded tool names.
 */
export function expandNames(names, knownTools) {
  const groups = deriveAutoGroups(knownTools)
  const result = new Set()
  for (const name of uniqueStrings(names)) {
    const group = groups.get(name)
    if (group !== undefined && !knownTools.has(name)) {
      for (const tool of group) result.add(tool)
      continue
    }
    result.add(name)
  }
  return result
}

/**
 * Tools hidden before this session's own overrides are considered: the
 * configured defaults, then the selected permission preset's `enable` and
 * `disable` lists (in that order, so `enable` overrides the defaults).
 * @param {GateConfig} config - normalized plugin config.
 * @param {string | null} preset - the session's current permission preset.
 * @param {Set<string>} knownTools - restrictable tool names for this agent.
 * @returns {Set<string>} tool names hidden by defaults and preset exceptions.
 */
export function baseDisabledTools(config, preset, knownTools) {
  const disabled = expandNames(config.disabledByDefault, knownTools)
  const override = preset === null ? undefined : config.presetOverrides.get(preset)
  if (override === undefined) return disabled
  for (const tool of expandNames(override.enable, knownTools)) disabled.delete(tool)
  for (const tool of expandNames(override.disable, knownTools)) disabled.add(tool)
  return disabled
}

/**
 * Effective hidden tool names: defaults and preset exceptions, overridden by
 * this session's explicit enable/disable calls.
 * @param {GateConfig} config - normalized plugin config.
 * @param {{ preset: string | null, enabledTools: Set<string>, disabledTools: Set<string> }} state -
 *   mutable per-session state.
 * @param {Set<string>} knownTools - restrictable tool names for this agent.
 * @returns {Set<string>} effective hidden tool names.
 */
export function effectiveDisabledTools(config, state, knownTools) {
  const disabled = baseDisabledTools(config, state.preset, knownTools)
  for (const tool of state.enabledTools) disabled.delete(tool)
  for (const tool of state.disabledTools) disabled.add(tool)
  return disabled
}

/**
 * Resolve command-supplied selector names to a set of tool names.
 * @param {string[]} names - auto-group names and/or tool names.
 * @param {Set<string>} knownTools - restrictable tool names for this agent.
 * @returns {{ groups: string[], tools: string[], targets: Set<string> }} resolved selectors.
 * @throws {Error} when a name is neither an auto group nor a restrictable tool.
 */
export function resolveSelectors(names, knownTools) {
  const groups = deriveAutoGroups(knownTools)
  const selectedGroups = []
  const selectedTools = []
  const targets = new Set()
  const unknown = []

  for (const name of uniqueStrings(names)) {
    if (knownTools.has(name)) {
      selectedTools.push(name)
      targets.add(name)
      continue
    }
    const group = groups.get(name)
    if (group !== undefined) {
      selectedGroups.push(name)
      for (const tool of group) targets.add(tool)
      continue
    }
    unknown.push(name)
  }

  if (unknown.length > 0) {
    throw new Error(
      `unknown tool or auto group ${unknown.map(name => `"${name}"`).join(', ')}; `
      + 'run `/tool-gate tools` to see available names',
    )
  }

  return { groups: selectedGroups, tools: selectedTools, targets }
}

/**
 * Replay durable `/tool-gate` operations against the current tool set. Unknown
 * names are ignored so a command written before a tool existed cannot break a
 * later resume.
 * @param {Array<{ action: string, names: string[] }>} operations - folded operations, oldest first.
 * @param {Set<string>} knownTools - restrictable tool names for this agent.
 * @returns {{ enabledTools: Set<string>, disabledTools: Set<string> }} session overrides.
 */
export function replayOperations(operations, knownTools) {
  const groups = deriveAutoGroups(knownTools)
  const enabledTools = new Set()
  const disabledTools = new Set()
  if (!Array.isArray(operations)) return { enabledTools, disabledTools }
  for (const operation of operations) {
    if (operation === null || typeof operation !== 'object' || !Array.isArray(operation.names)) continue
    if (operation.action !== 'enable' && operation.action !== 'disable') continue
    const targets = new Set()
    for (const name of uniqueStrings(operation.names)) {
      if (knownTools.has(name)) {
        targets.add(name)
        continue
      }
      const group = groups.get(name)
      if (group !== undefined) for (const tool of group) targets.add(tool)
    }
    for (const tool of targets) {
      if (operation.action === 'enable') {
        enabledTools.add(tool)
        disabledTools.delete(tool)
      } else {
        disabledTools.add(tool)
        enabledTools.delete(tool)
      }
    }
  }
  return { enabledTools, disabledTools }
}

/**
 * Describe each auto group relative to the effective hidden set.
 * @param {Set<string>} knownTools - restrictable tool names for this agent.
 * @param {Set<string>} hidden - effective hidden tool names.
 * @returns {Array<{ name: string, state: string, toolCount: number, disabledCount: number }>} group rows.
 */
export function describeGroups(knownTools, hidden) {
  const result = []
  for (const [name, tools] of deriveAutoGroups(knownTools)) {
    const present = [...tools].filter(tool => knownTools.has(tool))
    const disabledCount = present.filter(tool => hidden.has(tool)).length
    const state = present.length === 0
      ? 'unavailable'
      : disabledCount === 0
        ? 'on'
        : disabledCount === present.length
          ? 'off'
          : 'partial'
    result.push({
      name,
      state,
      toolCount: present.length,
      disabledCount,
    })
  }
  return result
}

/**
 * Build a short human-readable summary for one gate action.
 * @param {string} action - the executed command action.
 * @param {number} changedCount - tools affected by an enable/disable call.
 * @param {number} hiddenCount - tools hidden after the action.
 * @param {string | null} preset - current permission preset.
 * @param {string | undefined} groupName - the single affected auto group, when applicable.
 * @returns {string} one-sentence summary.
 */
export function summarizeAction(action, changedCount, hiddenCount, preset, groupName) {
  const presetLabel = preset === null ? 'no permission preset' : `permission preset "${preset}"`
  const noun = (count) => `${count} tool${count === 1 ? '' : 's'}`
  const scope = groupName === undefined ? '' : ` (${groupName})`
  if (action === 'enable') {
    return `Enabled ${noun(changedCount)} for this session${scope}; ${noun(hiddenCount)} still hidden.`
  }
  if (action === 'disable') {
    return `Disabled ${noun(changedCount)} for this session${scope}; ${noun(hiddenCount)} hidden.`
  }
  if (action === 'reset') {
    return `Reset this session's overrides; ${noun(hiddenCount)} hidden by defaults and ${presetLabel}.`
  }
  return `${noun(hiddenCount)} hidden by defaults and ${presetLabel}.`
}
