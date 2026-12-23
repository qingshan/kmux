"""Repeatable measurements on an isolated Kindle/tmux fixture.

Run only through kmux_e2e.py. Reports are saved under target/e2e and contain
no proxy credentials or terminal content.
"""
import hashlib
import json
import os
import pwd
import statistics
import time
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path

from PIL import Image
from kindle_e2e import wait_for
from kindle_e2e.vision import ocr, visible, wait_text

from kmux_e2e import KindleE2E, ROOT
from kindle_lib import PROXY_HOST, tmux_cmd, tmux_server
from kindle_demo import chrome_present


OUT = ROOT / "target/e2e"


def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n")


def fixture(test, name):
    page = test.page
    test.tmux(name, lambda host, socket: tmux_server(
        host, socket, "main", "exec bash --noprofile --norc -i", "shell"))
    tmux_cmd(test._proxy_host, name, "resize-window", "-t", "main:shell", "-x", "80", "-y", "24")
    test.hosts([{"id": name, "name": "Performance fixture",
                 "target": "local:" + pwd.getpwuid(os.getuid()).pw_name,
                 "session": "main", "tmuxSocket": name}])
    page.command({"op": "host", "id": name})
    page.expect(lambda s: s.get("connected") and s.get("activeHost") == name,
                "isolated performance pane", timeout=60)
    draft = page.snapshot().get("composeDraft") or ""
    if draft and not draft.startswith("echo kmuxperf"):
        raise RuntimeError("an unrelated Compose draft is present; leave it untouched")
    if draft:
        page.command({"op": "draft_clear"})
        page.expect(lambda s: not s.get("composeDraft"), "clear prior test draft")
    if test.device.active_app() != test.device.app_id:
        test.device.open()
    if test.device.active_app() != test.device.app_id or not chrome_present(test.device.screenshot()):
        raise RuntimeError("kmux WAF is not visible; unlock and open it before measuring")
    return page


def selected_pane_id(state):
    """Find the active pane using the status format consumed by the WAF."""
    for row in state.get("panes", []):
        fields = row.split()
        if len(fields) >= 8 and fields[0] == "P" and fields[1] == state.get("session") \
                and fields[-1] == "1":
            return fields[3]
    raise RuntimeError("isolated fixture has no selected pane")


def send_trials(page, count, report):
    if count < 1:
        raise ValueError("--send-trials must be positive")
    path = OUT / ("perf-send-" + report["run_id"] + ".json")
    for method in ("waf", "lipc"):
        for index in range(count):
            marker = "kmuxperf{}{}{}".format(method, os.getpid(), index)
            if method == "waf":
                # Open Compose afresh; the previous Send may have closed its overlay.
                if visible(ocr(page.device.screenshot()), "Send text to terminal"):
                    page.tap(1170, 248, pause=300)
                page.command({"op": "draft_clear"})
                page.expect(lambda s: not s.get("composeDraft"), "empty test draft")
                for attempt in range(2):
                    page.gesture("tap 400 550\nsleep 100\ntap 400 550\nsleep 500")
                    try:
                        wait_text(page.device, "Send text to terminal", timeout=4)
                        break
                    except AssertionError:
                        if attempt:
                            raise
                page.tap(400, 330, pause=250)
                page.type("echo " + marker, pause=100)
                page.expect(lambda s: s.get("composeDraft") == "echo " + marker,
                            "Compose draft reached daemon", timeout=15)
                old_id = (page.snapshot().get("composeReceipt") or {}).get("id")
                started = time.monotonic()
                page.press("Return", pause=0)
                receipt = page.expect(
                    lambda s: (s.get("composeReceipt") or {}).get("state") == "sent"
                    and (s.get("composeReceipt") or {}).get("id") != old_id,
                    "WAF Send receipt", timeout=40)
            else:
                request_id = "perf-{}-{}".format(os.getpid(), index)
                state = page.snapshot()
                started = time.monotonic()
                page.command({"op": "compose_send", "id": request_id,
                              "text": "echo " + marker, "enter": True,
                              "expected_machine": state["activeHost"],
                              "expected_pane": selected_pane_id(state)})
                receipt = page.expect(
                    lambda s: (s.get("composeReceipt") or {}).get("state") == "sent"
                    and (s.get("composeReceipt") or {}).get("id") == request_id,
                    "LIPC Send receipt", timeout=40)
            receipt_s = round(time.monotonic() - started, 3)
            capture = lambda: tmux_cmd(PROXY_HOST, report["fixture"], "capture-pane", "-p",
                                       "-t", "main:shell", "-S", "-100").stdout
            wait_for(capture,
                     lambda captured: any(line.strip() == marker for line in captured.splitlines()),
                     "Send output reached isolated pane", timeout=30, interval=1)
            row = {"method": method, "trial": index + 1,
                   "receipt_s": receipt_s,
                   "draft_cleared": receipt.get("composeDraft") == ""}
            report["trials"].append(row)
            save(path, report)
            print("{} trial {}: {:.3f} s".format(method, index + 1, receipt_s), flush=True)
            time.sleep(1)
    for method in ("waf", "lipc"):
        values = [row["receipt_s"] for row in report["trials"] if row["method"] == method]
        report["summary"][method] = {"median_s": statistics.median(values),
                                      "min_s": min(values), "max_s": max(values)}
    save(path, report)
    print("send report:", path, flush=True)


