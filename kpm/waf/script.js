/*
 * KMux WAF — terminal view of a remote tmux, Herdr, or Rex session.
 *
 * ES5 only (Mesquite's old WebKit) and no modules: index.html loads the files
 * in this folder as plain scripts sharing one global scope, this one last.
 * Nothing runs before DOMContentLoaded, so files may call each other freely.
 *
 * kmuxd writes the latest proxy snapshot to status.json. commands.js polls it
 * and sends one-way JSON commands over LIPC; render.js turns each snapshot into
 * page updates. grid.js patches only changed rows of the 80x24 table, so e-ink
 * does not refresh the whole pane on every character.
 */

var KMUX_APP = "dev.qingshan.kmux";

/* Runs now and again each time the user returns to the app. */
function resumeUpdates() {
    sendCmd({ op: "watch_start" });
    fetchStatusJson();
    startAutoRefresh();
}

function exitApp() {
    var kindle = getKindle();
    if (kindle && kindle.appmgr && typeof kindle.appmgr.back === "function") {
        kindle.appmgr.back(); /* exits the WAF back to the home screen */
    } else {
        setError("Exit unavailable (appmgr API missing)");
    }
}

document.addEventListener("DOMContentLoaded", function () {
    hookChromeOnGo(KMUX_APP, "kmux");
    var kindle = getKindle();
    if (kindle && kindle.appmgr) {
        /* Mesquite's native ongo property is write-only: even typeof on
           its value throws a ReferenceError and aborts all startup. */
        kindle.appmgr.ongo = function () {
            updateChrome(KMUX_APP, "kmux");
            resumeUpdates();
        };
    }
    paintFullGrid([], 80, 24);

    /* Handlers on document run in this order. */
    wireOverlayChrome();
    document.addEventListener("mousedown", function (ev) {
        flashPressed(closestButton(ev.target || ev.srcElement));
    });
    wireTerminalDrag();
    wirePageButtons();
    document.addEventListener("mousedown", closeOnOutsideTap);
    wireCompose();

    wireTerminalKeyboard();
    wireKbChrome();
    wireTabs();
    wireMenuGroups();
    wireSwitcher();
    wireFilePicker();
    wirePickList("paste-list", "data-clip-index", loadClipboardHistory);
    wirePickList("snippet-list", "data-snippet-index", loadQuickSnippet);
    wireStateChip();
    wireSettings();
    byId("tab-read").addEventListener("mousedown", function () {
        afterPressFlash(toggleReadingMode);
    });
    byId("btn-exit").addEventListener("mousedown", function () { afterPressFlash(exitApp); });
    window.addEventListener("resize", function () {
        if (readingMode) { relayoutReading(); } else { holdVkb(); }
    });

    fetchPromptRules();
    fetchQuickSnippets();
    holdVkb();
    resumeUpdates();
});
