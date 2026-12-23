/* Turns each status snapshot into page updates. */

var renderTimer = null; /* e-ink can't repaint per-mousemove: throttle */
var lastWinSig = ""; /* skip rewriting the window-tab strip when unchanged */
var lastPromptSig = "";
var lastStateText = "";
var lastStateClass = "";
var lastStateHidden = false; /* plain "Live": badge overlay is hidden */

function queueRender() {
    if (renderTimer) {
        return;
    }
    renderTimer = setTimeout(function () {
        renderTimer = null;
        if (lastData) {
            safeRender(lastData);
        }
    }, 250);
}

function safeRender(data) {
    try {
        render(data);
    } catch (err) {
        /* A render failure must not silently blank the terminal — surface
           it so the state chip shows what went wrong. */
        setError("render error: " + (err && err.message ? err.message : err));
    }
}

/* A poll right after a key can read a snapshot written before tmux echoed.
   Only the terminal grid waits for it; tabs and copy mode still update. */
function isBeforeEcho(data) {
    if (expectChangeFrom !== null && Date.now() < expectChangeUntil &&
            visibleSig(data) === expectChangeFrom) {
        return true;
    }
    expectChangeFrom = null;
    return false;
}

/* True until the host being switched to is connected and has a screen. */
function awaitingHost(data, haveContent) {
    if (!awaitHost) { return false; }
    if (data.activeHost !== awaitHost || !data.connected || !haveContent) { return true; }
    awaitHost = "";
    lastPaintedRows = [];
    lastPaintedCols = 0;
    return false;
}

/* The screen, or blank rows so the terminal box never collapses (e.g.
   Offline before the first capture). */
function screenRows(data) {
    var rows = data.screen || [];
    if (rows.length) { return rows; }
    rows = [];
    while (rows.length < (data.rows || 24)) { rows.push(""); }
    return rows;
}

/* Plain Live needs no badge; the chip appears only for other states. */
function paintStateChip(data) {
    var chip = connectionChip(data, viewOffset);
    var el = byId("state");
    if (chip.text === lastStateText && chip.cls === lastStateClass &&
            chip.hidden === lastStateHidden) {
        return;
    }
    lastStateText = chip.text;
    lastStateClass = chip.cls;
    lastStateHidden = chip.hidden;
    if (!chip.hidden) { setState(chip.text, chip.cls); }
    if (el) {
        el.style.display = chip.hidden ? "none" : "";
        el.title = !chip.hidden && chip.jump ?
            "Jump to agent that needs input" : "Connection status";
    }
}

/* Rewrite the tab strip and Prompt panel only when their input changed. */
function refreshTabs(data) {
    var hosts = data.hosts || [];
    var sig = (data.activeHost || "") + "\n" + (data.session || "") + "\n";
    for (var i = 0; i < hosts.length; i++) {
        sig += (hosts[i].id || "") + ":" + (hosts[i].name || "") + ",";
    }
    sig += "\n" + (data.windows || []).join("\n");
    if (sig !== lastWinSig) {
        lastWinSig = sig;
        renderTabs(data);
    }
}

function refreshPrompt(data) {
    var info = currentPaneInfo(data);
    var sig = (info.cmd || "") + "\n" + (info.win || "");
    if (sig !== lastPromptSig) {
        lastPromptSig = sig;
        cmdHistIdx = -1;
        renderPromptPanel();
    }
}

function render(data) {
    var beforeEcho = isBeforeEcho(data);
    var leavingCopy = !!(lastData && lastData.copyMode && !data.copyMode);
    if (data.clipboard && data.clipboard !== lastClipFromDaemon) {
        lastClipFromDaemon = data.clipboard;
        copyToKindleClipboard(data.clipboard);
    }
    lastData = data;
    syncComposeStatus(data);
    syncSettings(data);
    paintDiagnose(data.diagnose);
    if (!data.configured) {
        setState("Setup needed", "state-error");
        setError(data.lastError || "Configure the proxy URL and token in Settings.");
        paintFullGrid([], data.cols || 80, data.rows || 24);
        showSetupSettings();
        return;
    }
    setError(data.lastError || "");

    var rows = screenRows(data);
    var sb = data.scrollback || [];
    var haveContent = screenHasContent(rows, sb);
    trackPane(data, haveContent);
    var hostPending = awaitingHost(data, haveContent);
    followScrollback(sb.length, haveContent);
    syncDaemonScroll(data);
    /* An empty scrollback is a wipe in transit: do not clamp to Live. */
    if (sb.length > 0 && viewOffset > sb.length) { viewOffset = sb.length; }
    /* Copy mode paints the proxy's frozen buffer, not local scrollback. */
    if (data.copyMode) { viewOffset = 0; }

    paintStateChip(data);
    if (!data.connected || data.altScreen) { clearMods(); }
    refreshTabs(data);
    refreshPrompt(data);

    if (leavingCopy && haveContent) { lastPaintedRows = []; }
    /* Hold the current grid rather than flash a stale or blank pane. The
       first paint has nothing to hold, so Connecting still gets a frame. */
    if (!lastPaintedRows.length || !(beforeEcho || hostPending || !haveContent)) {
        paintFullGrid(collectTermHtmlRows(data, viewOffset, rows, data.attrs || [], sb),
            data.cols || 80, viewportRows(data));
    }
    if (menuOpen) { renderWindowMenu(data); }
    if (filePickerOpen) { renderFilePicker(data); }
}

function connectionChip(data, offset) {
    var connected = !!(data && data.connected);
    var blockedN = 0;
    var st;
    var stClass;
    offset = offset || 0;
    if (!connected) {
        st = "Offline";
        stClass = "state-error";
    } else if (data.copyMode) {
        st = "Copy";
        stClass = "state-ok";
    } else if (data.altScreen) {
        st = "Alt";
        stClass = "state-ok";
    } else {
        blockedN = blockedAgentEntries(data).length;
        if (blockedN) {
            st = blockedN === 1 ? "Needs input" : ("Needs input \u00b7 " + blockedN);
            stClass = "state-blocked";
        } else {
            st = "Live";
            stClass = "state-ok";
        }
        if (offset > 0) {
            st += " \u00b7 " + offset + " back";
        }
    }
    return {
        text: st,
        cls: stClass,
        hidden: st === "Live",
        jump: blockedN > 0
    };
}

/* Tapping the chip jumps to a blocked agent when it says Needs input;
   otherwise it toggles the error popup. */
function wireStateChip() {
    byId("state").addEventListener("mousedown", function (ev) {
        if (ev.preventDefault) { ev.preventDefault(); }
        if (lastStateText.indexOf("Needs input") === 0) {
            afterPressFlash(jumpToBlockedAgent);
            return;
        }
        toggleErrPop();
    });
}
