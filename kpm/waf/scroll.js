/* Local scrollback: per-pane offsets, paging, dragging, search, and command jumps. */

var viewOffset = 0; /* rows back into the scrollback (0 = live screen) */
var lastDaemonOffset = -1; /* offset we last sent / acked; stale polls
                              with a different value are ignored */
var awaitingScroll = false; /* until the daemon reports the offset we sent.
                              There is no deadline: a busy Kindle can take
                              seconds, and this page's position is the right one */
var lastScrollRevision = 0;
var lastSbLen = -1; /* previous scrollback length; grow viewOffset with it */
var paneOffsets = {}; /* paneKey -> { off, sb } so switch/create/close
                         restores a pane that was in scrollback */
var lastPaneKey = "";
var pendingRestore = null; /* saved offset while recapture sb is empty */
var switchPending = false; /* window/pane op in flight: paint Live until
                              the destination pane id is known */
var leavingPane = ""; /* pane a switch is leaving; its saved offset is kept
                         while polls still show it at Live */
var leavingUntil = 0; /* a switch that has not landed by now is not coming */
var awaitHost = ""; /* host id we switched to; hold paint until connected */
var dragActive = false; /* a terminal drag is in progress (suppresses the
                           keyboard click + the poll's offset sync) */
var dragEndAt = 0; /* the click after a drag is suppressed only until this
                      deadline, so a lost mouseup can't block the keyboard */
var dragMoved = false; /* the current touch moved far enough to scroll - not a tap */
var lastTermTapAt = 0;

function leavingPaneNow() {
    return !!leavingPane && leavingPane === lastPaneKey && Date.now() < leavingUntil;
}

/* Save this pane's scrollback, then show Live immediately so the 80x24
   frame never collapses while switch/create/close recaptures. Destination
   offset is restored when its pane id arrives. */
function beginPaneSwitch() {
    if (lastPaneKey && lastSbLen > 0 && !leavingPaneNow()) {
        paneOffsets[lastPaneKey] = { off: viewOffset, sb: lastSbLen };
    }
    leavingPane = lastPaneKey;
    leavingUntil = Date.now() + 5000;
    viewOffset = 0;
    lastDaemonOffset = 0;
    cmdHistIdx = -1;
    pendingRestore = { off: 0, sb: -1 };
    switchPending = true;
}

/* Each pane keeps its own scrollback offset until Live. A switch, create, or
   close wipes the model (empty scrollback) and then recaptures it, so save the
   offset of the pane being left and restore it when the new one has content.
   Run once per snapshot, before followScrollback. */
function trackPane(data, haveContent) {
    if (lastPaneKey && lastSbLen > 0 && !pendingRestore && !switchPending && !data.copyMode &&
            !leavingPaneNow()) {
        paneOffsets[lastPaneKey] = { off: viewOffset, sb: lastSbLen };
    }
    var key = paneKey(data);
    if (key && key !== lastPaneKey) {
        /* Pane-id keys are stable; window-index keys are a fallback until
           list-panes lands. Carry the offset across that rename only on
           the same host (not across a host switch). */
        var sameHost = key.indexOf("/") >= 0 && lastPaneKey.indexOf("/") >= 0 &&
            key.split("/")[0] === lastPaneKey.split("/")[0];
        if (!paneOffsets[key] && lastPaneKey.indexOf(":w:") !== -1 && sameHost &&
                paneOffsets[lastPaneKey]) {
            paneOffsets[key] = paneOffsets[lastPaneKey];
        }
        lastPaneKey = key;
        leavingPane = "";
        pendingRestore = paneOffsets[key] || { off: 0, sb: -1 };
        switchPending = false;
        cmdHistIdx = -1;
    } else if (switchPending && key) {
        /* Pane list has not caught up: this is still the source key on a
           new screen. Do not restore the source offset onto it. */
        pendingRestore = { off: 0, sb: -1 };
        if (haveContent) { switchPending = false; }
    }
    if (switchPending) { viewOffset = 0; }
}

