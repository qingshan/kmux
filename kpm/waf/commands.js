/* One-way commands to kmuxd and the status.json polling that shows their result. */

var KMUX_ID = "dev.qingshan.kmuxd";
var lastData = null;
var refreshTimer = null;

var expectChangeFrom = null; /* visibleSig before an input; ignore stale polls */
var expectChangeUntil = 0;
var pokeTimer = null;
var pokeRemaining = 0;

function sendCmd(op) {
    if (op && (op.op === "text" || op.op === "key" || op.op === "compose_send" ||
            op.op === "copy_mode" || op.op === "copy_search")) {
        var pane = currentPaneInfo(lastData);
        op.expected_pane = pane.id || null;
        op.expected_machine = (lastData && lastData.activeHost) || "";
    }
    var ok = sendJsonCmd(KMUX_ID, op);
    if (ok && op) {
        var kind = op.op;
        if (kind === "key" || kind === "text") {
            /* Capture the pre-input screen once per burst so a stale
               status.json (tmux has not echoed yet) cannot flash the old
               frame over the first character. Window/pane switches must
               not use this gate — it skipped tab redraws for 2s and
               looked like copy mode had locked the session. */
            if (expectChangeFrom === null) {
                expectChangeFrom = visibleSig(lastData);
            }
            expectChangeUntil = Date.now() + 900;
            pokeScreen();
        } else if (kind === "window" || kind === "pane" ||
                kind === "new_window" || kind === "next_window" ||
                kind === "prev_window" || kind === "kill_window" ||
                kind === "detach" || kind === "session" ||
                kind === "new_session" || kind === "host" || kind === "host_session" || kind === "host_pane") {
            expectChangeFrom = null;
            pokeScreen();
        } else if (kind === "compose_send" || kind === "draft_set" || kind === "draft_clear" ||
                kind === "place_toggle" || kind === "list_files" || kind === "copy_mode" ||
                kind === "watch_start") {
            /* Refresh status.json for the picker / WAF reopen; do not
               treat this as typed input waiting for a terminal echo. */
            pokeScreen();
        }
    }
    return ok;
}

function fetchStatusJson() {
    pollStatusJson(safeRender, "status.json missing - is kmuxd running? Tap the Home screen icon to reopen.");
}

/* Cursor + live rows + scroll offset: enough to tell "tmux has not
   echoed this key yet" from "the screen moved". */
function visibleSig(data) {
    if (!data) {
        return "";
    }
    return String(data.cursorX || 0) + "," + String(data.cursorY || 0) + "," +
        String(data.scrollOffset || 0) + "," +
        (data.connected ? "1" : "0") + "," +
        (data.copyMode ? "C" : "L") + "," +
        (data.windows ? data.windows.join("|") : "") + "," +
        (data.screen ? data.screen.join("\n") : "");
}

/* One refresh chain per input burst. New keys extend the chain without
   postponing a pending read or allocating six timers per keystroke. */
function pokeScreen() {
    pokeRemaining = 6;
    if (pokeTimer !== null) { return; }
    function tick() {
        pokeTimer = null;
        fetchStatusJson();
        pokeRemaining -= 1;
        if (pokeRemaining > 0) {
            pokeTimer = setTimeout(tick, pokeRemaining > 3 ? 180 : 400);
        }
    }
    pokeTimer = setTimeout(tick, 70);
}

function startAutoRefresh() {
    if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
    }
    function tick() {
        fetchStatusJson();
        // kmuxd already captures inventory with its background snapshots.
        // An extra list action queues another network request ahead of input.
        var ms = (lastData && lastData.uiActive === false) ? 5000 :
            ((lastData && lastData.eventUpdates) ? 500 :
            ((lastData && (lastData.connected || lastData.copyMode)) ? 750 : 2500));
        refreshTimer = setTimeout(tick, ms);
    }
    tick();
}
