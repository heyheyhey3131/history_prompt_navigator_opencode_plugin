# Prompt Navigator for OpenCode Desktop

> Repository: `history_prompt_navigator_opencode_plugin`

A Codex / Antigravity-style **history prompt navigation rail** for OpenCode Desktop 2.6+ (Rune / Psychoscript).

## Features

- One dot per user prompt in the active session.
- Click a dot to jump with the native Timeline scroll and highlight behavior.
- Hover for a prompt preview; the active prompt stays highlighted.
- Dock at the conversation's **left or right edge** from **Settings → Prompt Navigator**.
- Left docking follows sessions-sidebar drags and Review/Browser panel open/close animations.
- Compact spacing and scrolling for long histories; hidden for narrow or inactive session views.
- Keyboard commands for previous, next, last, show/hide, and switching sides.

The right edge uses native `session.header` anchoring and starts no external process. On Windows, left docking uses a read-only UI Automation helper. It samples cached pane rectangles at 30ms, with a 50ms request fallback, and falls back safely to the right edge if measurement is unavailable. Other platforms use right docking.

## Shortcuts

| Action | Default |
| --- | --- |
| Previous prompt | `Ctrl/Cmd+Alt+[` |
| Next prompt | `Ctrl/Cmd+Alt+]` |
| Last prompt | `Ctrl/Cmd+Alt+End` |
| Show/hide rail | `Ctrl/Cmd+Alt+.` |

**Switch prompt rail side** is also available from the command palette.

## Install

Use the local plugin directory as a Psychoscript GUI plugin, for example:

```text
%USERPROFILE%\.config\opencode\plugins\prompt-nav-rail
```

The package export `./gui-experimental` resolves to `plugin.toml`; legacy Electron `.cjs` GUI bundles are not used. Fully quit and reopen OpenCode Desktop after installing or upgrading. On Windows, allow the plugin's `process` capability if you want left docking.

## Development

```bash
npm install
npm test
```

The runtime is plain JavaScript; no Vite build is required. `pane-probe.exe` is the precompiled Windows UI Automation helper, and `pane-probe.cs` is its source. The helper only reads window geometry.

| File | Purpose |
| --- | --- |
| `plugin.toml` | Psychoscript manifest, stores, capabilities, settings search |
| `gui-experimental.js` | Rail, Timeline integration, docking, commands, settings |
| `pane-worker.js` | Persistent native-worker protocol and recovery |
| `pane-probe.cs` / `pane-probe.exe` | Read-only Windows pane measurement |
| `pane-worker.test.mjs` | Bounds, Review-toggle, timeout, and stdin recovery tests |
| `index.ts` | Server-side plugin registration |

MIT.
