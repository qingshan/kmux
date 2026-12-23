/* The "Switch to" menu: hosts, sessions, panes, agents, and saved places. */

var menuOpen = false;
var menuGroup = "sessions";
var menuQueries = {};
var menuGroups = ["hosts", "sessions", "panes", "agents", "attention", "saved"];

/* Rows of the last dropdown render (filtered + sorted, create row last):
   what the search box's Enter key picks from. */
var menuRows = [];
var lastMenuPick = 0;
var lastPlaceToggleKey = "";
var lastPlaceToggleAt = 0;

/* What an empty list says; other groups stay blank until rows arrive. */
var MENU_EMPTY = {
    hosts: "No hosts configured",
    attention: "No agents need input.",
    saved: "No saved places. Use the star beside a host, session, or pane."
};

function menuKindIcon(kind) {
    if (kind === "host") { return ICON_SERVER; }
    if (kind === "session") { return ICON_SESSION; }
    if (kind === "pane") { return ICON_PANE; }
    if (kind === "agent") { return ICON_AGENT; }
    return ICON_SESSION;
}

function validSessionName(name) {
    return name && /^[A-Za-z0-9_.-]+$/.test(name);
}

function placeKey(place) {
    return JSON.stringify([place.kind, place.host, place.session || "",
        place.tab || "", place.pane || ""]);
}

function placeForRow(row) {
    return {kind:row.kind,host:row.host || "",session:row.sess || "",
        tab:row.idx || "",pane:row.pane || ""};
}

function savedPlaceIndex(places, row) {
    var key = placeKey(placeForRow(row));
    for (var i = 0; i < places.length; i++) {
        if (placeKey(places[i]) === key) { return i; }
    }
    return -1;
}

/* Saved places in the order they were saved. A place that is not listed now
   stays visible, marked Unavailable, so it can still be removed. */
function savedEntries(data) {
    var saved = data.savedPlaces || [];
    var rows = [];
    var live = [];
    var hosts = hostEntries(data);
    var i, j;
    for (i = 0; i < hosts.length; i++) {
        if (!hostUnavailable(data, hosts[i].host)) { live.push(hosts[i]); }
    }
    live = live.concat(sessionEntries(data), paneEntries(data));
    for (i = 0; i < saved.length; i++) {
        var place = saved[i];
        var row = null;
        for (j = 0; j < live.length && !row; j++) {
            if (placeKey(place) === placeKey(placeForRow(live[j]))) { row = live[j]; }
        }
        if (row) {
            row.agents = null; // agent badges belong to the Sessions group
        } else {
            row = {kind:place.kind, host:place.host, sess:place.session, idx:place.tab,
                pane:place.pane, unavailable:true,
                label:place.host + (place.session ? " / " + place.session : "") +
                    (place.pane ? " / " + place.pane : "") + " — Unavailable"};
        }
        row.text = row.label.toLowerCase();
        rows.push(row);
    }
    return rows;
}

function menuEntries(group, data) {
    if (group === "hosts") { return hostEntries(data); }
    if (group === "sessions") { return sessionEntries(data); }
    if (group === "panes") { return paneEntries(data); }
    if (group === "agents") { return agentEntries(data); }
    if (group === "attention") { return blockedAgentEntries(data); }
    return savedEntries(data);
}

/* A row's data-kind and data-id, also used when Enter picks it. */
function menuRowKind(row) {
    if (row.create) { return "create-session"; }
    return row.kind === "session" ? "host-session" : row.kind;
}

function menuRowId(row) {
    if (row.create) { return row.name; }
    if (row.kind === "host") { return row.host; }
    return row.kind === "session" ? row.sess : row.pane;
}

function saveStarHtml(index, pinned) {
    var title = pinned ? "Remove saved place" : "Save place";
    return '<button type="button" class="place-toggle" data-kind="save-toggle" data-row="' + index +
        '" title="' + title + '" aria-label="' + title + '">' +
        (pinned ? "\u2605" : "\u2606") + "</button>";
}

function agentBadge(summary) {
    if (!summary || !summary.count) { return ""; }
    var labels = { blocked: "Needs input", working: "Working", done: "Done", idle: "Idle", unknown: "Unknown" };
    return ' <span class="agent-badge">[' + (labels[summary.state] || "Unknown") +
        (summary.count > 1 ? " " + summary.count : "") + "]</span>";
}

function menuRowHtml(row, index, data) {
    if (row.create) {
        return '<div class="win-menu-item create" data-kind="create-session" data-id="' + esc(row.name) +
            '"><span class="win-ico">' + ICON_SESSION + "</span>Create session " + esc(row.name) + "</div>";
    }
    var canSave = row.kind === "host" || row.kind === "session" || row.kind === "pane";
    return '<div class="win-menu-item' + (row.active ? " active" : "") +
        (row.unavailable ? " saved-unavailable" : "") +
        '" data-kind="' + menuRowKind(row) + '" data-host="' + esc(row.host || data.activeHost || "") +
        '" data-session="' + esc(row.sess || "") + '" data-tab="' + esc(row.idx || "") +
        '" data-id="' + esc(menuRowId(row)) + '" data-unavailable="' + (row.unavailable ? "1" : "0") + '">' +
        '<span class="win-ico">' + (row.active ? ICON_ACTIVE : "\u00A0") + "</span>" +
        '<span class="win-ico">' + menuKindIcon(row.kind) + "</span>" +
        (canSave ? saveStarHtml(index, savedPlaceIndex(data.savedPlaces || [], row) >= 0) : "") +
        esc(row.label) + agentBadge(row.agents) + "</div>";
}

