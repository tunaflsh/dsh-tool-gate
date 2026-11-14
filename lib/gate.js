/**
 * Pure configuration and state logic for the tool gate.
 *
 * Keeping this module free of Cordis imports makes the policy (defaults,
 * plugin groups, permission-preset exceptions, per-session overrides) testable
 * with plain node, without booting a Harness process.
 *
 * @module dsh-tool-gate/gate
 */

/** Model-facing tool name. Always kept visible by the gate. */
export const GATE_TOOL_NAME = 'tool_gate'

/** Actions accepted by the model-facing tool. */
export const ACTIONS = Object.freeze(['list', 'enable', 'disable', 'reset'])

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
 * @typedef {{ tools: string[], title: string, description?: string }} PluginGroup
 * @typedef {{ enable: string[], disable: string[] }} PresetOverride
 * @typedef {{
 *   disabledByDefault: string[],
 *   groups: Map<string, PluginGroup>,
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

  const groups = new Map()
  const rawGroups = source.plugins
  if (rawGroups !== null && typeof rawGroups === 'object' && !Array.isArray(rawGroups)) {
    for (const [rawName, rawSpec] of Object.entries(rawGroups)) {
      const name = rawName.trim()
      if (name === '') continue
      const spec = rawSpec !== null && typeof rawSpec === 'object' && !Array.isArray(rawSpec) ? rawSpec : {}
      const title = typeof spec.title === 'string' && spec.title.trim() !== '' ? spec.title.trim() : name
      const description = typeof spec.description === 'string' && spec.description.trim() !== ''
        ? spec.description.trim()
        : undefined
      groups.set(name, {
        tools: uniqueStrings(spec.tools),
        title,
        ...(description === undefined ? {} : { description }),
      })
    }
  }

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
    groups,
    presetOverrides,
  }
}

/**
 * Expand plugin group names to the tool names they contain. A name that is not
 * a configured group is treated as a bare tool name.
 * @param {GateConfig} config - normalized plugin config.
 * @param {string[]} names - group names and/or tool names.
 * @returns {Set<string>} expanded tool names.
 */
export function expandNames(config, names) {
  const result = new Set()
  for (const name of uniqueStrings(names)) {
    const group = config.groups.get(name)
    if (group === undefined) {
      result.add(name)
      continue
    }
    for (const tool of group.tools) result.add(tool)
  }
  return result
}

/**
 * Tools hidden before this session's own overrides are considered: the
 * configured defaults, then the selected permission preset's `enable` and
 * `disable` lists (in that order, so `enable` overrides the defaults).
 * @param {GateConfig} config - normalized plugin config.
 * @param {string | null} preset - the session's current permission preset.
 * @returns {Set<string>} tool names hidden by defaults and preset exceptions.
 */
export function baseDisabledTools(config, preset) {
  const disabled = expandNames(config, config.disabledByDefault)
  const override = preset === null ? undefined : config.presetOverrides.get(preset)
  if (override === undefined) return disabled
  for (const tool of expandNames(config, override.enable)) disabled.delete(tool)
  for (const tool of expandNames(config, override.disable)) disabled.add(tool)
  return disabled
}

/**
 * Effective hidden tool names: defaults and preset exceptions, overridden by
 * this session's explicit enable/disable calls.
 * @param {GateConfig} config - normalized plugin config.
 * @param {{ preset: string | null, enabledTools: Set<string>, disabledTools: Set<string> }} state -
 *   mutable per-session state.
 * @returns {Set<string>} effective hidden tool names, without the gate itself.
 */
export function effectiveDisabledTools(config, state) {
  const disabled = baseDisabledTools(config, state.preset)
  for (const tool of state.enabledTools) disabled.delete(tool)
  for (const tool of state.disabledTools) disabled.add(tool)
  disabled.delete(GATE_TOOL_NAME)
  return disabled
}

