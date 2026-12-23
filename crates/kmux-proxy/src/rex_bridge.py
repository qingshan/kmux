"""Private SSH stdio transport for a Rex server, built on the documented CLI.

Rex does not document its socket framing, so each request runs `rex` with an
argument list; no shell is involved. Requests and replies are JSON lines.
Python 3 and Rex are required on the configured machine.

argv: SERVER ("" for the account's own server) and MODE ("events"/"metadata").
"""
import json
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import threading
import time

server = sys.argv[1]
mode = sys.argv[2]
TERMINAL = "com.superlogical.terminal"
CAPTURE_BYTES = 256 * 1024
CAPTURE_LINES = 524
output_lock = threading.Lock()
child_lock = threading.Lock()
children = set()
closing = False
ready = threading.Event()
holder = None

# attach_all lets a script read every session without joining any of them.
INVENTORY = """
local list = assert(rex.call("session.attach_all", {event_scope = "session"}))
local out = {}
for _, s in ipairs(list.sessions or {}) do
  local view = rex.call("session.view", {session_id = s.session_id})
  if view then
    local windows = {}
    for _, w in ipairs(view.windows or {}) do
      local blocks = {}
      for _, l in ipairs(w.layers or {}) do
        for _, b in ipairs(l.blocks or {}) do
          if b.creator_name == "com.superlogical.terminal" then
            local target = {session_id = s.session_id, block_id = b.block_id}
            local p = rex.call("com.superlogical.terminal.process", target)
            local st = rex.call("com.superlogical.terminal.program_status", target)
            blocks[#blocks + 1] = {id = b.block_id,
              process = p and (p.foreground or p.child), records = st and st.records}
          end
        end
      end
      windows[#windows + 1] = {id = w.window_id, label = w.label,
        focused = w.focused_block_id, blocks = blocks}
    end
    out[#out + 1] = {id = s.session_id, label = view.label or s.label, windows = windows}
  end
end
return {sessions = out}
"""

# Scrollback can reach 64 MiB: ask for one byte, then read only the tail.
CAPTURE = """
local a = rex.args
assert(rex.call("session.attach_all", {event_scope = "session"}))
local target = {session_id = a.session, block_id = a.block}
local size = assert(rex.call("com.superlogical.terminal.size", target))
target.args = {format = "vt", extra_cursor = true, max_bytes = 1}
local first = assert(rex.call("com.superlogical.terminal.format", target))
if not first.id then
  return {text = first.content, rows = size.rows, partial = false}
end
local start = math.max(0, first.total - a.bytes)
local offset, parts = start, {}
while offset < first.total do
  target.args = {id = first.id, offset = offset, max_bytes = 983040}
  local part = assert(rex.call("com.superlogical.terminal.blob_read", target))
  if #part.data == 0 then break end
  parts[#parts + 1] = part.data
  offset = offset + #part.data
end
return {text = table.concat(parts), rows = size.rows, partial = start > 0}
"""

# Rex sizes a block for the attached client that owns it. This client stays
# connected while kmux shows the block; when it exits, Rex hands the block (and
# its size) back to the next client in line.
HOLD = """
local a = rex.args
assert(rex.call("session.attach", {session_id = a.session}))
assert(rex.call("session.own_block",
  {session_id = a.session, block_ids = {a.block}, mode = "take"}))
assert(rex.call("com.superlogical.terminal.resize",
  {session_id = a.session, block_id = a.block, args = {columns = a.cols, rows = a.rows}}))
print("kmux-held")
rex.every(60000, function() end)
"""


def emit(value):
    # RPC replies and invalidations share stdout, but never a partial JSON line.
    with output_lock:
        print(json.dumps(value), flush=True)


def find_rex():
    found = shutil.which("rex")
    if found:
        return found
    for candidate in ("~/.local/bin/rex", "/usr/local/bin/rex", "/opt/homebrew/bin/rex"):
        candidate = os.path.expanduser(candidate)
        if os.access(candidate, os.X_OK):
            return candidate
    raise RuntimeError("Rex is unavailable: no rex executable was found")


def prepare_environment():
    # An inherited pane, client or server must never redirect kmux's requests.
    for name in ("REX_BLOCK", "REX_CLIENT", "REX_SERVER", "REX_SESSION"):
        os.environ.pop(name, None)
    # Only ensure_server() may start a server.
    os.environ["REX_AUTOSTART"] = "0"
    # sudo and some SSH sessions omit the directory holding the user's socket.
    runtime = "/run/user/%d" % os.getuid()
    if not os.environ.get("XDG_RUNTIME_DIR") and os.path.isdir(runtime):
        os.environ["XDG_RUNTIME_DIR"] = runtime


