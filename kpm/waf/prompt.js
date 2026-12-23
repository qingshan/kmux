/* Prompt panel: buttons chosen by the running command, tab, or agent. */

var promptRulesFile = null;

function ruleMatches(rule, info) {
    var m = (rule && rule.match) ? rule.match : [];
    var cmd = ((info && info.cmd) || "").toLowerCase();
    var win = ((info && info.win) || "").toLowerCase();
    var agent = ((info && info.agent) || "").toLowerCase();
    var i;
    for (i = 0; i < m.length; i++) {
        var t = String(m[i] || "").toLowerCase();
        if (!t) {
            continue;
        }
        if (t === "*") {
            return true;
        }
        if (cmd === t || (cmd && cmd.indexOf(t) === 0)) {
            return true;
        }
        if (win === t || (win && win.indexOf(t) === 0)) {
            return true;
        }
        if (agent === t || (agent && agent.indexOf(t) === 0)) {
            return true;
        }
    }
    return false;
}

function pickPromptRule(info) {
    var file = promptRulesFile || {};
    var rules = file.rules || [];
    var i;
    for (i = 0; i < rules.length; i++) {
        if (ruleMatches(rules[i], info)) {
            return rules[i];
        }
    }
    var fb = file.fallback || "shell";
    for (i = 0; i < rules.length; i++) {
        if (rules[i].id === fb) {
            return rules[i];
        }
    }
    return rules.length ? rules[0] : { keys: [] };
}

function promptButtonHtml(k) {
    if (!k || !k.label) {
        return "";
    }
    var label = k.label;
    /* Ctrl chords show the control-key mark (caret) before the letter. */
    if (k.key && k.key.indexOf("C-") === 0 &&
            label.charAt(0) !== "^" && label.charAt(0) !== "\u2303") {
        label = "^" + label;
    }
    var html = '<button type="button"';
    var title = k.title || k.key || k.slash || k.seq || k.text || k.prompt || "";
    if (title) {
        html += ' title="' + esc(title) + '"';
    }
    if (k.key) {
        html += ' data-key="' + esc(k.key) + '"';
    } else if (k.slash) {
        html += ' data-slash="' + esc(k.slash) + '"';
    } else if (k.prompt) {
        html += ' data-prompt="' + esc(k.prompt) + '"';
    } else if (k.text) {
        html += ' data-text="' + esc(k.text) + '"';
    } else if (k.seq) {
        html += ' data-seq="' + esc(k.seq) + '"';
    }
    html += ">" + esc(label) + "</button>";
    return html;
}

function renderPromptPanel() {
    var host = byId("prompt-list");
    if (!host) {
        return;
    }
    var info = currentPaneInfo(lastData);
    var rule = pickPromptRule(info);
    var keys = (rule && rule.keys) ? rule.keys : [];
    var html = "";
    var i;
    for (i = 0; i < keys.length; i++) {
        html += promptButtonHtml(keys[i]);
    }
    host.innerHTML = html;
}

function fetchPromptRules() {
    var xhr = new XMLHttpRequest();
    try {
        xhr.open("GET", "prompt-rules.json?t=" + new Date().getTime(), true);
    } catch (err) {
        renderPromptPanel();
        return;
    }
    xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) {
            return;
        }
        if (xhr.status === 200 || xhr.status === 0) {
            try {
                var obj = JSON.parse(xhr.responseText);
                if (obj && obj.rules) {
                    promptRulesFile = obj;
                }
            } catch (e) {}
        }
        renderPromptPanel();
    };
    xhr.send(null);
}