/* Keep the same lines in view as the scrollback grows, and apply a pending
   restore. A shrinking or empty scrollback is a wipe in transit: hold the
   offset until the recapture lands. */
function followScrollback(length, haveContent) {
    if (pendingRestore) {
        if (!haveContent) { return; }
        viewOffset = pendingRestore.off || 0;
        if (viewOffset > 0 && pendingRestore.sb >= 0 && length > pendingRestore.sb) {
            viewOffset += length - pendingRestore.sb;
        }
        lastSbLen = length;
        lastDaemonOffset = viewOffset;
        awaitingScroll = true;
        sendCmd({ op: "scroll_to", offset: viewOffset });
        pendingRestore = null;
        return;
    }
    if (length < lastSbLen && viewOffset > 0) { return; }
    if (viewOffset > 0 && lastSbLen > 0 && length > lastSbLen) {
        viewOffset += length - lastSbLen;
        lastDaemonOffset = viewOffset;
    }
    lastSbLen = length;
}

function resetToLive() {
    cmdHistIdx = -1;
    viewOffset = 0;
    lastDaemonOffset = 0;
    awaitingScroll = false;
    pendingRestore = null;
    switchPending = false;
    awaitHost = "";
    if (lastPaneKey) {
        paneOffsets[lastPaneKey] = { off: 0, sb: lastSbLen };
    }
}

/* Jump the WAF scrollback view to an exact offset (clamped). Used by
   dragging, arrows, and search; the pane itself is never touched. */
function scrollToOffset(offset) {
    viewOffset = Math.max(0, offset);
    lastDaemonOffset = viewOffset;
    awaitingScroll = true;
    if (lastPaneKey && lastSbLen > 0) {
        paneOffsets[lastPaneKey] = { off: viewOffset, sb: lastSbLen };
    }
    sendCmd({ op: "scroll_to", offset: viewOffset });
    queueRender();
}

function syncDaemonScroll(data) {
    if (data.copyMode || dragActive || typeof data.scrollOffset !== "number") { return; }
    var revision = data.scrollRevision || 0;
    var dOff = data.scrollOffset;
    if (revision < lastScrollRevision) { return; } // an older file poll
    if (revision > lastScrollRevision && !pendingRestore && !switchPending) {
        // Button actions are authoritative in both directions, including Live.
        lastScrollRevision = revision;
        lastDaemonOffset = dOff;
        viewOffset = dOff;
        awaitingScroll = false;
        return;
    }
    if (dOff === lastDaemonOffset) { awaitingScroll = false; }
    // Keep the old stale-poll protection for locally driven touch scrolling.
    if (!awaitingScroll && !pendingRestore && !switchPending && dOff > viewOffset) {
        lastDaemonOffset = dOff;
        viewOffset = dOff;
    }
}

/* The on-screen arrows move one row. Oasis page buttons move the remote
   terminal height; copy mode keeps its tmux-native movement. */
function scrollStep() {
    return 1;
}

function scrollMax() {
    return (lastData && lastData.scrollback) ? lastData.scrollback.length : 0;
}

function terminalPageRows() {
    return (lastData && lastData.rows > 0) ? lastData.rows : 24;
}

function syncScrollPage() {
    sendCmd({ op: "scroll_page", rows: terminalPageRows() });
}

function scrollUp() {
    if (lastData && lastData.copyMode) {
        sendCmd({ op: "key", key: "ScrollUp" });
        return;
    }
    scrollToOffset(Math.min(scrollMax(), viewOffset + scrollStep()));
}

function scrollDown() {
    if (lastData && lastData.copyMode) {
        sendCmd({ op: "key", key: "ScrollDown" });
        return;
    }
    scrollToOffset(Math.max(0, viewOffset - scrollStep()));
}

function scrollPageUp() {
    if (lastData && lastData.copyMode) {
        sendCmd({ op: "key", key: "ScrollUp" });
        return;
    }
    scrollToOffset(Math.min(scrollMax(), viewOffset + terminalPageRows()));
}

function scrollPageDown() {
    if (lastData && lastData.copyMode) {
        sendCmd({ op: "key", key: "ScrollDown" });
        return;
    }
    scrollToOffset(Math.max(0, viewOffset - terminalPageRows()));
}

