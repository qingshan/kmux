/* One popup at a time: opening, closing, Escape, and the error popup. */

var overlayIds = ["win-menu", "act-menu", "file-picker", "paste-pop",
    "snippet-pop", "term-compose", "view-settings", "err-pop"];

function overlayVisible(id) {
    var el = byId(id);
    return !!(el && el.style.display !== "none");
}
var currentView = "view";
var lastErrorText = null;

function hideSettingsOverlay() {
    var el = byId("view-settings");
    var focused = document.activeElement;
    var node = focused;
    while (node && node !== document) {
        if (node === el) { if (focused.blur) { focused.blur(); } break; }
        node = node.parentNode;
    }
    if (el) { el.style.display = "none"; }
    var gear = byId("tab-settings");
    if (gear) { gear.className = "tab"; }
    currentView = "view";
}

function closeOverlay(id) {
    if (id === "term-compose") { cancelCompose(); }
    else if (id === "win-menu") { closeWinMenu(); }
    else if (id === "act-menu") { closeActMenu(); }
    else if (id === "file-picker") { closeFilePicker(); }
    else if (id === "paste-pop") { hidePastePop(); }
    else if (id === "snippet-pop") { hideSnippetPop(); }
    else if (id === "view-settings") { hideSettingsOverlay(); }
    else if (id === "err-pop") { hideErrPop(); }
}

function prepareOverlay(id) {
    for (var i = 0; i < overlayIds.length; i++) {
        if (overlayIds[i] !== id && overlayVisible(overlayIds[i])) {
            closeOverlay(overlayIds[i]);
        }
    }
}

function dismissVisibleOverlay() {
    for (var i = 0; i < overlayIds.length; i++) {
        if (overlayVisible(overlayIds[i])) {
            closeOverlay(overlayIds[i]);
            keepCaptureFocus();
            return true;
        }
    }
    return false;
}

function wireOverlayChrome() {
    for (var i = 0; i < overlayIds.length; i++) {
        (function (id) {
            var button = byId("close-" + id);
            if (!button) { return; } // Compose owns its cancellation handler.
            button.addEventListener("mousedown", function (ev) {
                stopTap(ev);
                closeOverlay(id);
                keepCaptureFocus();
            });
        }(overlayIds[i]));
    }
    document.addEventListener("keydown", function (ev) {
        if ((ev.keyCode || ev.which) === 27 && dismissVisibleOverlay()) { stopTap(ev); }
    });
}

/* A tap outside a popup closes it, and still does whatever it landed on.
   Buttons that toggle a popup count as inside, or the tap would reopen it.
   Compose has its own handler because closing it discards the draft. */
function closeOnOutsideTap(ev) {
    var menus = ["win-menu", "session-chip", "act-menu", "act-more"];
    var files = ["file-picker", "btn-files"];
    if ((menuOpen || actMenuOpen) && !tappedInside(ev, menus)) {
        closeWinMenu();
        closeActMenu();
    }
    if (filePickerOpen && !tappedInside(ev, files)) { closeFilePicker(); }
    if (currentView === "settings" &&
            !tappedInside(ev, ["view-settings", "tab-settings"].concat(menus, files))) {
        showView("view");
    }
    if (overlayVisible("paste-pop") && !tappedInside(ev, ["paste-pop"])) { hidePastePop(); }
    if (overlayVisible("snippet-pop") && !tappedInside(ev, ["snippet-pop"])) { hideSnippetPop(); }
    if (overlayVisible("err-pop") && !tappedInside(ev, ["err-pop", "state"])) { hideErrPop(); }
}

function showView(name) {
    prepareOverlay(name === "settings" ? "view-settings" : "");
    var settingsEl = byId("view-settings");
    var settingsOn = name === "settings";
    if (settingsOn) {
        clearMods();
    } else {
        holdVkb();
    }
    currentView = name;
    /* The terminal view stays visible behind the settings modal. */
    byId("view-main").style.display = "";
    if (settingsEl) {
        settingsEl.style.display = settingsOn ? "" : "none";
    }
    var gear = byId("tab-settings");
    if (gear) { gear.className = "tab" + (settingsOn ? " active" : ""); }
}

function setError(text) {
    text = text || "";
    if (text === lastErrorText) {
        return;
    }
    lastErrorText = text;
    /* Surface errors the moment they arrive; a cleared error hides the
       popup. (Same text is deduped above, so an unchanged Offline error
       does not re-pop on every poll.) */
    var pop = byId("err-pop");
    if (!pop) {
        return;
    }
    if (text) {
        byId("error-message").innerHTML = esc(text);
        // Do not cover an editor or another popup when a background poll fails.
        for (var i = 0; i < overlayIds.length; i++) {
            if (overlayIds[i] !== "err-pop" && overlayVisible(overlayIds[i])) { return; }
        }
        pop.style.display = "";
    } else {
        pop.style.display = "none";
    }
}

/* Error popup under the status chip: toggled by tapping the chip, closed
   by tapping anywhere else (or by opening another overlay). */
function toggleErrPop() {
    var pop = byId("err-pop");
    if (!pop) {
        return;
    }
    if (pop.style.display !== "none") {
        pop.style.display = "none";
        return;
    }
    if (lastErrorText) {
        prepareOverlay("err-pop");
        byId("error-message").innerHTML = esc(lastErrorText);
        pop.style.display = "";
    }
}

function hideErrPop() {
    var pop = byId("err-pop");
    if (pop) {
        pop.style.display = "none";
    }
}
