/* Keyboard row, sticky modifiers, and the hidden field that captures typing. */

var kbPanel = "scroll";
var modCtrl = false;
var modAlt = false;

/* The VKB delivers special keys either as real key events or — on this
   old WebKit — as the key's label text committed into the capture field
   (e.g. the value becomes "Backspace"). Route both to the daemon's key op. */
var CAPTURE_KEYS = {
    "Backspace": "Backspace", "Delete": "Delete",
    "Enter": "Enter", "Tab": "Tab", "Escape": "Escape", "Esc": "Escape",
    "Up": "Up", "Down": "Down", "Left": "Left", "Right": "Right",
    "Home": "Home", "End": "End", "PageUp": "PageUp", "PageDown": "PageDown"
};

function otherInputFocused() {
    var a = document.activeElement;
    var tag = a && a.tagName ? a.tagName.toLowerCase() : "";
    return !!(a && (tag === "input" || tag === "textarea") && a.id !== "f-text");
}

/* Keep the Kindle keyboard up by holding focus on #f-text, unless the
   user is typing in settings / window search / chrome search. */
function holdVkb() {
    if (readingMode || composeVisible() || otherInputFocused()) {
        return;
    }
    var f = byId("f-text");
    if (!f) {
        return;
    }
    setTimeout(function () {
        if (composeVisible() || otherInputFocused()) {
            return;
        }
        if (f && document.activeElement !== f) {
            f.focus();
        }
    }, 0);
}

function keepCaptureFocus() {
    holdVkb();
}

/* Terminal view: tap the screen to bring up the on-screen keyboard and
   type straight into the pane. The f-text field is the keyboard's capture
   target — each keystroke is forwarded to the daemon and
   the field cleared, so the VKB acts as a raw keypad. */
function focusTerminalKeyboard() {
    if (composeVisible()) { return; }
    if (readingMode) {
        var search = byId("f-scroll-search");
        if (search && document.activeElement === search && search.blur) {
            search.blur();
        }
        return;
    }
    var f = byId("f-text");
    if (f) {
        f.value = "";
        /* blur+focus: focus() on an already-focused field is a no-op on
           this WebKit, so a second tap re-summons the VKB if it dropped */
        if (document.activeElement === f) {
            f.blur();
        }
        f.focus();
    }
}

function showPanel(name) {
    if (name === "ctrl" || name === "ai" || name === "custom") {
        name = "prompt";
    }
    if (name === "tmux") {
        name = "scroll";
    }
    kbPanel = name || "scroll";
    var ids = ["scroll", "prompt", "tools"];
    var i;
    for (i = 0; i < ids.length; i++) {
        var pan = byId("panel-" + ids[i]);
        if (pan) {
            pan.style.display = ids[i] === kbPanel ? "" : "none";
        }
    }
    var tabs = byId("kb-stabs");
    if (tabs) {
        var btns = tabs.getElementsByTagName("button");
        for (i = 0; i < btns.length; i++) {
            var on = btns[i].getAttribute("data-panel") === kbPanel;
            btns[i].className = on ? "active" : "";
        }
    }
    if (kbPanel === "prompt") {
        renderPromptPanel();
    }
}

function clearMods() {
    modCtrl = false;
    modAlt = false;
    paintMods();
}

function toggleMod(name) {
    if (name === "ctrl") {
        modCtrl = !modCtrl;
    } else if (name === "alt") {
        modAlt = !modAlt;
    }
    paintMods();
}

function paintMods() {
    var bar = byId("kb-toolbar");
    if (!bar) {
        return;
    }
    var btns = bar.getElementsByTagName("button");
    var i;
    for (i = 0; i < btns.length; i++) {
        var m = btns[i].getAttribute("data-mod");
        if (!m) {
            continue;
        }
        var on = (m === "ctrl" && modCtrl) || (m === "alt" && modAlt);
        btns[i].className = on ? "active" : "";
    }
}

/* Named keys stay tmux names (Up, Escape, PageUp). Letters lowercased. */
function tmuxToken(key) {
    if (!key) {
        return "";
    }
    if (key === "Esc") {
        return "Escape";
    }
    if (CAPTURE_KEYS[key]) {
        return CAPTURE_KEYS[key];
    }
    if (key.length === 1) {
        return key.toLowerCase();
    }
    return key;
}

function hasKeyPrefix(key) {
    return key.indexOf("C-") === 0 || key.indexOf("M-") === 0 ||
        key.indexOf("S-") === 0 || key.indexOf("K:") === 0;
}

/* Apply sticky Ctrl/Alt to a tmux key name ("c", "Up", "C-c"). */
function sendWithMods(kind, value) {
    if (kind === "key" && (value === "Escape" || value === "Esc") && dismissVisibleOverlay()) {
        return;
    }
    maybeYankClipboard(kind, value);
    var key = value;
    if (kind === "text" && value && value.length === 1) {
        if (modCtrl || modAlt) {
            kind = "key";
            key = tmuxToken(value);
        }
    }
    if (kind === "key") {
        if (!hasKeyPrefix(key)) {
            if (modCtrl && modAlt) {
                key = "C-M-" + tmuxToken(key);
            } else if (modCtrl) {
                key = "C-" + tmuxToken(key);
            } else if (modAlt) {
                key = "M-" + tmuxToken(key);
            }
        }
        sendCmd({ op: "key", key: key });
        if (modCtrl || modAlt) {
            clearMods();
        }
        keepCaptureFocus();
        return;
    }
    sendCmd({ op: "text", text: value });
    keepCaptureFocus();
}