function toggleSavedPlace(row) {
    if (!row || !row.host || (row.kind !== "host" && row.kind !== "session" && row.kind !== "pane")) {
        return;
    }
    var place = placeForRow(row);
    var key = placeKey(place);
    var now = Date.now();
    if (key === lastPlaceToggleKey && now - lastPlaceToggleAt < 500) { return; }
    lastPlaceToggleKey = key;
    lastPlaceToggleAt = now;
    place.op = "place_toggle";
    sendCmd(place);
}

function renderMenuGroups(data) {
    for (var i = 0; i < menuGroups.length; i++) {
        var group = menuGroups[i];
        var button = byId("menu-group-" + group);
        if (button) {
            button.className = "menu-group" + (group === menuGroup ? " active" : "");
            button.setAttribute("aria-selected", group === menuGroup ? "true" : "false");
        }
    }
    var search = byId("f-menu-search");
    if (search && search.setAttribute) {
        search.setAttribute("placeholder", menuGroup === "panes" ?
            "Search panes across hosts..." : (menuGroup === "attention" ?
            "Search agents needing input..." : "Search " + menuGroup + "..."));
    }
    var list = byId("menu-list");
    if (list && list.setAttribute) { list.setAttribute("aria-labelledby", "menu-group-" + menuGroup); }
}

function setMenuGroup(group) {
    if (menuGroups.indexOf(group) < 0 || group === menuGroup) { return; }
    var search = byId("f-menu-search");
    if (search) { menuQueries[menuGroup] = search.value; }
    menuGroup = group;
    if (search) { search.value = menuQueries[group] || ""; }
    lastMenuPick = 0;
    var list = byId("menu-list");
    if (list) { list.scrollTop = 0; }
    renderWindowMenu(lastData || {});
    setTimeout(function () {
        if (menuOpen && menuGroup === group && search) { search.focus(); }
    }, 0);
}

function wireMenuGroups() {
    var bar = byId("menu-groups");
    if (!bar) { return; }
    bar.addEventListener("mousedown", function (ev) {
        var node = ev.target || ev.srcElement;
        while (node && node !== bar) {
            var group = node.getAttribute && node.getAttribute("data-menu-group");
            if (group) {
                if (ev.preventDefault) { ev.preventDefault(); }
                if (ev.stopPropagation) { ev.stopPropagation(); }
                setMenuGroup(group);
                return;
            }
            node = node.parentNode;
        }
    });
}

/* The rows of the selected group that match the search box. Searching
   Sessions for a valid unused name also offers to create it. */
function renderWindowMenu(data) {
    var list = byId("menu-list");
    if (!list) { return; }
    var raw = trimmed("f-menu-search");
    // Retain the old search shortcut, but make it a real group selection.
    if (/^@agents(?:\s|$)/i.test(raw)) {
        menuGroup = "agents";
        raw = raw.replace(/^@agents\s*/i, "");
        byId("f-menu-search").value = raw;
    }
    renderMenuGroups(data);
    menuRows = fuzzyFilter(menuEntries(menuGroup, data), raw.toLowerCase(),
        function (row) { return row.text; });
    if (menuGroup === "sessions" && validSessionName(raw) && !sessionNameTaken(data, raw)) {
        menuRows.push({create:true, name:raw});
    }
    var html = "";
    for (var i = 0; i < menuRows.length; i++) { html += menuRowHtml(menuRows[i], i, data); }
    var empty = raw ? "No matches" : MENU_EMPTY[menuGroup];
    if (!html && empty) { html = '<div class="empty">' + empty + "</div>"; }
    list.innerHTML = html;
}

function jumpToHost(id) {
    if (!id) {
        return;
    }
    beginPaneSwitch();
    awaitHost = id;
    sendCmd({ op: "host", id: id });
    closeWinMenu();
    showView("view");
}

function jumpToHostSession(host, session) {
    if (!host || !session) { return; }
    beginPaneSwitch();
    awaitHost = host;
    // One daemon command selects the exact session; never race a host switch
    // against a second queued selection with machine-local IDs.
    sendCmd({ op: "host_session", id: host, session: session });
    closeWinMenu();
    showView("view");
}

/* Create a tmux session and show it (the dropdown search offers this
   when the typed name matches no existing session). */
function createSessionByName(name) {
    if (!validSessionName(name)) {
        return;
    }
    beginPaneSwitch();
    sendCmd({ op: "new_session", name: name });
    closeWinMenu();
}

/* Closed, offline or stale targets are not listed: never let one redirect
   input to another pane. */