function scrollBottom() {
    cmdHistIdx = -1;
    if (lastData && lastData.copyMode) {
        sendCmd({ op: "key", key: "ScrollBottom" });
        return;
    }
    scrollToOffset(0);
}

function pageHasMatch(hist, start, n, needle) {
    var i;
    var end = start + n;
    if (start < 0) {
        start = 0;
    }
    if (end > hist.length) {
        end = hist.length;
    }
    for (i = start; i < end; i++) {
        if (String(hist[i] || "").toLowerCase().indexOf(needle) !== -1) {
            return true;
        }
    }
    return false;
}

/* dir "back" = older history; "fwd" = toward live. Move a full screen
   (24 lines) at a time until a page contains a match, then highlight. */
function searchScrollback(dir) {
    var box = byId("f-scroll-search");
    var q = box ? (box.value || "").replace(/^\s+|\s+$/g, "") : "";
    if (q && lastData && lastData.copyMode) {
        sendCmd({ op: "copy_search", query: q, backwards: dir === "back" });
        return;
    }
    if (!q) {
        searchNeedle = "";
        if (lastData) {
            safeRender(lastData);
        }
        return;
    }
    searchNeedle = q.toLowerCase();
    if (!lastData) {
        return;
    }
    var rows = lastData.screen || [];
    var sb = lastData.scrollback || [];
    var hist = sb.slice().reverse().concat(rows);
    var total = hist.length;
    var rowN = lastData.rows || rows.length || 24;
    var maxOff = sb.length;
    var off = viewOffset;
    var next;
    if (dir === "fwd") {
        while (off > 0) {
            next = off - rowN;
            if (next < 0) {
                next = 0;
            }
            if (pageHasMatch(hist, total - next - rowN, rowN, searchNeedle)) {
                scrollToOffset(next);
                return;
            }
            if (next === off) {
                break;
            }
            off = next;
        }
    } else {
        while (off < maxOff) {
            next = off + rowN;
            if (next > maxOff) {
                next = maxOff;
            }
            if (pageHasMatch(hist, total - next - rowN, rowN, searchNeedle)) {
                scrollToOffset(next);
                return;
            }
            if (next === off) {
                break;
            }
            off = next;
        }
    }
    safeRender(lastData);
}

function clearScrollSearch() {
    var box = byId("f-scroll-search");
    if (box) {
        box.value = "";
    }
    searchNeedle = "";
    if (lastData) {
        safeRender(lastData);
    }
    keepCaptureFocus();
}

function jumpToCmd(histIdx, total, rowN) {
    cmdHistIdx = histIdx;
    var off = total - (histIdx + rowN);
    if (off < 0) {
        off = 0;
    }
    var max = (lastData && lastData.scrollback) ? lastData.scrollback.length : 0;
    if (off > max) {
        off = max;
    }
    scrollToOffset(off);
}

/* Same motion as tmux M-Up / M-Down: previous/next command after a
   shell prompt, then highlight that command. */
function selectCmd(dir) {
    if (!lastData) {
        return;
    }
    var rows = lastData.screen || [];
    var sb = lastData.scrollback || [];
    var hist = sb.slice().reverse().concat(rows);
    var total = hist.length;
    var rowN = lastData.rows || rows.length || 24;
    var i;
    var start;
    if (dir === "prev") {
        start = cmdHistIdx >= 0 ? cmdHistIdx - 1 : (total - viewOffset - 1);
        for (i = start; i >= 0; i--) {
            if (promptCmdHits(hist[i])) {
                jumpToCmd(i, total, rowN);
                keepCaptureFocus();
                return;
            }
        }
    } else {
        start = cmdHistIdx >= 0 ? cmdHistIdx + 1 : (total - viewOffset - rowN);
        for (i = start; i < total; i++) {
            if (promptCmdHits(hist[i])) {
                jumpToCmd(i, total, rowN);
                keepCaptureFocus();
                return;
            }
        }
        cmdHistIdx = -1;
        scrollBottom();
    }
    keepCaptureFocus();
}

