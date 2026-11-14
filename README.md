# dsh-tool-gate

Human-controlled, per-session tool gate for DeepSeek Harness. It hides plugin
capabilities from one agent session and **adds no model-facing tool**: the model
only sees the resulting tool schemas. You control the gate with the
`/tool-gate` command and the plugin configuration.

The bundle ships with **no defaults** — no groups, no hidden tools, no preset
exceptions. Installing it changes nothing until you configure it.

## What it does

- **Configured defaults** — tools (or named plugin groups) listed in
  `disabledByDefault` are hidden from every new session.
- **Per-session toggles** — `/tool-gate` changes the calling session only.
  `enable`, `disable` and `reset` never affect other sessions, and a new session
  starts from the configured defaults again.
- **Permission-preset exceptions** — a configured preset name (for example
  `custom-preset`) can enable or disable tools over the defaults. Selecting it
  with `/permission custom-preset` re-applies the gate for that session.
- **Model transparency** — there is no `tool_gate` tool and no system-prompt
  section. The command runtime executes `/tool-gate` against the receiving agent
  without sending it to the model. The model simply stops or starts seeing the
  affected tool schemas.

The gate uses the Harness's own `ctx.tools.restrict()` on each agent's scoped
context. It does not unload plugin packages or edit the profile: schema
presentation, lookup and execution stay aligned, and a disabled tool is absent
from the model's tool set.

## Use

```
/tool-gate
/tool-gate list
/tool-gate tools
/tool-gate disable browser
/tool-gate disable web_search
/tool-gate enable browser
/tool-gate reset
```

- Bare `/tool-gate` is the same as `list`: it shows the configured groups, the
  effectively hidden tools, the current permission preset and this session's
  overrides.
- `/tool-gate tools` lists every tool name this session can gate. Use it to find
  names for `disabledByDefault`.
- `names` accepts configured plugin-group names and individual tool names.
- `/tool-gate help` prints the usage block.
- The command is human-only: the agent has no tool that can call it, and the
  command text is not added to the model transcript.

## Install

Install this directory as a local bundle with **Plugins → Add plugin** or with
`plugin_manager` `action: install_bundle` and this absolute directory as the
target. The bundle patch only inserts the `tool-gate` row; it carries no config.

### Safe installation

`install_bundle` runs a profile-wide `pnpm install` and restarts DSH whenever
pnpm replaces an installed package. This bundle has no dependencies, so on a
profile whose `package.json` and `pnpm-lock.yaml` agree it only adds a link to
this directory; it does not by itself replace another package. Before
installing:

- back up `$DSH_PROFILE_DIR/package.json`, `pnpm-lock.yaml` and
  `cordis.patch.yml`;
- if the `pnpm` log lists unrelated packages as added or removed, stop and
  reconcile the profile first — that reconciliation is what forces the restart;
- prefer installing when the app is idle, and expect a restart whenever package
  files change.

This checkout is linked (not copied), so later edits to `lib/` and the patch
need only a plugin reload or restart, never another `install_bundle` call.

## Configuration

Put your configuration in the **profile patch**:

```
$DSH_PROFILE_DIR/cordis.patch.yml
```

On this Desktop profile that is
`~/.config/dsh/profiles/desktop/cordis.patch.yml`. Add a row targeting the id
the bundle inserted:

```yaml
- id: tool-gate
  config:
    plugins:
      browser:
        title: Web browsing
        description: Search the web and fetch pages.
        tools:
          - web_search
          - web_fetch
    disabledByDefault:
      - browser
    permissionPresets:
      custom-preset:
        enable:
          - browser
```

Why the profile patch? Loader layers are applied in order: bundle patches first,
then your profile patch. A patch with an `id` and no `insert` targets that row,
and its `config` is replaced **wholesale** — it is not deep-merged. Put every
field you want on the row in that one block. The `id` must be exactly
`tool-gate`; the `name` does not need restating.

You can also edit this package's own `cordis.patch.yml`, but that is the
shipped default and a profile override would still win. Use the profile patch
for your deployment.

### Fields

| Field | Default | Meaning |
|---|---|---|
| `plugins` | `{}` | Map of plugin group name → `{ title?, description?, tools: string[] }`. Groups are the names `/tool-gate` toggles. |
| `disabledByDefault` | `[]` | Plugin group names or bare tool names hidden from every session until changed. |
| `permissionPresets` | `{}` | Map of permission-preset name → `{ enable?: string[], disable?: string[] }`, applied over the defaults while that preset is selected. |

`enable` removes names from the default hidden set; `disable` adds to it. A
session's own `/tool-gate` calls layer on top of both.

An empty or omitted field means “no groups”, “hide nothing”, or “no preset
exceptions”. The gate is inert with an empty config.

### Steps

1. Run `/tool-gate tools` in the session whose tools you want to gate; note the
   exact names (for example `web_search`, `bash`).
2. Optionally group related tools under `plugins`, so you can toggle them with
   one short name.
3. Add the `- id: tool-gate` row to the profile's `cordis.patch.yml`.
4. Save, then restart DeepSeek Harness (or the plugin) to compose the new
   config. Run `/tool-gate list` to confirm.

## Permission presets

`permissionPresets` keys must name presets that exist in the profile's
`permission.presets` table. A bundle patch cannot add or change that table
safely: profile patches outrank bundle patches, and rewriting a shipped row
makes an install replace behavior instead of adding a plugin. To make
`/permission custom-preset` selectable, add the entry to the profile's
`permission` row, for example:

```yaml
- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    defaultPreset: locked          # keep the profile's existing default
    presets:
      # ...the profile's existing entries...
      custom-preset:
        sandbox: workspace-write
        approval: ask
        name: Custom preset
        description: Workspace write with the plugins the tool gate enables for it.
```

Use the same sandbox and approval bundle as an existing preset if you do not
want a new security mode. `/permission <name>` then switches it, and the gate
re-applies that preset's `enable`/`disable` exceptions for the session.

## Limitations

- Toggles are in-memory per live agent session. A new session, a resumed session
  after restart, or a plugin reload starts from the configured defaults.
- Only model-facing tools are hidden. Plugin services, UI contributions and
  prompt sections keep running.
- Tools registered in the agent's own scope are exempt from
  `ctx.tools.restrict()` by Harness design; gate inherited (global and preset)
  tools.
- Renaming a tool or group in configuration while a session has an explicit
  override leaves that override keyed to the old name until `reset`.
- `custom` is the Harness's derived "not a preset" value and cannot be selected;
  `permissionPresets` keys must name configured presets (for example `locked`,
  `compute`, or a `custom-preset` entry you add).
- `run_code` is the PTC transport name and cannot be gated by
  `ctx.tools.restrict()`; gate its end-capability tools instead.

## Development

```sh
node --test
node --check lib/index.js
```

`lib/gate.js` is pure policy logic; `lib/index.js` is the Cordis plugin and the
`/tool-gate` command handler.
