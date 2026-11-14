import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  applyGateCommandEvent,
  baseDisabledTools,
  deriveAutoGroups,
  describeGroups,
  effectiveDisabledTools,
  expandNames,
  normalizeConfig,
  parseGateCommand,
  replayOperations,
  resolveSelectors,
  summarizeAction,
} from '../lib/gate.js'

const KNOWN = new Set([
  'web_search',
  'web_fetch',
  'global_todo_add',
  'global_todo_list',
  'global_todo_capture',
  'mcp__cua-driver__click',
  'mcp__cua-driver__get_screen_size',
  'mcp__other__only',
  'read',
  'bash',
  'todo_write',
])

const config = normalizeConfig({
  disabledByDefault: ['web', 'global_todo_add'],
  permissionPresets: {
    'custom-preset': { enable: ['web'], disable: ['mcp:other'] },
  },
})

const state = () => ({
  preset: null,
  enabledTools: new Set(),
  disabledTools: new Set(),
})

test('normalizeConfig keeps only user-supplied lists', () => {
  assert.deepEqual(config.disabledByDefault, ['web', 'global_todo_add'])
  assert.deepEqual([...config.presetOverrides.keys()], ['custom-preset'])
  assert.deepEqual(config.presetOverrides.get('custom-preset').enable, ['web'])
  assert.deepEqual(config.presetOverrides.get('custom-preset').disable, ['mcp:other'])
})

test('normalizeConfig tolerates missing and malformed fields', () => {
  for (const raw of [undefined, null, [], 'text', 42]) {
    const normalized = normalizeConfig(raw)
    assert.deepEqual(normalized.disabledByDefault, [])
    assert.equal(normalized.presetOverrides.size, 0)
  }
})

test('deriveAutoGroups groups shared namespaces and MCP servers', () => {
  const groups = deriveAutoGroups(KNOWN)
  assert.deepEqual([...groups.keys()], ['global_todo', 'mcp:cua-driver', 'mcp:other', 'web'])
  assert.deepEqual([...groups.get('web')], ['web_fetch', 'web_search'])
  assert.deepEqual([...groups.get('global_todo')], ['global_todo_add', 'global_todo_capture', 'global_todo_list'])
  assert.deepEqual([...groups.get('mcp:cua-driver')], ['mcp__cua-driver__click', 'mcp__cua-driver__get_screen_size'])
  // A single MCP server tool still forms a server group; single-tool
  // non-MCP prefixes do not.
  assert.deepEqual([...groups.get('mcp:other')], ['mcp__other__only'])
  assert.equal(groups.has('todo'), false)
  assert.equal(groups.has('read'), false)
})

test('one namespace bucket becomes one group, without nested fragments', () => {
  const groups = deriveAutoGroups(['nb_add_cell', 'nb_edit_cell', 'nb_kernel_list', 'nb_kernel_restart'])
  assert.deepEqual([...groups.keys()], ['nb'])
  assert.equal(groups.get('nb').size, 4)
})

test('a real tool name shadows a same-named auto group', () => {
  // `read` is a tool, so the `read_*` bucket cannot also use `read`.
  const groups = deriveAutoGroups(['read', 'read_image', 'read_mcp_resource'])
  assert.equal(groups.has('read'), false)
})

test('expandNames expands auto groups and keeps individual tools', () => {
  assert.deepEqual(
    [...expandNames(['web', 'bash', 'mcp:cua-driver', 'nope'], KNOWN)].sort(),
    ['bash', 'mcp__cua-driver__click', 'mcp__cua-driver__get_screen_size', 'nope', 'web_fetch', 'web_search'],
  )
})

test('baseDisabledTools starts from the profile defaults', () => {
  assert.deepEqual(
    [...baseDisabledTools(config, null, KNOWN)].sort(),
    ['global_todo_add', 'web_fetch', 'web_search'],
  )
})

test('a permission preset enables and disables over the defaults', () => {
  assert.deepEqual(
    [...baseDisabledTools(config, 'custom-preset', KNOWN)].sort(),
    ['global_todo_add', 'mcp__other__only'],
  )
})

