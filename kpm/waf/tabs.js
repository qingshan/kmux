/* The tab strip and its actions menu. */

var actMenuOpen = false;

/* The session chip (opens the switcher), then the attached session's tabs.
   Names only, to fit the narrow bar; agent states are in the switcher.
   Line format: "W sess idx name flags [WxH]". */
function renderTabs(data) {
    var strip = byId("window-tabs");
    if (!strip) {
        return;
    }
    var wins = data.windows || [];
    var cur = data.session || "";
    var hosts = data.hosts || [];
    var chipLabel = (data.sessionNames && data.sessionNames[cur]) || cur;
    var chipIcon = ICON_SESSION;
    if (hosts.length > 1) {
        chipLabel = hostDisplayName(data) || cur;
        chipIcon = ICON_SERVER;
    } else if (!chipLabel) {
        chipLabel = hostDisplayName(data);
        if (chipLabel) {
            chipIcon = ICON_SERVER;
        }
    }
    var html = "";
    if (chipLabel) {
        html += '<span class="wintab wintab-session' + (menuOpen ? " active" : "") +
            '" id="session-chip" data-kind="session-chip" data-id="' +
            esc(chipLabel) + '" title="Windows">' + chipIcon + " " +
            esc(chipLabel) + " \u25BE</span>";
    }
    var n = 0;
    for (var i = 0; i < wins.length; i++) {
        var parts = wins[i].split(/\s+/);
        if (parts.length < 4 || parts[0] !== "W") {
            continue;
        }
        if (cur && parts[1] !== cur) {
            continue;
        }
        var idx = parts[2];
        var name = (data.tabNames && data.tabNames[idx]) || parts[3] || "";
        var active = wins[i].indexOf("*") !== -1;
        n += 1;
        html += '<span class="wintab' + (active ? " active" : "") +
            '" data-kind="wintab" data-id="' + esc(idx) + '">' +
            esc(name) + "</span>";
    }
    if (n > 0) {
        html += '<span class="wintab wintab-new" data-kind="wintab-new" ' +
            'data-id="new">+</span>';
        html += '<span class="wintab wintab-new' + (actMenuOpen ? " active" : "") +
            '" id="act-more" data-kind="wintab-more" data-id="more" title="Actions">' +
            ICON_MORE + "</span>";
    }
    strip.innerHTML = html;
}

function openActMenu() {
    prepareOverlay("act-menu");
    var menu = byId("act-menu");
    if (!menu) {
        return;
    }
    var f = byId("f-text");
    if (f && document.activeElement === f) {
        f.blur();
    }
    clearMods();
    actMenuOpen = true;
    var btn = byId("act-more");
    if (btn) {
        btn.className = "wintab wintab-new active";
    }
    menu.style.display = "";
}

function closeActMenu() {
    actMenuOpen = false;
    var menu = byId("act-menu");
    if (menu) {
        menu.style.display = "none";
    }
    var btn = byId("act-more");
    if (btn) {
        btn.className = "wintab wintab-new";
    }
}

function toggleActMenu() {
    if (actMenuOpen) {
        closeActMenu();
    } else {
        openActMenu();
    }
}

function runWindowOp(op) {
    if (!op) {
        return;
    }
    closeActMenu();
    closeWinMenu();
    if (op !== "detach" && op !== "copy_mode") {
        beginPaneSwitch();
    }
    sendCmd({ op: op });
    if (op === "detach") {
        resetToLive();
    }
    showView("view");
}

function wireTabs() {
    var strip = byId("window-tabs");
    var menu = byId("act-menu");
    /* Invert first: toggling .active in this tap would make flashPressed
       restore the resting colors (no visible flash). */
    function toggleAfterFlash(toggle) {
        afterPressFlash(function () {
            if (currentView === "settings") { showView("view"); }
            toggle();
        });
    }
    strip.addEventListener("mousedown", function (ev) {
        var node = tappedNode(ev, strip, "data-kind");
        var kind = node && node.getAttribute("data-kind");
        if (kind === "session-chip") {
            toggleAfterFlash(toggleWinMenu);
        } else if (kind === "wintab-more") {
            toggleAfterFlash(toggleActMenu);
        } else if (kind === "wintab" || kind === "wintab-new") {
            beginPaneSwitch();
            sendCmd(kind === "wintab" ? { op: "window", index: node.getAttribute("data-id") } :
                { op: "new_window" });
            showView("view");
        }
    });
    menu.addEventListener("mousedown", function (ev) {
        var node = tappedNode(ev, menu, "data-op");
        if (node) { runWindowOp(node.getAttribute("data-op")); }
    });
}
