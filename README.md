# kmux

**Your remote terminals on a Kindle.** kmux turns a jailbroken Kindle into an
e-ink screen and keyboard for the tmux, [Herdr](https://herdr.dev), or
[Rex](https://superlogical.com) sessions already running on your servers. Read
long output, answer a coding agent, or run a command from the couch.

![kmux running on a Kindle Oasis](docs/kmux-demo.gif)

## What you can do

- **Pick up where you left off.** Your work keeps running on the server when the
  Kindle sleeps or disconnects.
- **Move between machines.** One menu lists every host, session, pane, and
  coding agent, and you can star the ones you use most.
- **Reply to coding agents.** See which agents need input, jump to one, and
  answer with a tap. kmux never replies or approves anything for you.
- **Read comfortably.** Scroll back, search, or hide the keyboard to fit more
  text on the screen.
- **Type less.** Write longer messages in a text box, insert file paths, and
  reuse snippets and clipboard history.

kmux shows sessions, tabs, and panes from your existing setup. It doesn't
split panes, and it shows text only, not terminal graphics.

## What you need

- **A jailbroken Kindle** with [KPM](https://github.com/KindleModding/KPM), the
  Kindle package manager. kmux is built for the `kindlehf` platform and tested
  only on a Kindle Oasis (10th generation) with firmware 5.16.x.
- **A server** that stays on and can reach your machines over SSH. It runs
  `kmux-proxy`, the small program the Kindle connects to.
- **tmux, Herdr, or Rex, plus Python 3,** on each machine you want to use. Rex
  needs kmux 0.7.0 or later.

```text
Kindle ── HTTPS ──> kmux-proxy on your server ── SSH ──> your machines
```

Your SSH keys stay on the server; the Kindle never has them.

## Set up the server

### 1. Build the proxy

You need Git and [Rust](https://rustup.rs). Use the same version as the
[release](https://github.com/qingshan/kmux/releases) you install on the Kindle:

```sh
git clone https://github.com/qingshan/kmux.git
cd kmux
git checkout v<version>
cargo build --release -p kmux-proxy
```

### 2. Describe your machines

Create `/etc/kmux-proxy.json`:

```json
{
  "token": "replace-with-a-long-random-secret",
  "bind": "127.0.0.1",
  "defaultHost": "devbox",
  "hosts": [
    { "id": "devbox", "session": "main" },
    { "id": "work", "backend": "herdr" },
    { "id": "studio", "backend": "rex" }
  ]
}
```

- `token` is the password the Kindle uses. `openssl rand -hex 16` makes a good
  one.
- Each `id` is a name that works with `ssh <id>` from this server. The backend
  is tmux unless you set another.

> **Keep the token private.** Anyone who has it and can reach the proxy can type
> in your terminals. Make the file readable only by the user that runs the proxy.

The [proxy guide](crates/kmux-proxy/README.md#configuration) covers every option.

### 3. Start it

Run the proxy as the user whose SSH keys reach your machines:

```sh
./target/release/kmux-proxy /etc/kmux-proxy.json
```

In another terminal, check that it answers:

```sh
curl http://127.0.0.1:8766/health
```

Use systemd or a similar service manager to keep it running.

### 4. Give it an HTTPS address

The proxy itself speaks plain HTTP, so put HTTPS in front of it. For example:

- **Private, with Tailscale:** run `tailscale serve --bg 8766`. The Kindle must
  be on your tailnet too: install the
  [tailscale package](https://github.com/qingshan/tailscale), open it, and tap
  Start. You'll also need its SOCKS5 address, `127.0.0.1:1055`, in kmux Settings.
- **Public, with Caddy:** point a domain at the server and use this Caddyfile:

  ```text
  kmux.example.com {
      reverse_proxy 127.0.0.1:8766
  }
  ```

## Set up the Kindle

1. In the Kindle's search bar, add the package catalog. You only do this once:

   ```text
   ;kpm add-repo https://kindle.qingshan.dev/repo/manifest.v2.json
   ```

2. Install kmux:

   ```text
   ;kpm install kmux
   ```

3. Open **kmux** from the Home screen and tap the gear to open Settings.
4. Enter your server's address as the **Proxy URL**, enter your token, and tap
   Save. Leave SOCKS5 blank unless you use Tailscale on the Kindle.
5. Tap **Diagnose** to check the proxy and each machine.

You can also install a package file by hand; see
[Installation and upgrades](docs/installation.md).

## Using kmux

### Get around

| To do this | Tap |
| --- | --- |
| Switch host, session, pane, or agent | The name at the top left |
| Switch tab | The tab |
| Open a new tab | **+** |
| Close a tab, enter copy mode, or detach | **⋯** |
| Save a place | The star beside it; find it later under **Saved** |
| Go to an agent that is waiting for you | The **Needs input** badge |

### Type

Use the on-screen keyboard, with Ctrl, Alt, Esc, Tab, and arrow keys in the row
above it. For anything longer, **double-tap the terminal** to open a text box:

- **Enter** sends the text and presses Enter.
- **Shift+Enter** adds a new line.
- The **send icon** sends the text without pressing Enter.

Closing the box discards the text. If the connection drops while sending, kmux
says **Delivery uncertain** and keeps your text, so you can check the terminal
before sending it again.

### Read

Swipe or press the page buttons to scroll. The **Scroll** panel moves line by
line, searches, and returns to live output. Tap the **book icon** to hide the
keyboard and show more text; tap it again to type.

### Shortcuts

- **Prompt** shows keys that suit the running program. For a coding agent these
  include **y**, **n**, **1**, **2**, **3**, and **Continue**. Each one is sent
  as soon as you tap it.
- **Tools → Files** picks a path from the current folder.
- **Tools → Paste** shows clipboard history.
- **Tools → Snippets** inserts a saved command or prompt.

### Copy text

Open **⋯ → Enter Copy Mode**. Move with the arrow keys or `h` `j` `k` `l`, press
`v` to start selecting, then `y` to copy. Press `q` to leave. Copied text appears
under **Tools → Paste**.

## If something goes wrong

| Problem | Try this |
| --- | --- |
| Shows **Offline** | Check the Kindle's Wi-Fi (and Tailscale, if you use it), then run **Diagnose** in Settings. |
| Diagnose can't reach the proxy | Check the Proxy URL, and that `/health` answers at that address. |
| The token is rejected | Enter it again in Settings. It must match `/etc/kmux-proxy.json`. |
| One machine fails | On the server, as the proxy's user, check that `ssh <id>` connects without asking for a password. |
| A desktop window shrinks to 80×24 | This is expected for the terminal open in kmux. With Rex, it returns when you leave that terminal. |
| The app looks unchanged after an update | Restart the Kindle. Exit alone can leave the old version in memory. |

Still stuck? [Open an issue](https://github.com/qingshan/kmux/issues) with your
Kindle model, firmware, and kmux version. Leave out your token.

## Update

Update the proxy and the Kindle together, using the same version. On the Kindle,
run `;kpm update`, then `;kpm install kmux`. Your settings, saved places, and
drafts are kept.

## Learn more

- [Proxy guide](crates/kmux-proxy/README.md) — all options and the HTTP API
- [Installation and upgrades](docs/installation.md) — building, manual installs,
  and going back to an older version
- [Architecture](docs/architecture.md) — how the parts fit together
- [Contributor guide](AGENTS.md) and [testing](docs/e2e.md)

kmux is developed with help from [OpenAI Codex](https://openai.com/codex/) and
[Grok](https://grok.com/), with changes tested on a real Kindle. It is released
under the [MIT License](LICENSE).
