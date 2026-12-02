# AgY Swarm Panel

Live Google Antigravity (**AgY**) Swarm monitor inside [Orca](https://www.onorca.dev)'s right sidebar, providing real-time visibility into active and historical swarms without switching terminals.

## Features

- **Multi-Source Discovery**: Automatically discovers AgY Swarms across Orca ACP (`antigravity-acp/brain`), AgY CLI (`~/.gemini/antigravity-cli/brain`), Antigravity App (`~/.gemini/antigravity/brain`), and user-configured extra brain directories.
- **Workspace-Aware Activation**: Matches active Antigravity sessions in the focused Orca workspace, shows a live status bar indicator when a swarm is active, and optionally auto-opens the right-sidebar panel once per newly started swarm.
- **3 Focused Views**:
  - **Overview**: Goal title and summary, live member/message metric pills, Threads & Phases progress cards, Narrator summary, and the latest Board highlights.
  - **Members**: Coordinator and workers with live phase indicators, formatted model badges, workspace mode (`share` / `branch` / `inherit`) and directory basename, board read cursor (`#seq`), and expandable inline **Live Transcript** (`transcript.jsonl` tail steps).
  - **Board**: Real-time `board.jsonl` message timeline with member filter chips, keyword/`#seq` search, auto-scroll toggle, plain-text copy, and highlighted `@mentions`, `#seq` references, and inline code.
- **Historical Swarm Browser**: Switch between the active workspace Swarm and up to 20 recent historical Swarms from the header selector or Empty state.
- **Native Theme & Security**: Inherits Orca `--orca-*` CSS variables across light/dark themes with zero external network requests and strict HTML escaping for all disk-sourced fields.

## Installation

Install directly from GitHub via the Orca CLI:

```bash
orca plugin install 437204933/orca-agy-swarm-panel
```

For local development:

```bash
orca plugin validate /path/to/orca-agy-swarm-panel
orca plugin test /path/to/orca-agy-swarm-panel
```

## Permissions (`orca-plugin.json`)

This plugin runs with `execution: "trusted-worker"` and requests the following minimal capabilities:

| Capability | Purpose |
| --- | --- |
| `workspace:read` | Read focused workspace context, workspace paths, and subscribe to `workspace.changed` events. |
| `agent:read` | Inspect active workspace agent sessions and subscribe to `agent.status.changed` events. |
| `history:read` | Correlate past Antigravity sessions with discovered Swarms in the current workspace. |
| `settings:own` | Read plugin configuration settings. |
| `storage:own` | Persist plugin state such as auto-opened Swarm tracking. |

## Settings

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `autoOpenOnSwarmStart` | `boolean` | `true` | Automatically open the right-sidebar AgY Swarm panel once when an active Swarm is detected in the focused workspace. |
| `hideStatusBarWhenInactive` | `boolean` | `true` | Hide the bottom status bar Swarm indicator when the focused workspace has no active AgY Swarm. |
| `pollIntervalMs` | `integer` | `2000` | Fallback polling interval in milliseconds (`1000`–`15000`) alongside `fs.watch`. |
| `extraBrainPaths` | `string` | `""` | Comma-separated extra AgY `brain` root directories to scan in addition to default paths. |

## License

MIT
