# Architecture

kmux is a Kindle display and input client for work that remains on another
machine. It has three runtime boundaries:

```text
Kindle WAF
    │ one-way LIPC commands + status.json polling/events
    ▼
kmuxd (Kindle, dev.qingshan.kmuxd)
    │ HTTPS /v1/action and /v1/changes
    ▼
kmux-proxy (native host)
    ├── tmux -CC over SSH
    ├── Herdr socket bridge over SSH
    └── Rex CLI bridge over SSH
```

## Kindle side

`kmuxd` owns the scroll position, clipboard history, Compose drafts, saved
places, connection settings, and WAF-facing status. The proxy renders the
terminal and runs copy mode; `kmuxd` merges each snapshot into its own state
before publishing it. The WAF never performs a synchronous RPC: it sends a
JSON command through the LIPC `cmd` property and reads
`/var/local/mesquite/kmux/status.json` on its refresh loop.

The daemon entry point manages process startup and shutdown. Its
`src/bin/daemon/` modules separate LIPC service ownership, serialized command
dispatch, status publication, and polling/button workers. Proxy HTTP requests
and stale-host recovery live in the library's `src/proxy.rs`, where they can
be tested on the host without linking Kindle `liblipc`. One dispatcher thread
runs every command in order, so input is not reordered and an older snapshot
never replaces a newer one.

The WAF is deliberately compatible with the Kindle’s old Mesquite WebKit:
JavaScript is ES5 and layout uses CSS2-era techniques. Terminal updates repaint
dirty rows, and only one overlay is shown at a time. Touches that must activate
the WAF use XTEST in the E2E tooling; LIPC cannot press a page button.

`index.html` loads the files in `kpm/waf/` as plain scripts sharing one global
scope:

| Files | Responsibility |
| --- | --- |
| `commands.js`, `render.js` | Send commands, poll `status.json`, apply each snapshot |
| `inventory.js` | Read hosts, sessions, panes, and agents out of a snapshot |
| `grid.js`, `scroll.js`, `reading.js` | Terminal table, local scrollback and search, reading mode |
| `tabs.js`, `switcher.js`, `files.js` | Tab strip, "Switch to" menu, file picker |
| `keyboard.js`, `prompt.js`, `compose.js` | Keyboard row and typing, prompt buttons, drafts |
| `clipboard.js`, `snippet-overlay.js`, `settings.js` | Clipboard, snippet, and settings popups |
| `overlays.js`, `ui.js` | One-popup-at-a-time rules, shared tap and list helpers |
| `script.js` | Startup, loaded last |

## Proxy side

The proxy exposes one API for three backends:

| Concept | tmux | Herdr | Rex |
| --- | --- | --- | --- |
| machine | SSH target | SSH target | SSH target |
| session | tmux session | workspace | session |
| tab | tmux window | tab | window |
| pane | existing tmux pane | existing Herdr pane | existing terminal block |

There is one active backend connection per proxy. Cross-host catalog discovery
is read-only and does not change the selected terminal. A selection carries
opaque machine/session/tab/pane IDs, and input includes `expected_pane`; stale
input is rejected instead of being sent to a newly selected pane.

Each request captures the selected terminal, loads it into an 80×24 screen
model with local scrollback, and returns plain rows with bold/inverse
attributes. Copy mode freezes one capture in the proxy, so selection, search,
and yank behave the same on every backend and never disturb a desktop client.
Directory listings run as a separate command on the machine, not in the pane.

In `crates/kmux-proxy/src/`, `unified.rs` applies actions to the active link,
`backend/mod.rs` owns the connection, and `backend/tmux.rs`, `herdr.rs`, and
`rex.rs` hold what is specific to each backend.

tmux uses a persistent control-mode client. The proxy keeps the selected pane
at 80×24, sends keys through control mode, and is polled for changes. It does
not expose a pane-create or pane-split action. Existing panes can be listed and
selected.

Herdr uses a Python socket bridge over SSH. Lifecycle subscriptions invalidate
inventory and wake the Kindle refresh path; polling and reconnect logic remain
available when subscriptions are unavailable. Herdr output is captured through
timed reads because output-match events are not a raw terminal stream.

Rex uses a Python bridge that runs the documented `rex` CLI for each request,
because Rex does not document its socket framing. `rex events` invalidates
inventory. Captures read only the last 256 KiB of a scrollback that can reach
64 MiB. Rex sizes a terminal for the client that owns it, so the bridge keeps
one client attached that owns the selected block at 80×24. When the selection
moves away or kmux detaches, that client exits and Rex restores the previous
owner's size. If a desktop client takes the block back, kmux leaves it alone
until the pane is selected again on the Kindle.

Backend links are persistent while a machine is active. A failed command write
or reply timeout clears the active link; the next snapshot opens a fresh
backend connection. kmux does not replay timed-out input, so refresh to
reconnect before sending another action.

## Security boundaries

The proxy configuration contains the shared token and SSH targets. Public API
responses omit SSH targets, keys, and the token. The Kindle stores its proxy
URL and token under `/mnt/us/kmux/var/`; the WAF never displays the saved token
back into the page. `diagnose` probes configured machines without switching the
active pane or leaving copy mode.

For API actions and response shapes, see
[`crates/kmux-proxy/README.md`](../crates/kmux-proxy/README.md).
