import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  GATE_TOOL_NAME,
  applyToggle,
  baseDisabledTools,
  describeGroups,
  effectiveDisabledTools,
  expandNames,
  normalizeConfig,
  resolveSelectors,
  summarizeAction,
} from '../lib/gate.js'

const config = normalizeConfig({
  plugins: {
    browser: { title: 'Web browsing', tools: ['web_search', 'web_fetch'] },
    computer: { tools: ['cua_click', 'cua_screenshot'] },
  },
  disabledByDefault: ['browser', 'bash'],
  permissionPresets: {
    'custom-preset': { enable: ['browser'], disable: ['cua_screenshot'] },
  },
})

const state = () => ({
  preset: null,
  enabledTools: new Set(),
  disabledTools: new Set(),
})

test('normalizeConfig trims names and fills group titles', () => {
  assert.equal(config.groups.size, 2)
  assert.deepEqual(config.groups.get('browser').tools, ['web_search', 'web_fetch'])
  assert.equal(config.groups.get('browser').title, 'Web browsing')
  assert.equal(config.groups.get('computer').title, 'computer')
  assert.deepEqual(config.disabledByDefault, ['browser', 'bash'])
})

test('normalizeConfig tolerates missing and malformed fields', () => {
  for (const raw of [undefined, null, [], 'text', 42]) {
    const normalized = normalizeConfig(raw)
    assert.equal(normalized.groups.size, 0)
    assert.deepEqual(normalized.disabledByDefault, [])
  }
})

test('expandNames expands groups and keeps unknown names as tools', () => {
  assert.deepEqual([...expandNames(config, ['browser', 'bash'])], ['web_search', 'web_fetch', 'bash'])
})

test('baseDisabledTools starts from the profile defaults', () => {
  assert.deepEqual([...baseDisabledTools(config, null)], ['web_search', 'web_fetch', 'bash'])
  assert.deepEqual([...baseDisabledTools(config, 'workspace-write')], ['web_search', 'web_fetch', 'bash'])
})

test('a permission preset enables plugins over the default disabled set', () => {
  assert.deepEqual([...baseDisabledTools(config, 'custom-preset')], ['bash', 'cua_screenshot'])
})

test('session toggles layer over defaults and preset exceptions', () => {
  const session = state()
  session.preset = 'custom-preset'
  applyToggle(session, new Set(['bash']), true)
  assert.deepEqual([...effectiveDisabledTools(config, session)], ['cua_screenshot'])
  applyToggle(session, new Set(['web_search']), false)
  assert.deepEqual([...effectiveDisabledTools(config, session)], ['cua_screenshot', 'web_search'])
  applyToggle(session, new Set(['cua_screenshot']), true)
  assert.deepEqual([...effectiveDisabledTools(config, session)], ['web_search'])
})

test('the gate tool is never hidden', () => {
  const session = state()
  session.disabledTools.add(GATE_TOOL_NAME)
  assert.equal(effectiveDisabledTools(config, session).has(GATE_TOOL_NAME), false)
})

test('resolveSelectors accepts groups and tools and rejects unknown names', () => {
  const known = new Set(['web_search', 'web_fetch', 'bash', 'cua_click'])
  const selectors = resolveSelectors(config, ['browser', 'bash'], known)
  assert.deepEqual(selectors.groups, ['browser'])
  assert.deepEqual(selectors.tools, ['bash'])
  assert.deepEqual([...selectors.targets], ['web_search', 'web_fetch', 'bash'])

  assert.throws(() => resolveSelectors(config, ['nope'], known), /unknown plugin group or tool/)
  assert.throws(() => resolveSelectors(config, [GATE_TOOL_NAME], known), /always available/)
})

test('describeGroups reports on, off, partial and unavailable states', () => {
  const known = new Set(['web_search', 'web_fetch', 'cua_click'])
  const hidden = new Set(['web_search', 'web_fetch', 'unknown'])
  const groups = describeGroups(config, hidden, known)
  const byName = Object.fromEntries(groups.map(group => [group.name, group]))
  assert.equal(byName.browser.state, 'off')
  assert.equal(byName.browser.toolCount, 2)
  assert.equal(byName.browser.disabledCount, 2)
  assert.equal(byName.computer.state, 'on')
  assert.equal(byName.computer.toolCount, 1)

  hidden.delete('web_fetch')
  assert.equal(describeGroups(config, hidden, known)[0].state, 'partial')
  assert.equal(describeGroups(config, hidden, new Set())[0].state, 'unavailable')
})

test('summarizeAction names the affected scope and preset', () => {
  assert.match(summarizeAction('enable', 2, 1, 'custom-preset', 'Web browsing'), /Enabled 2 tools/)
  assert.match(summarizeAction('reset', 0, 3, 'workspace-write'), /permission preset "workspace-write"/)
  assert.match(summarizeAction('list', 0, 0, null), /no permission preset/)
})
