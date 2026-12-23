/* Reads hosts, panes, and agents out of a status snapshot. No DOM, no commands. */

/* `P sess win paneId paneIdx command [WxH] active` */
function currentPaneInfo(data) {
    var info = { cmd: "", win: "", id: "", winIdx: "", agent: "" };
    if (!data) {
        return info;
    }
    var sess = data.session || "";
    var wins = data.windows || [];
    var panes = data.panes || [];
    var winIdx = "";
    var i;
    for (i = 0; i < wins.length; i++) {
        var w = wins[i].split(/\s+/);
        if (w.length >= 4 && w[0] === "W" && w[1] === sess &&
                wins[i].indexOf("*") !== -1) {
            winIdx = w[2];
            info.winIdx = winIdx;
            info.win = w[3] || "";
            break;
        }
    }
    for (i = 0; i < panes.length; i++) {
        var p = panes[i].split(/\s+/);
        if (p.length < 8 || p[0] !== "P" || p[1] !== sess) {
            continue;
        }
        if (winIdx && p[2] !== winIdx) {
            continue;
        }
        if (p[p.length - 1] !== "1") {
            continue;
        }
        info.id = p[3] || "";
        info.cmd = p[5] || "";
        break;
    }
    info.agent = currentPaneAgent(data, info.id);
    return info;
}

function currentPaneAgent(data, paneId) {
    var i, j;
    var panes;
    if (!data || !paneId) {
        return "";
    }
    panes = data.agentPanes || [];
    for (i = 0; i < panes.length; i++) {
        if (panes[i].id === paneId && panes[i].agent && panes[i].agent.name) {
            return panes[i].agent.name;
        }
    }
    var catalog = data.sessionCatalog || [];
    var host = data.activeHost || "";
    for (i = 0; i < catalog.length; i++) {
        if (catalog[i].machine && catalog[i].machine !== host) {
            continue;
        }
        panes = catalog[i].agent_panes || [];
        for (j = 0; j < panes.length; j++) {
            if (panes[j].id === paneId && panes[j].agent && panes[j].agent.name) {
                return panes[j].agent.name;
            }
        }
    }
    return "";
}

function paneKey(data) {
    var host = (data && data.activeHost) || "";
    var sess = (data && data.session) || "";
    var info = currentPaneInfo(data);
    var prefix = host ? (host + "/") : "";
    if (info.id) {
        return prefix + sess + ":" + info.id;
    }
    if (info.winIdx) {
        return prefix + sess + ":w:" + info.winIdx;
    }
    return prefix;
}

function hostName(data, id) {
    var hosts = data.hosts || [];
    for (var i = 0; i < hosts.length; i++) {
        if (hosts[i].id === id) { return hosts[i].name || id; }
    }
    return id;
}

/* The active host, or the only one while none is active yet. */
function hostDisplayName(data) {
    var hosts = (data && data.hosts) || [];
    var id = (data && data.activeHost) || "";
    if (hosts.length === 1) { return hosts[0].name || hosts[0].id; }
    return data ? hostName(data, id) : id;
}

function namesById(items) {
    var names = {};
    for (var i = 0; i < (items || []).length; i++) { names[items[i].id] = items[i].name; }
    return names;
}

function hostUnavailable(data, id) {
    var catalog = data.sessionCatalog || [];
    for (var i = 0; i < catalog.length; i++) {
        if (catalog[i].machine === id) { return !!catalog[i].unavailable; }
    }
    return false;
}

/* The *Entries functions build switcher rows: where a tap goes (host, sess,
   idx = tab, pane), the label, and the lowercase text the search matches. */
function hostEntries(data) {
    var hosts = data.hosts || [];
    var rows = [];
    for (var i = 0; i < hosts.length; i++) {
        var label = (hosts[i].name || hosts[i].id) +
            (hostUnavailable(data, hosts[i].id) ? " — Unavailable" : "");
        rows.push({kind:"host", host:hosts[i].id, label:label,
            text:(hosts[i].id + " " + label).toLowerCase(),
            active:hosts[i].id === (data.activeHost || "")});
    }
    return rows;
}

function sessionEntries(data) {
    var catalog = data.sessionCatalog || [];
    var rows = [];
    for (var i = 0; i < catalog.length; i++) {
        var host = catalog[i].machine;
        var sessions = catalog[i].unavailable ? [] : (catalog[i].sessions || []);
        for (var j = 0; j < sessions.length; j++) {
            var label = hostName(data, host) + " / " + (sessions[j].name || sessions[j].id);
            rows.push({kind:"session", host:host, sess:sessions[j].id, label:label,
                text:(host + " " + label).toLowerCase(), agents:sessions[j].agents,
                active:host === (data.activeHost || "") && sessions[j].id === data.session});
        }
    }
    return rows;
}

