# End-to-end testing

All E2E entry points use `tests/e2e/kmux_e2e.py`; there is no separate
`e2e-full` runner. The shared API is intentionally close to Playwright:

```python
with KmuxE2E() as test:
    test.tmux("main")
    test.start()
    test.page.type("printf ready\\n")
    test.page.press("Enter")
    test.page.expectation.text("ready")
```

`ProxyPage` provides `snapshot`, `type`, `press`, `select`, `text`, and retrying
`expect`. `KindlePage` adds real device taps, key presses, typing, waits, and
framebuffer screenshots. `LocalFixture` owns local proxy/tmux/Herdr/Rex cleanup;
`KindleE2E` owns temporary device configuration and named remote fixtures.

## Commands

```sh
just test  # Rust, proxy, and WAF tests
just e2e   # real tmux + Herdr + Rex API scenarios; no Kindle capture
just demo  # host tests, Kindle feature tour, and media rendering
python3 tests/e2e/kmux_e2e.py --kindle-recovery  # device recovery checks only
```

The recovery scenario requires kmux open and connected on the Kindle. It checks
HTTP error messages, automatic reconnect after a proxy-only network block,
screen sleep/wake, Home/reopen, and foreground state across snapshots. It does
not turn off Wi-Fi or type into the selected terminal. Temporary proxy URL and
firewall changes are restored in `finally`; the firewall also has a device-local
cleanup timer. Frames and their manifest go to `target/e2e/recovery/`.

`just e2e` uses isolated tmux sockets, Herdr sessions, and a private Rex
server. It covers inventory, Unicode and literal input, tabs, stale-input
protection, scrollback, copy/search/yank, files, detach/reconnect, cross-host
discovery, agents, and Herdr event recovery. `rex_backend.py` adds Rex sizing
and hand-back, large captures, agent states, events, and server restarts.
Fixtures do not create split panes; existing panes are only listed or
selected.

## Demo recording

`just demo` additionally requires SSH aliases `kindle` and `outbox`, ffmpeg,
Pillow, tmux, and Herdr on the proxy host. The tour:

- pins the visible tmux pane to 80×24;
- clears the scrollback search before entering `100`;
- opens a newly created tab through the WAF `+` button;
- seeds snippets before restarting the WAF so the popup has real entries;
- captures every checkpoint from the Kindle framebuffer.

Raw frames and `frames.json` go to `target/demo/`. `tools/demo_build.py` renders
the MP4, GIF, wide MP4, and poster under `dist/demo/`. Copy the GIF to
`docs/kmux-demo.gif` to update the README. `Artifacts` also supports
standalone screenshot manifests and MP4 output for smaller scenarios.

The first on-device Send, idle battery, and wake observations are recorded in
[the 0.6.9 performance baseline](performance.md).
Repeatable Send and idle commands are documented there. Send trials need
Tesseract to verify the Compose overlay before typing; idle sampling needs
Pillow. Both use an isolated 80×24 tmux pane and write timestamped reports
under `target/e2e/`.

Touch coordinates are framebuffer pixels measured for the target Kindle. If WAF
layout changes, recalibrate before changing scenario coordinates. Keep device
input in the shared page API so tests do not bypass the same interaction paths
used by the demo.