def command(*args):
    return [rex] + (["-S", server] if server else []) + list(args)


def run(*args, stdin=None):
    try:
        done = subprocess.run(command("--timeout", "5s", *args), input=stdin, timeout=7,
                              stdin=subprocess.DEVNULL if stdin is None else None,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              encoding="utf-8", errors="replace")
    except subprocess.TimeoutExpired:
        raise RuntimeError("Rex request timed out")
    if done.returncode == 4:
        raise RuntimeError("Rex server disconnected")
    if done.returncode:
        lines = [line.strip() for line in done.stderr.splitlines() if line.strip()]
        raise RuntimeError(lines[0] if lines else "Rex request failed")
    return done.stdout


def script(code, **args):
    return json.loads(run("do", "--json", "--args", json.dumps(args), "-e", code))


def call(method, session, block=None, args=None):
    request = {"session_id": session}
    if block:
        request["block_id"] = block
    if args:
        request.update({"args": args} if block else args)
    # stdin keeps large pastes clear of the argument length limit.
    return json.loads(run("api", "call", "-s", session, method, "-", stdin=json.dumps(request)))


def start_child(args):
    with child_lock:
        if closing:
            raise RuntimeError("Rex bridge is closing")
        child = subprocess.Popen(command(*args), stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        children.add(child)
    return child


def stop_child(child):
    with child_lock:
        children.discard(child)
    if child.poll() is None:
        child.kill()
    child.wait()
    child.stdout.close()


def ensure_server():
    """Start the account's persistent server; an explicit one is managed elsewhere."""
    try:
        run("api", "call", "server.version")
        return
    except RuntimeError:
        if server:
            raise
    # `server start` detaches, so the server outlives this SSH bridge.
    subprocess.run([rex, "server", "start"], stdin=subprocess.DEVNULL,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
    run("api", "call", "server.version")


def window_name(window):
    label = window.get("label") or ""
    if label and label != "Window " + window["id"][-8:]:
        return label
    # Rex shows the running program for a tab nobody has named.
    blocks = window["blocks"]
    focused = [b for b in blocks if b["id"] == window.get("focused")] or blocks
    return ((focused[0].get("process") or {}).get("name") if focused else "") or label


def inventory():
    sessions, tabs, panes = [], [], []
    # Lua cannot tell an empty list from an empty object, hence the `or []`.
    for session in script(INVENTORY).get("sessions") or []:
        sessions.append({"id": session["id"], "name": session["label"]})
        for window in session.get("windows") or []:
            window["blocks"] = window.get("blocks") or []
            tabs.append({"id": window["id"], "session": session["id"],
                         "name": window_name(window)})
            for block in window["blocks"]:
                process = block.get("process") or {}
                root = [r for r in block.get("records") or [] if not r.get("id")]
                panes.append({"id": block["id"], "tab": window["id"],
                              "session": session["id"],
                              "command": process.get("name") or "",
                              "cwd": process.get("cwd") or "",
                              "status": root[0] if root else None})
    return {"sessions": sessions, "tabs": tabs, "panes": panes}


def carry_styles(lines):
    """Make each line self-contained: a style can span lines, but kmux may cut there."""
    active = ""
    out = []
    for line in lines:
        out.append(active + line)
        for sgr in re.findall(r"\x1b\[[0-9;:]*m", line):
            if sgr in ("\x1b[0m", "\x1b[m"):
                active = ""
            else:
                active = sgr if sgr.startswith("\x1b[0;") else active + sgr
    return out


def capture(params):
    raw = script(CAPTURE, session=params["session"], block=params["pane"], bytes=CAPTURE_BYTES)
    text = raw["text"]
    cursor = None
    final = re.search(r"\x1b\[(\d+);(\d+)H$", text)
    if final:
        text = text[:final.start()]
        cursor = {"x": int(final.group(2)) - 1, "y": int(final.group(1)) - 1}
    lines = text.replace("\r\n", "\n").split("\n")
    if raw["partial"]:
        lines = lines[1:]  # The tail starts at an arbitrary byte.
    lines = carry_styles(lines)[-CAPTURE_LINES:]
    return {"text": "\n".join(lines) + "\n", "cursor": cursor, "rows": raw["rows"]}


def release():
    global holder
    if holder:
        stop_child(holder)
        holder = None


def fit(params):
    """Own the block at the requested size until another block is selected."""
    global holder
    release()
    args = {"session": params["session"], "block": params["pane"],
            "cols": params["cols"], "rows": params["rows"]}
    child = start_child(["do", "--args", json.dumps(args), "-e", HOLD])
    if select.select([child.stdout], [], [], 5)[0] and b"kmux-held" in child.stdout.readline():
        holder = child
        return {}
    stop_child(child)
    raise RuntimeError("Rex did not give kmux the terminal size")


def create_session(params):
    # A one-window layout is what `rex new` creates. The API takes the label as
    # data, so a name starting with "-" cannot be read as an option.
    shell = {"block": {"flavor": TERMINAL + ".shell"}}
    request = {"label": params["name"], "initial_windows": [{"layout": shell}]}
    return {"id": json.loads(run("api", "call", "session.create", "-",
                                 stdin=json.dumps(request)))["session_id"]}


def create_tab(params):
    args = ["window", "new", "-s", params["session"], "--focus=false", "--json"]
    if params.get("cwd"):
        args += ["-c", params["cwd"]]
    return {"id": json.loads(run(*args))["window_id"]}


def send_key(params):
    run("send-key", "-s", params["session"], "-b", params["pane"], "--", params["key"])
    return {}


METHODS = {
    "ping": lambda p: {},
    "inventory": lambda p: inventory(),
    "capture": capture,
    "fit": fit,
    "text": lambda p: call(TERMINAL + ".write", p["session"], p["pane"], {"data": p["text"]}),
    "key": send_key,
    "create_session": create_session,
    "create_tab": create_tab,
    "close_tab": lambda p: call("session.close_window", p["session"], args={"window_id": p["tab"]}),
}

SESSION_EVENTS = {"session_label_changed", "session_view_changed", "active_window_changed",
                  "window_created", "window_closed", "window_label_changed",
                  "block_created", "block_closed"}
BLOCK_EVENTS = {"process_changed", "pwd_changed", "program_status_changed",
                "program_status_removed"}


def is_change(event):
    """True for inventory changes. Client events are ignored: every request made
    here is itself a client, so reacting to them would never settle."""
    kind = event.get("type")
    if kind in ("session_created", "session_destroyed", "session_moved"):
        return True
    if kind != "session_event":
        return False
    inner = (event.get("payload") or {}).get("event") or {}
    if inner.get("type") == "block_event":
        return (inner.get("payload") or {}).get("name") in BLOCK_EVENTS
    return inner.get("type") in SESSION_EVENTS


def subscribe():
    delay = 1
    while not closing:
        child = None
        try:
            child = start_child(["events", "--all", "--json"])
            # The stream has no acknowledgement. Probe until it reports the
            # probe's own client joining; events after that are not lost.
            deadline = time.monotonic() + 5
            while not select.select([child.stdout], [], [], 0.05)[0]:
                if time.monotonic() > deadline:
                    raise RuntimeError("event stream did not start")
                run("api", "call", "server.version")
            emit({"kmux_event": "ready"})
            ready.set()
            delay = 1
            for line in child.stdout:
                if is_change(json.loads(line)):
                    emit({"kmux_event": "changed"})
        except Exception:
            pass
        finally:
            if child:
                stop_child(child)
        if closing:
            return
        emit({"kmux_event": "offline"})
        ready.set()
        time.sleep(delay)
        delay = min(delay * 2, 30)


def close(*_):
    """Never leave a size holder behind: it would pin the user's terminal."""
    global closing
    closing = True
    for child in list(children):
        try:
            child.kill()
        except OSError:
            pass
    os._exit(0)


for name in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
    signal.signal(name, close)

try:
    rex = find_rex()
    prepare_environment()
    ensure_server()
except Exception as error:
    startup_error = str(error)
else:
    startup_error = ""
    if mode == "events":
        threading.Thread(target=subscribe, daemon=True).start()
        # Subscribe before bootstrap; failure permits RPC/polling fallback.
        ready.wait(6)

try:
    for line in sys.stdin:
        try:
            if startup_error:
                raise RuntimeError(startup_error)
            request = json.loads(line)
            emit({"result": METHODS[request["method"]](request.get("params") or {})})
        except Exception as error:
            emit({"error": {"message": str(error)}})
finally:
    close()