function wireTerminalDrag() {
    var term = byId("term");
    if (!term) {
        return;
    }
    var dragStartY = null;
    var dragStartOffset = 0;
    term.addEventListener("touchstart", function (ev) {
        if (ev.touches && ev.touches.length) {
            dragStartY = ev.touches[0].clientY || 0;
            dragStartOffset = viewOffset;
        }
        dragActive = false;
        dragMoved = false;
    });
    term.addEventListener("mousedown", function (ev) {
        if (composeVisible()) {
            cancelCompose();
            if (ev.stopPropagation) { ev.stopPropagation(); }
            return;
        }
        var now = Date.now();
        if (now - lastTermTapAt < 450) {
            lastTermTapAt = 0;
            showCompose();
            if (ev.stopPropagation) { ev.stopPropagation(); }
            return;
        }
        lastTermTapAt = now;
        dragStartY = ev.clientY || 0;
        dragStartOffset = viewOffset;
        dragActive = false;
        dragMoved = false;
        /* NO preventDefault here: on this old WebKit it suppresses the
           click that follows a plain tap, so the keyboard would never
           open. The drag is handled by the mousemove listener. */
        /* The framework delivers ONLY the mousedown (no mouseup/click).
           Focusing during the mousedown itself is swallowed by the WebKit,
           so defer to the next tick; a real drag's movement blurs it. */
        setTimeout(focusTerminalKeyboard, 0);
    });
    document.addEventListener("mousedown", function (ev) {
        var node = ev.target || ev.srcElement;
        while (node && node !== document) {
            if (node === term) { return; }
            node = node.parentNode;
        }
        dragStartY = null;
        dragActive = false;
    });
    document.addEventListener("mousemove", function (ev) {
        var pp = byId("paste-pop");
        if (pp && pp.style.display !== "none") {
            dragStartY = null;
            return;
        }
        if (dragStartY === null) {
            return;
        }
        var dy = dragStartY - (ev.clientY || 0);
        if (Math.abs(dy) < 12 && !dragActive) {
            return;
        }
        hidePastePop();
        hideSnippetPop();
        if (lastData && lastData.copyMode) {
            if (!dragActive && Math.abs(dy) >= 12) {
                sendCmd({ op: "key", key: dy < 0 ? "ScrollUp" : "ScrollDown" });
            }
        } else {
            var table = term.getElementsByTagName("table")[0];
            var rowHeight = table && table.rows && table.rows.length ?
                table.rows[0].offsetHeight : 0;
            var lines = Math.abs(dy) < 12 ? 0 :
                Math.max(1, Math.floor(Math.abs(dy) / (rowHeight || 12)));
            /* Finger down reveals older rows; finger up moves toward live. */
            var next = dy < 0 ?
                Math.min(scrollMax(), dragStartOffset + lines) :
                Math.max(0, dragStartOffset - lines);
            if (next !== viewOffset) {
                scrollToOffset(next);
            }
        }
        if (Math.abs(dy) >= 12 || dragActive) {
            dragActive = true;
            dragMoved = true;
            dragEndAt = Date.now() + 700;
            if (ev.preventDefault) {
                ev.preventDefault();
            }
        }
    });
    document.addEventListener("mouseup", function () {
        dragStartY = null;
        dragActive = false;
        /* settle: draw the final offset immediately, don't wait for the
           throttled timer or the next poll */
        if (renderTimer) {
            clearTimeout(renderTimer);
            renderTimer = null;
        }
        if (lastData) {
            safeRender(lastData);
        }
    });
}

/* Oasis page-turn buttons arrive as PageUp/PageDown when they reach the
   WebKit: scroll the terminal instead of the page. */
function wirePageButtons() {
    document.addEventListener("keydown", function (ev) {
        var k = ev.keyCode || ev.which;
        if (k !== 33 && k !== 34) { return; }
        if (k === 33) { scrollPageUp(); } else { scrollPageDown(); }
        if (ev.preventDefault) { ev.preventDefault(); }
    });
}
