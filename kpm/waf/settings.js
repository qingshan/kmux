/* Settings, the first-run prompt, and the Diagnose report. */

var setupDialogShown = false;
var settingsDirty = false;

function syncSettings(data) {
    if (settingsDirty || !data) { return; }
    var proxy = byId("f-proxy");
    var socks = byId("f-socks5");
    if (proxy && typeof data.proxyUrl === "string") { proxy.value = data.proxyUrl; }
    if (socks && typeof data.socks5 === "string") { socks.value = data.socks5; }
}

function backendLabel(backend) {
    if (backend === "herdr") { return "Herdr"; }
    if (backend === "rex") { return "Rex"; }
    return "tmux";
}

function diagnoseLine(ok, name, detail) {
    var text = (ok ? "ok" : "fail") + "  " + name;
    if (detail) { text += "  " + detail; }
    return '<div' + (ok ? "" : ' class="fail"') + '>' + esc(text) + "</div>";
}

function paintDiagnose(report) {
    var box = byId("diagnose-report");
    if (!box || !report) { return; }
    var html;
    if (report.running) {
        html = "<div>Checking&hellip;</div>";
    } else {
        var proxy = report.proxy || {};
        html = diagnoseLine(!!proxy.ok, "proxy", proxy.detail || "");
        var hosts = report.hosts || [];
        var i;
        for (i = 0; i < hosts.length; i++) {
            var host = hosts[i];
            var ssh = host.ssh || {};
            var service = host.service || {};
            var detail;
            if (!host.ok) {
                detail = (!ssh.ok ? ssh.detail : service.detail) || "";
            } else {
                detail = backendLabel(host.backend);
                if (service.detail) { detail += " " + service.detail; }
            }
            html += diagnoseLine(!!host.ok, host.name || host.id, detail);
        }
        if (!hosts.length && proxy.ok) {
            html += "<div>No machines configured</div>";
        }
    }
    box.innerHTML = html;
    box.style.display = "";
}

function showSetupSettings() {
    if (setupDialogShown) { return; }
    setupDialogShown = true;
    showView("settings");
}

function wireSettings() {
    byId("tab-settings").addEventListener("mousedown", function () {
        var next = currentView === "settings" ? "view" : "settings";
        afterPressFlash(function () { showView(next); });
    });
    byId("btn-diagnose").addEventListener("mousedown", function (ev) {
        stopTap(ev);
        paintDiagnose({ running: true });
        sendCmd({ op: "diagnose" });
    });
    byId("btn-save").addEventListener("mousedown", function () {
        sendCmd({ op: "config_set", proxy_url: trimmed("f-proxy"), token: trimmed("f-token"),
            socks5: trimmed("f-socks5") });
        byId("f-token").value = "";
        settingsDirty = false;
        showView("view");
        sendCmd({ op: "watch_start" });
    });
    ["f-proxy", "f-token", "f-socks5"].forEach(function (id) {
        byId(id).addEventListener("input", function () { settingsDirty = true; });
    });
}
