# Kindle performance baseline (0.6.9)

Measured on a Kindle Oasis 10th generation on 2026-10-13, with Wi-Fi and
Tailscale enabled, battery discharging, and kmux in the foreground. The proxy
used an isolated tmux server; no user pane received test input. Raw reports and
frames are under `target/e2e/` and are not package assets.

| Measure | Observed result | Method and limit |
| --- | --- | --- |
| Compose Send receipt | 2.43 s | One WAF run: injected Enter in Compose to `composeReceipt: sent`, including SSH/status polling. The command reached the isolated pane. |
| Daemon Compose Send receipt | 2.27 s | One LIPC command to `composeReceipt: sent`, including SSH/status polling. |
| Idle battery | 1087 to 1080 mAh over 180 s; 95% to 94% | Static shell pane, WAF foreground, 13 samples at 15 s intervals. This short run suggests about 140 mA average from charge delta; the device's `current_avg` median was -130 mA (range -145 to -126 mA). |
| Visible framebuffer changes | 5 of 12 sampled intervals | Full framebuffer screenshots every 15 s in the same idle run. The Kindle clock and status bar can change; this is not a physical e-ink refresh count. |
| Wake to readable WAF | Not established | `powerd wakeUp` made `uiActive` true by the 8.8 s sample, but the lock screen still covered the WAF at 35 s. A physical swipe was needed. |

The device exposed battery counters under
`/sys/class/power_supply/max77796-battery/`. No panel refresh counter was found
in the available sysfs or debugfs paths. Repeat the Send and battery trials
before comparing small changes, and time a physical wake and unlock separately
if wake-to-readable is the target metric. Keep the pane, connectivity, charge
state, and sample interval the same for comparisons.

## Repeat before refresh tuning

On 2026-10-13, the same 0.6.9 package and current refresh settings were
measured again on an isolated 80×24 tmux pane. The Kindle was awake, kmux was
in the foreground, Wi-Fi and Tailscale were on, and the battery was
discharging. Run `python3 tests/e2e/kmux_e2e.py --perf-send --send-trials 5`
and `python3 tests/e2e/kmux_e2e.py --perf-idle --idle-minutes 10` to reproduce
the measurements. Those runs used overwriteable local paths
`target/e2e/perf-send-repeat.json` and `target/e2e/perf-idle-repeat.json`;
new runs use timestamped report names.

| Measure | Repeat result | Interpretation |
| --- | --- | --- |
| WAF Compose Send receipt | Five trials: 2.344, 2.405, 2.444, 2.482, 2.638 s; median 2.444 s | Measured from injected Enter to a matching `sent` receipt. Every command was verified as a line in the isolated pane. Includes gesture injection, SSH status polling, and backend work. |
| Daemon Compose Send receipt | Five trials: 2.518, 2.599, 2.651, 2.958, 5.588 s; median 2.651 s | Measured from the LIPC command to its matching receipt, then verified in the pane. Includes SSH and status polling. The 5.588 s trial shows a noticeable latency tail. |
| Idle battery | 725 to 701 mAh over 600.11 s; 64% to 62% | 41 samples at nominal 15 s intervals with a static pane. Charge delta implies about 144 mA. The `current_avg` median was -137 mA, ranging from -150 to -133 mA. All samples reported connected, active, and discharging. |
| Full framebuffer changes | 13 of 40 sampled intervals | Screenshot hashes changed in these intervals. System clock and status bar changes may account for some of them; this does not measure physical e-ink refreshes. |

The repeat idle estimate is close to the short baseline's roughly 140 mA, but
the battery started at a lower charge and these two runs are too few to resolve
small refresh-rate effects. The 15 s screenshot and SSH sampling also adds
measurement overhead. The wake-to-readable result remains unmeasured because
that test requires a physical unlock; it is separate from the refresh-rate
comparison. No refresh setting was changed for these runs.

## 0.6.10 repeat on 2026-10-14

The installed WAF script hash matched the 0.6.10 source. The same isolated
80×24 tmux fixture was used for five WAF Compose Send trials, five LIPC Send
trials, and a separate ten-minute idle run. All ten sent commands were
verified in the isolated pane. The idle run kept the fixture connected and the
WAF active in all 41 samples. The reports are
`target/e2e/perf-send-20261014T175643Z.json` and
`target/e2e/perf-idle-20261014T174023Z.json`.

| Measure | 0.6.10 result | Earlier 0.6.9 repeat |
| --- | --- | --- |
| WAF Compose Send receipt | 2.512, 2.523, 3.454, 3.633, 4.051 s; median 3.454 s | Median 2.444 s, five trials |
| Daemon Compose Send receipt | 2.427, 2.476, 2.678, 2.917, 3.039 s; median 2.678 s | Median 2.651 s, five trials |
| Idle battery | 24 mAh over 598.23 s; 44% to 42%; `current_avg` median -138 mA | 24 mAh over 600.11 s; 64% to 62%; `current_avg` median -137 mA |
| Full framebuffer changes | 11 of 40 sampled intervals | 13 of 40 sampled intervals |

The WAF Send timings were more variable in this run, while the idle current
and charge delta were close to the earlier repeat. The runs started at
different battery levels and package versions, so they do not isolate a
refresh-policy effect. The framebuffer hash includes system chrome and is
not a physical panel refresh counter. No refresh interval was tuned. The
recorder now checks the foreground app before accepting a frame, verifies
Send output directly in its isolated tmux pane, and writes timestamped reports.
