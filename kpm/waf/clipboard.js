/* Clipboard history popup and copies to the Kindle clipboard. */

var lastClipFromDaemon = ""; /* last status.clipboard we pushed to GTK */

function hidePastePop() {
    var pop = byId("paste-pop");
    if (pop) {
        pop.style.display = "none";
    }
}

function pastePreview(text) {
    var s = String(text || "").replace(/\s+/g, " ");
    if (s.length > 80) {
        s = s.substring(0, 80) + "\u2026";
    }
    return s;
}

function showPastePop() {
    prepareOverlay("paste-pop");
    var pop = byId("paste-pop");
    var list = byId("paste-list");
    var items = (lastData && lastData.clipboardHistory) || [];
    var i;
    var html = "";
    if (!pop || !list) {
        return;
    }
    if (!items.length) {
        list.innerHTML = '<div class="paste-empty">Clipboard history is empty</div>';
    } else {
        for (i = 0; i < items.length; i++) {
            html += '<div class="paste-item" data-clip-index="' + i + '">' +
                esc(pastePreview(items[i])) + '</div>';
        }
        list.innerHTML = html;
    }
    pop.style.display = "";
}

function loadClipboardHistory(index) {
    var items = (lastData && lastData.clipboardHistory) || [];
    var text = items[index];
    hidePastePop();
    if (typeof text !== "string") {
        return;
    }
    showCompose(text);
}

function selectionTextFromScreen(data) {
    if (!data || !data.screen) {
        return "";
    }
    var rows = data.screen;
    var attrs = data.attrs || [];
    var lines = [];
    var y;
    for (y = 0; y < rows.length; y++) {
        var t = rows[y] || "";
        var a = attrs[y] || "";
        var buf = "";
        var x;
        for (x = 0; x < t.length; x++) {
            var ch = a.charAt(x);
            if (ch === "i" || ch === "B") {
                buf += t.charAt(x);
            }
        }
        if (buf) {
            lines.push(buf.replace(/\s+$/, ""));
        }
    }
    return lines.join("\n");
}

function copyToKindleClipboard(text) {
    if (!text) {
        return;
    }
    var ta = byId("clip-ta");
    if (!ta) {
        return;
    }
    var f = byId("f-text");
    var restore = f && document.activeElement === f;
    ta.value = text;
    try {
        ta.focus();
        if (ta.select) {
            ta.select();
        }
        document.execCommand("copy");
    } catch (err) {}
    if (restore) {
        keepCaptureFocus();
    }
}

function maybeYankClipboard(kind, value) {
    if (!lastData || !lastData.copyMode) {
        return;
    }
    var yank = false;
    if (kind === "key" && (value === "Enter" || value === "y" || value === "C-j")) {
        yank = true;
    }
    if (kind === "text" && (value === "y" || value === "\n" || value === "\r")) {
        yank = true;
    }
    if (!yank) {
        return;
    }
    var t = selectionTextFromScreen(lastData);
    if (t) {
        copyToKindleClipboard(t);
    }
}
