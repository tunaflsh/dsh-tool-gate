# dsh-tool-gate

Human-controlled, per-session tool gate for DeepSeek Harness. It hides plugin
capabilities from one agent session and **adds no model-facing tool**: the model
only sees the resulting tool schemas. You control the gate with the
`/tool-gate` command and the plugin configuration.

The bundle ships with **no defaults** — no hidden tools, no preset exceptions.
Installing it changes nothing until you configure it.

## What it does

- **Configured defaults** — tools or auto-group names listed in `disable` are
  hidden from every new session; `enable` is that level's exception list.
- **Per-session toggles** — `/tool-gate` changes the calling session only.
  `enable`, `disable` and `reset` never affect other sessions, and a new session
  starts from the configured defaults again. Toggles are durable for the
  session: they survive resume, restart, and fork.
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

## Groups

There is no group configuration. Groups are derived from the current tool names:

- Every tool uses the same rule: one group per first-`_`-segment bucket, named
  by the bucket's longest common prefix. `nb_add_cell`/`nb_kernel_list`/
  `nb_run_cell` → `nb`; `global_todo_add`/`global_todo_list` → `global_todo`;
  `web_search`/`web_fetch` → `web`.
- MCP names get no special case. All `mcp__*` tools share the `mcp` bucket, and
  the group name is that bucket's common prefix: `mcp` when several servers are
  present, or `mcp__cua-driver` when the bucket is one server's tools. Use exact
  tool names to gate a single server or tool.
- A bucket never nests, so a group covers its whole bucket. A bucket with one
  tool (`bash`, `todo_write`) stays individual, and a bucket whose name would
  collide with a real tool (`read_*` versus the `read` tool) stays individual.

Run `/tool-gate list` to see the derived groups, or `/tool-gate tools` to see
every tool name. **Individual tools always work**, with or without a group:
`/tool-gate disable web_search` is valid even though `web_search` is in `web`.

Auto-groups are a namespace convenience, not exact plugin ownership: the
Harness tool registry does not expose which plugin registered a tool. In
practice namespaces mirror plugins, and individual names cover the rest.

## Use

```
/tool-gate
/tool-gate list
/tool-gate tools
/tool-gate disable web
/tool-gate disable web_search
/tool-gate disable mcp__cua-driver__click, read
/tool-gate enable web
/tool-gate reset
```

- Bare `/tool-gate` is the same as `list`: it shows the derived groups, the
  effectively hidden tools, the current permission preset and this session's
  overrides.
- `names` accepts auto-group names and individual tool names, separated by
  spaces or commas.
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
    # Hidden in every session.
    disable:
      - mcp               # auto group (all MCP tools)
      - web               # auto group
      - read              # individual tool
    # Exceptions to this level's disable list.
    enable:
      - web_search
    # Overrides for one permission preset, applied over the top-level lists.
    presets:
      services:
        disable: []
        enable:
          - web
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
| `disable` | `[]` | Auto-group names or bare tool names hidden by default. |
| `enable` | `[]` | Exceptions at the same level: each name is removed from that level's `disable` set. |
| `presets` | `{}` | Map of permission-preset name → `{ disable?: string[], enable?: string[] }`, applied over the top-level lists while that preset is selected. |

Precedence is:

```
top-level disable
→ top-level enable      (exception)
→ preset disable
→ preset enable         (exception)
→ this session's /tool-gate overrides
```

So a preset can hide something top-level `enable` allowed, or reveal something
top-level `disable` hid. Within one level, `enable` wins over `disable`; the
later level wins over the earlier one. Values everywhere accept auto-group
names or individual tool names.

An empty or omitted field means “hide nothing”, “no exceptions”, or “no preset
overrides”. The gate is inert with an empty config.

### Steps

1. Run `/tool-gate tools` in the session whose tools you want to gate; note the
   exact names (for example `web_search`, `bash`).
2. Run `/tool-gate list` to see the derived group names.
3. Add the `- id: tool-gate` row to the profile's `cordis.patch.yml`.
4. Save, then restart DeepSeek Harness (or the plugin) to compose the new
   config. Run `/tool-gate list` to confirm.

## Permission presets

`presets` keys must name presets that exist in the profile's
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

## Durability

Every accepted `enable`, `disable`, and `reset` is recorded in the session log
as an ordinary `command/run` event. A host-only session projection (`toolGate`)
folds those events into an operation list; the gate replays the list against the
session's current tools whenever it applies a restriction.

That gives the toggles the same lifetime as the session:

- **Resume/restart:** the projection refolds the log, so the overrides return.
- **Fork:** the copied event prefix carries the overrides into the child.
- **Compaction:** command events are log-only and are not removed.

The projection cache may checkpoint the folded state for faster cold reads, but
the session log remains the source of truth. A command that reports an error
has its operation removed from the durable list, so a typo does not persist. A
group name is resolved against the tool set current at replay time; if plugins
changed between sessions, the effective tool set can differ from the original
command. `/tool-gate reset` clears the operation list for that session.

## Limitations

- A **new** session starts from the configured defaults; only commands recorded
  in a session's own log restore custom toggles for it.
- Only model-facing tools are hidden. Plugin services, UI contributions and
  prompt sections keep running.
- Tools registered in the agent's own scope are exempt from
  `ctx.tools.restrict()` by Harness design; gate inherited (global and preset)
  tools.
- Auto groups are namespace-derived, not a registry-backed plugin ownership
  record. Two plugins that share a prefix share a group; a tool with no shared
  prefix has no group. Individual tool names are always exact.
- Renaming a tool or group in configuration while a session has an explicit
  override leaves that override keyed to the old name until `reset`.
- `custom` is the Harness's derived "not a preset" value and cannot be selected;
  `presets` keys must name configured presets.
- `run_code` is the PTC transport name and cannot be gated by
  `ctx.tools.restrict()`; gate its end-capability tools instead.

## Development

```sh
node --test
node --check lib/index.js
```

`lib/gate.js` is pure policy logic; `lib/index.js` is the Cordis plugin and the
`/tool-gate` command handler.