test('durable operations replay in order, with the latest action winning', () => {
  const operations = [
    { action: 'enable', names: ['global_todo_add'] },
    { action: 'disable', names: ['web_search'] },
    { action: 'enable', names: ['mcp:other'] },
  ]
  const overrides = replayOperations(operations, KNOWN)
  assert.deepEqual(
    [...effectiveDisabledTools(
      config,
      { preset: 'custom-preset', ...overrides },
      KNOWN,
    )],
    ['web_search'],
  )

  const lastWins = replayOperations([
    { action: 'disable', names: ['bash'] },
    { action: 'enable', names: ['bash'] },
  ], KNOWN)
  assert.deepEqual([...lastWins.enabledTools], ['bash'])
  assert.equal(lastWins.disabledTools.size, 0)
})

test('replayOperations ignores names that no longer exist', () => {
  const overrides = replayOperations([
    { action: 'disable', names: ['gone_tool', 'group_gone'] },
    { action: 'enable', names: ['bash'] },
  ], KNOWN)
  assert.equal(overrides.disabledTools.size, 0)
  assert.deepEqual([...overrides.enabledTools], ['bash'])
})

test('parseGateCommand splits actions, spaces and commas', () => {
  assert.deepEqual(parseGateCommand(' disable web, bash '), { action: 'disable', names: ['web', 'bash'] })
  assert.deepEqual(parseGateCommand(''), { action: 'list', names: [] })
  assert.deepEqual(parseGateCommand(undefined), { action: 'list', names: [] })
})

test('applyGateCommandEvent folds only tool-gate commands and reset clears ops', () => {
  const empty = { ops: [] }
  const disabled = applyGateCommandEvent(empty, {
    type: 'command/run',
    data: { commandId: 'c1', name: 'tool-gate', args: 'disable web' },
  })
  assert.deepEqual(disabled.ops, [{ commandId: 'c1', action: 'disable', names: ['web'] }])

  const unrelated = applyGateCommandEvent(disabled, {
    type: 'command/run',
    data: { commandId: 'c2', name: 'permission', args: 'services' },
  })
  assert.equal(unrelated, disabled)

  const listed = applyGateCommandEvent(disabled, {
    type: 'command/run',
    data: { commandId: 'c3', name: 'tool-gate', args: 'list' },
  })
  assert.equal(listed, disabled)

  const failed = applyGateCommandEvent(disabled, {
    type: 'command/done',
    data: { commandId: 'c1', kind: 'error', text: 'unknown tool' },
  })
  assert.deepEqual(failed.ops, [])

  const failedMiss = applyGateCommandEvent(disabled, {
    type: 'command/done',
    data: { commandId: 'other', kind: 'error', text: 'unknown tool' },
  })
  assert.equal(failedMiss, disabled)

  const reset = applyGateCommandEvent(disabled, {
    type: 'command/run',
    data: { commandId: 'c4', name: 'tool-gate', args: 'reset' },
  })
  assert.deepEqual(reset.ops, [])
})

test('resolveSelectors accepts auto groups and tools and rejects unknown names', () => {
  const selectors = resolveSelectors(['web', 'bash'], KNOWN)
  assert.deepEqual(selectors.groups, ['web'])
  assert.deepEqual(selectors.tools, ['bash'])
  assert.deepEqual([...selectors.targets].sort(), ['bash', 'web_fetch', 'web_search'])

  assert.throws(() => resolveSelectors(['nope'], KNOWN), /unknown tool or auto group/)
})

test('describeGroups reports on, off and partial states', () => {
  const hidden = new Set(['web_search', 'web_fetch', 'global_todo_add'])
  const groups = Object.fromEntries(describeGroups(KNOWN, hidden).map(group => [group.name, group]))
  assert.equal(groups.web.state, 'off')
  assert.equal(groups.web.toolCount, 2)
  assert.equal(groups.web.disabledCount, 2)
  assert.equal(groups.global_todo.state, 'partial')
  assert.equal(groups['mcp:cua-driver'].state, 'on')
})

test('summarizeAction names the affected scope and preset', () => {
  assert.match(summarizeAction('enable', 2, 1, 'custom-preset', 'web'), /Enabled 2 tools/)
  assert.match(summarizeAction('reset', 0, 3, 'workspace-write'), /permission preset "workspace-write"/)
  assert.match(summarizeAction('list', 0, 0, null), /no permission preset/)
})