/**
 * Resolve model-supplied selector names to a set of tool names.
 * @param {GateConfig} config - normalized plugin config.
 * @param {string[]} names - plugin group names and/or tool names.
 * @param {Set<string>} restrictableNames - tool names this agent can restrict.
 * @returns {{ groups: string[], tools: string[], targets: Set<string> }} resolved selectors.
 * @throws {Error} when a name is neither a group nor a restrictable tool.
 */
export function resolveSelectors(config, names, restrictableNames) {
  const groups = []
  const tools = []
  const targets = new Set()
  const unknown = []

  for (const name of uniqueStrings(names)) {
    if (name === GATE_TOOL_NAME) {
      throw new Error(`${GATE_TOOL_NAME} is always available and cannot be toggled`)
    }
    const group = config.groups.get(name)
    if (group !== undefined) {
      groups.push(name)
      for (const tool of group.tools) targets.add(tool)
      continue
    }
    if (restrictableNames.has(name)) {
      tools.push(name)
      targets.add(name)
      continue
    }
    unknown.push(name)
  }

  if (unknown.length > 0) {
    throw new Error(
      `unknown plugin group or tool ${unknown.map(name => `"${name}"`).join(', ')}; `
      + 'use action "list" to see the configured groups and this session\'s tools',
    )
  }

  return { groups, tools, targets }
}

/**
 * Apply a resolved selector to the session's explicit overrides. The two sets
 * stay disjoint so the later call always wins for each tool.
 * @param {{ enabledTools: Set<string>, disabledTools: Set<string> }} state - mutable session state.
 * @param {Set<string>} targets - expanded tool names.
 * @param {boolean} enabled - true to enable, false to disable.
 * @returns {void}
 */
export function applyToggle(state, targets, enabled) {
  for (const tool of targets) {
    if (enabled) {
      state.enabledTools.add(tool)
      state.disabledTools.delete(tool)
    } else {
      state.disabledTools.add(tool)
      state.enabledTools.delete(tool)
    }
  }
}

/**
 * Describe each configured plugin group relative to the effective hidden set.
 * @param {GateConfig} config - normalized plugin config.
 * @param {Set<string>} hidden - effective hidden tool names.
 * @param {Set<string>} knownTools - tools present in this agent's inherited scope.
 * @returns {Array<{ name: string, title: string, state: string, toolCount: number, disabledCount: number }>} group rows.
 */
export function describeGroups(config, hidden, knownTools) {
  const result = []
  for (const [name, group] of config.groups) {
    const present = group.tools.filter(tool => knownTools.has(tool))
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
      title: group.title,
      state,
      toolCount: present.length,
      disabledCount,
    })
  }
  return result
}

/**
 * Build a short human-readable summary for one gate action.
 * @param {string} action - the executed action.
 * @param {number} changedCount - tools affected by an enable/disable call.
 * @param {number} hiddenCount - tools hidden after the action.
 * @param {string | null} preset - current permission preset.
 * @param {string | undefined} groupTitle - the single affected group's title, when applicable.
 * @returns {string} one-sentence summary.
 */
export function summarizeAction(action, changedCount, hiddenCount, preset, groupTitle) {
  const presetLabel = preset === null ? 'no permission preset' : `permission preset "${preset}"`
  const noun = (count) => `${count} tool${count === 1 ? '' : 's'}`
  const scope = groupTitle === undefined ? '' : ` (${groupTitle})`
  if (action === 'enable') {
    return `Enabled ${noun(changedCount)} for this session${scope}; ${noun(hiddenCount)} still hidden.`
  }
  if (action === 'disable') {
    return `Disabled ${noun(changedCount)} for this session${scope}; ${noun(hiddenCount)} hidden.`
  }
  if (action === 'reset') {
    return `Reset this session's tool overrides; ${noun(hiddenCount)} hidden by defaults and ${presetLabel}.`
  }
  return `${noun(hiddenCount)} hidden by defaults and ${presetLabel}; `
    + 'use action "disable" or "enable" with a group or tool name to change this session.'
}