function jumpToEntry(listEntries, host, session, tab, pane) {
    var entries, i;
    if (!lastData || !host || !session || !tab || !pane) { return; }
    entries = listEntries(lastData);
    for (i = 0; i < entries.length; i++) {
        if (entries[i].host === host && entries[i].sess === session &&
                entries[i].idx === tab && entries[i].pane === pane) {
            break;
        }
    }
    if (i === entries.length) { return; }
    beginPaneSwitch();
    closeWinMenu();
    showView("view");
    if (host === lastData.activeHost) {
        sendCmd({ op: "pane", session: session, win: tab, id: pane, expected_machine: host });
    } else {
        awaitHost = host;
        sendCmd({ op: "host_pane", id: host, session: session, tab: tab, pane: pane });
    }
}

function jumpToPane(host, session, tab, pane) {
    jumpToEntry(paneEntries, host, session, tab, pane);
}

function jumpToAgent(host, session, tab, pane) {
    jumpToEntry(agentEntries, host, session, tab, pane);
}

function jumpToBlockedAgent() {
    var blocked = blockedAgentEntries(lastData);
    var start = 0;
    var i;
    if (!blocked.length) {
        return false;
    }
    for (i = 0; i < blocked.length; i++) {
        if (blocked[i].active) {
            start = i + 1;
            break;
        }
    }
    if (start >= blocked.length) {
        if (blocked.length === 1) {
            openWinMenu("agents");
            return true;
        }
        start = 0;
    }
    var target = blocked[start];
    jumpToAgent(target.host, target.sess, target.idx, target.pane);
    return true;
}

function openMenuRow(kind, host, session, tab, id) {
    if (kind === "create-session") { createSessionByName(id); }
    else if (kind === "host") { jumpToHost(id); }
    else if (kind === "host-session") { jumpToHostSession(host, id); }
    else if (kind === "agent") { jumpToAgent(host, session, tab, id); }
    else if (kind === "pane") { jumpToPane(host, session, tab, id); }
}

/* Enter in the search box: the active row when it matches, else the first. */
function pickMenuResult() {
    var now = new Date().getTime();
    if (now - lastMenuPick < 500) {
        return; /* keydown + keyup both report the same Enter */
    }
    lastMenuPick = now;
    var best = menuRows[0];
    for (var i = 0; i < menuRows.length; i++) {
        if (menuRows[i].active) { best = menuRows[i]; break; }
    }
    if (best && !best.unavailable) {
        openMenuRow(menuRowKind(best), best.host, best.sess, best.idx, menuRowId(best));
    }
}

/* Window dropdown: open renders the list from the last status and pulls a
   fresh one (polling keeps it live while open); close restores the
   chip. The dropdown overlays the terminal, so the view never changes. */
function openWinMenu(group) {
    prepareOverlay("win-menu");
    var title = byId("menu-title");
    if (title) { title.innerHTML = "Switch to"; }
    menuGroup = group || "sessions";
    menuQueries = {};
    var menu = byId("win-menu");
    if (!menu) {
        return;
    }
    var f = byId("f-text");
    if (f && document.activeElement === f) {
        f.blur(); /* hand focus off the terminal capture field */
    }
    clearMods();
    /* A stale search keyword must not survive into the next dropdown. */
    var search = byId("f-menu-search");
    if (search) {
        search.value = "";
    }
    menuOpen = true;
    var chip = byId("session-chip");
    if (chip) {
        chip.className = "wintab wintab-session active";
    }
    renderWindowMenu(lastData || {});
    menu.style.display = "";
    sendCmd({ op: "list" });
    pokeScreen();
    /* Focus the search box (deferred: a focus right after a tap is
       swallowed by this WebKit) so the keyboard is ready to type. */
    setTimeout(function () {
        var fs = byId("f-menu-search");
        if (menuOpen && fs && document.activeElement !== fs) {
            fs.focus();
        }
    }, 0);
}

function closeWinMenu() {
    menuOpen = false;
    var menu = byId("win-menu");
    if (menu) {
        menu.style.display = "none";
    }
    var chip = byId("session-chip");
    if (chip) {
        chip.className = "wintab wintab-session";
    }
    var search = byId("f-menu-search");
    if (search && document.activeElement === search) {
        search.blur();
    }
    holdVkb();
}

function toggleWinMenu() {
    if (menuOpen) {
        closeWinMenu();
    } else {
        openWinMenu();
    }
}

function wireSwitcher() {
    var menu = byId("win-menu");
    menu.addEventListener("mousedown", function (ev) {
        var row = tappedNode(ev, menu, "data-kind");
        if (!row) { return; }
        var kind = row.getAttribute("data-kind");
        if (kind === "save-toggle") {
            stopTap(ev);
            toggleSavedPlace(menuRows[parseInt(row.getAttribute("data-row"), 10)]);
        } else if (row.getAttribute("data-unavailable") !== "1") {
            openMenuRow(kind, row.getAttribute("data-host"), row.getAttribute("data-session"),
                row.getAttribute("data-tab"), row.getAttribute("data-id"));
        }
    });
    wireSearchBox("menu-search-field", "f-menu-search", function () { return menuOpen; },
        pickMenuResult, renderWindowMenu);
}