function sessionNameTaken(data, name) {
    var catalog = data.sessionCatalog || [];
    var sessions = data.sessions || [];
    var i, j;
    for (i = 0; i < catalog.length; i++) {
        if (catalog[i].machine !== (data.activeHost || "") || catalog[i].unavailable) { continue; }
        var listed = catalog[i].sessions || [];
        for (j = 0; j < listed.length; j++) {
            if ((listed[j].name || listed[j].id) === name) { return true; }
        }
    }
    // Older catalog snapshots may omit the active session names.
    for (i = 0; i < sessions.length; i++) {
        var parts = sessions[i].split(/\s+/);
        if (parts[0] === "S" && ((data.sessionNames || {})[parts[1]] || parts[1]) === name) { return true; }
    }
    return false;
}

/* Catalog IDs are machine-scoped. Use names from the same machine as the
   pane, and retain the local list as a fallback for older proxy snapshots. */
function agentEntries(data) {
    var groups = (data.sessionCatalog || []).slice(0);
    var activeHost = data.activeHost || "";
    var activeFound = false;
    var rows = [];
    var i, j;
    for (i = 0; i < groups.length; i++) {
        if (groups[i].machine === activeHost && (groups[i].agent_panes || groups[i].unavailable)) { activeFound = true; }
    }
    if (!activeFound) {
        groups.push({machine:activeHost, agent_panes:data.agentPanes || [], sessions:[], tabs:[]});
    }
    for (i = 0; i < groups.length; i++) {
        var group = groups[i];
        if (group.unavailable) { continue; }
        var host = group.machine;
        var sessions = namesById(group.sessions);
        var tabs = namesById(group.tabs);
        var panes = group.agent_panes || [];
        for (j = 0; j < panes.length; j++) {
            var pane = panes[j];
            if (!pane.agent) { continue; }
            var sessionName = sessions[pane.session] ||
                (host === activeHost && (data.sessionNames || {})[pane.session]) || pane.session;
            var tabName = tabs[pane.tab] ||
                (host === activeHost && (data.tabNames || {})[pane.tab]) || pane.tab;
            var label = "Agent " + pane.agent.name + " — " + hostName(data, host) +
                " / " + sessionName + " / " + tabName;
            rows.push({kind:"agent", host:host, sess:pane.session, idx:pane.tab, pane:pane.id,
                label:label, text:(label + " " + host + " " + pane.agent.state +
                    (pane.agent.state === "blocked" ? " needs input" : "")).toLowerCase(),
                agents:{state:pane.agent.state, count:1},
                active:host === activeHost && pane.id === currentPaneInfo(data).id});
        }
    }
    return rows;
}

function blockedAgentEntries(data) {
    var rows = agentEntries(data || {});
    var out = [];
    var i;
    for (i = 0; i < rows.length; i++) {
        if (rows[i].agents && rows[i].agents.state === "blocked") {
            out.push(rows[i]);
        }
    }
    return out;
}

/* The active host's panes come from the live inventory, the rest from the
   catalog. */
function paneEntries(data) {
    var rows = [];
    var panes = data.panes || [];
    var catalog = data.sessionCatalog || [];
    var activeHost = data.activeHost || "";
    var currentId = currentPaneInfo(data).id;
    var i, j, label;
    for (i = 0; i < panes.length; i++) {
        var parts = panes[i].split(/\s+/);
        if (parts[0] !== "P" || parts.length < 6) { continue; }
        label = hostDisplayName(data) + " / " +
            ((data.sessionNames || {})[parts[1]] || parts[1]) + " / " +
            ((data.tabNames || {})[parts[2]] || parts[2]) + " — " + parts[5];
        rows.push({kind:"pane", host:activeHost, sess:parts[1], idx:parts[2], pane:parts[3],
            label:label, text:label.toLowerCase(),
            active:parts[1] === data.session && parts[3] === currentId});
    }
    for (i = 0; i < catalog.length; i++) {
        var group = catalog[i];
        if (!group.machine || group.machine === activeHost || group.unavailable) { continue; }
        var sessions = namesById(group.sessions);
        var tabs = namesById(group.tabs);
        for (j = 0; j < (group.panes || []).length; j++) {
            var pane = group.panes[j];
            label = hostName(data, group.machine) + " / " + (sessions[pane.session] || pane.session) +
                " / " + (tabs[pane.tab] || pane.tab) + " — " + (pane.command || "");
            rows.push({kind:"pane", host:group.machine, sess:pane.session, idx:pane.tab, pane:pane.id,
                label:label, text:(label + " " + group.machine).toLowerCase(), active:false});
        }
    }
    return rows;
}