def idle_samples(page, device, minutes, report):
    if minutes < 1:
        raise ValueError("--idle-minutes must be positive")
    page.press("Escape", pause=300)
    time.sleep(15)
    start = time.monotonic()
    count = minutes * 4 + 1
    path = OUT / ("perf-idle-" + report["run_id"] + ".json")
    for index in range(count):
        state = page.snapshot()
        battery = device.battery()
        image = Image.open(BytesIO(device.screenshot())).convert("L")
        row = {"elapsed_s": round(time.monotonic() - start, 2),
               "battery": battery, "frame_sha256": hashlib.sha256(image.tobytes()).hexdigest(),
               "connected": state.get("connected"), "ui_active": state.get("uiActive"),
               "active_host_matches": state.get("activeHost") == report["fixture"]}
        report["samples"].append(row)
        save(path, report)
        print("idle {}/{}: {:.0f}s, {}%, {}".format(index, count - 1,
              row["elapsed_s"], battery.get("capacity"), battery.get("status")), flush=True)
        if index < count - 1:
            time.sleep(max(0, start + (index + 1) * 15 - time.monotonic()))
    rows = report["samples"]
    report["summary"] = {
        "elapsed_s": round(rows[-1]["elapsed_s"] - rows[0]["elapsed_s"], 2),
        "charge_delta_mah": int(rows[0]["battery"]["charge_now"]) - int(rows[-1]["battery"]["charge_now"]),
        "frame_changes": sum(a["frame_sha256"] != b["frame_sha256"]
                             for a, b in zip(rows, rows[1:])),
        "current_avg_median_ma": statistics.median(
            int(row["battery"]["current_avg"]) for row in rows),
    }
    save(path, report)
    print("idle report:", path, flush=True)


def main(args):
    name = "kmux-perf-{}".format(os.getpid())
    with KindleE2E() as test:
        package = json.loads((ROOT / "kpm/manifest.json").read_text())
        # One digest over every packaged script, in name order.
        scripts = sorted(path.name for path in (ROOT / "kpm/waf").glob("*.js"))
        local_waf = hashlib.sha256(
            b"".join((ROOT / "kpm/waf" / name).read_bytes() for name in scripts)).hexdigest()
        device_waf = test.device.ssh(
            "cd /mnt/us/kmux/waf && cat " + " ".join(scripts) + " | sha256sum").stdout.split()[0]
        now = datetime.now(timezone.utc)
        common = {"date_utc": now.isoformat(), "run_id": now.strftime("%Y%m%dT%H%M%SZ"),
                  "fixture": name, "source_package": ".".join(map(str, package["version"])),
                  "waf_matches_source": device_waf == local_waf,
                  "device_waf_sha256": device_waf, "interval_s": 15,
                  "pane_size": "80x24"}
        page = fixture(test, name)
        if args.perf_send:
            send_trials(page, args.send_trials, {**common, "trials": [], "summary": {}})
        if args.perf_idle:
            idle_samples(page, test.device, args.idle_minutes,
                         {**common, "samples": [], "summary": {}})