/* Send a line: a slash command or a prompt reply, then Enter. */
function sendLine(line) {
    sendCmd({ op: "text", text: line });
    sendCmd({ op: "key", key: "Enter" });
    keepCaptureFocus();
}

/* Custom shortcut sequence: space-separated tokens. "C-c" is a key,
   "/foo" is text+Enter, anything else is literal text. */
function sendSequence(seq) {
    var s = (seq || "").replace(/^\s+|\s+$/g, "");
    if (!s) {
        return;
    }
    if (s.charAt(0) === "/" && s.indexOf(" ") < 0) {
        sendLine(s);
        return;
    }
    var parts = s.split(/\s+/);
    var i;
    for (i = 0; i < parts.length; i++) {
        var t = parts[i];
        if (CAPTURE_KEYS[t] || /^(C|M|S)-/.test(t) || t.indexOf("K:") === 0) {
            sendCmd({ op: "key", key: CAPTURE_KEYS[t] || t });
        } else {
            sendCmd({ op: "text", text: t });
        }
    }
    keepCaptureFocus();
}

function flushCaptureInput() {
    var f = byId("f-text");
    var v = f.value;
    if (!v) {
        return;
    }
    var key = CAPTURE_KEYS[v];
    if (key) {
        sendWithMods("key", key);
    } else {
        sendWithMods("text", v);
    }
    f.value = "";
}

function wireTerminalKeyboard() {
    var f = byId("f-text");
    if (!f) {
        return;
    }
    /* keyup and input both flush; the value is cleared after the first so
       the second event never double-sends. */
    f.addEventListener("keyup", flushCaptureInput);
    f.addEventListener("input", flushCaptureInput);
    /* Enter and Backspace always go to tmux; the capture field is empty
       between flushes. The VKB stays up. */
    f.addEventListener("keydown", function (ev) {
        var k = ev.keyCode || ev.which;
        if (k === 13) {
            sendWithMods("key", "Enter");
            this.value = "";
            if (ev.preventDefault) { ev.preventDefault(); }
            return false;
        }
        if (k === 8) {
            sendWithMods("key", "Backspace");
            if (ev.preventDefault) { ev.preventDefault(); }
            return false;
        }
        return true;
    });
    /* Tap the terminal: keyboard up, typing goes straight to the pane,
       unless the tap was the tail of a drag-to-scroll gesture. */
    byId("term").addEventListener("click", function () {
        var draggedJustNow = dragMoved && Date.now() < dragEndAt;
        dragActive = false;
        if (!draggedJustNow) { focusTerminalKeyboard(); }
    });
    f.addEventListener("blur", function () {
        setTimeout(holdVkb, 50);
    });
}

var KB_ACTIONS = {
    "search-back": function () { searchScrollback("back"); },
    "search-fwd": function () { searchScrollback("fwd"); },
    "search-clear": function () { clearScrollSearch(); },
    "cmd-prev": function () { selectCmd("prev"); },
    "cmd-next": function () { selectCmd("next"); },
    files: function () { toggleFilePicker(); },
    paste: function () { afterPressFlash(showPastePop); keepCaptureFocus(); },
    snippets: function () { afterPressFlash(showSnippetPop); keepCaptureFocus(); },
    read: function () { afterPressFlash(toggleReadingMode); }
};
var KB_SCROLL = {
    up: function () { scrollUp(); },
    down: function () { scrollDown(); },
    bottom: function () { scrollBottom(); }
};
/* What each data- attribute on a button in the keyboard row does. */
var KB_BUTTONS = {
    "data-panel": function (name) { showPanel(name); keepCaptureFocus(); },
    "data-mod": function (name) { toggleMod(name); keepCaptureFocus(); },
    "data-scroll": function (dir) { KB_SCROLL[dir](); keepCaptureFocus(); },
    "data-act": function (name) { KB_ACTIONS[name](); },
    "data-key": function (key) { sendWithMods("key", key); },
    "data-text": function (text) { sendWithMods("text", text); },
    "data-slash": function (cmd) { sendLine(cmd); },
    "data-prompt": function (reply) { sendLine(reply); },
    "data-seq": function (seq) { sendSequence(seq); }
};

function wireKbChrome() {
    var chrome = byId("kb-chrome");
    chrome.addEventListener("mousedown", function (ev) {
        var target = ev.target || ev.srcElement;
        /* Keep focus on the capture field unless the search box was tapped. */
        if ((target.tagName || "").toLowerCase() !== "input" && ev.preventDefault) {
            ev.preventDefault();
        }
        for (var attr in KB_BUTTONS) {
            var node = tappedNode(ev, chrome, attr);
            if (node) {
                KB_BUTTONS[attr](node.getAttribute(attr));
                return;
            }
        }
    });
    byId("f-scroll-search").addEventListener("keydown", function (ev) {
        if ((ev.keyCode || ev.which) !== 13) { return; }
        searchScrollback("back");
        if (ev.preventDefault) { ev.preventDefault(); }
    });
    byId("f-scroll-search").addEventListener("focus", holdVkb);
    showPanel(kbPanel);
}
