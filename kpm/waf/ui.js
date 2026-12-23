/* Icons, tap feedback, and list matching shared by the other files. */

/* Nerd Font icon codepoints (glyphs verified present in the bundled font). */
var ICON_SESSION = "\uF120"; /* session/workspace: fa-terminal */

var ICON_ACTIVE = "\uF0DA"; /* current window marker: caret-right */
var ICON_SERVER = "\uF233"; /* host: fa-server */
var ICON_PANE = "\uF0DB"; /* pane: fa-columns */
var ICON_AGENT = "\uF007"; /* agent: fa-user */
var ICON_MORE = "\uF141"; /* more-actions: fa-ellipsis-h */
var ICON_FOLDER = "\uF07B"; /* file picker: fa-folder */
var ICON_FILE = "\uF15B"; /* file picker: fa-file */
var PRESS_FLASH_MS = 300; /* e-ink needs a held invert before navigation */

function closestButton(node) {
    while (node && node !== document) {
        var tag = node.tagName ? node.tagName.toLowerCase() : "";
        if (tag === "button") {
            return node;
        }
        /* Window tabs and the session chip are spans, not <button>. */
        var cls = " " + (node.className || "") + " ";
        if (cls.indexOf(" wintab ") !== -1) {
            return node;
        }
        node = node.parentNode;
    }
    return null;
}

/* Invert for a beat so a tap is visible on e-ink. Inline styles so a
   later className rewrite (Ctrl latch, tab active) does not cancel it.
   Timeout instead of mouseup: this WebKit often never sends mouseup.
   The session chip's .active is fill-inverted too; treat it like a tab. */
function flashPressed(el) {
    if (!el) {
        return;
    }
    var cls = " " + (el.className || "") + " ";
    var on = cls.indexOf(" active ") >= 0;
    el.style.backgroundColor = on ? "#fff" : "#000";
    el.style.color = on ? "#000" : "#fff";
    setTimeout(function () {
        el.style.backgroundColor = "";
        el.style.color = "";
    }, PRESS_FLASH_MS);
}

/* Run after the invert has been on screen (Settings/Exit/session chip
   change class or leave the app in the same tap). */
function afterPressFlash(fn) {
    setTimeout(fn, PRESS_FLASH_MS);
}

function fuzzyScore(q, text) {
    /* Subsequence ("fuzzy") match: every q char must appear in text in
       order. Higher score for the leading char, for chars starting a
       token (after ':'/' '/'.'/'/'), and for consecutive chars. */
    var ti = 0;
    var prev = -2;
    var total = 0;
    var run = 0;
    var first = true;
    for (var qi = 0; qi < q.length; qi++) {
        var c = q.charAt(qi);
        var found = text.indexOf(c, ti);
        if (found < 0) {
            return 0;
        }
        var step = 1;
        if (first && found === 0) {
            step += 8;
        } else if (found > 0 && ": ./-".indexOf(text.charAt(found - 1)) !== -1) {
            step += 4;
        }
        if (found === prev + 1) {
            run += 1;
            step += run * 2;
        } else {
            run = 0;
        }
        total += step;
        ti = found + 1;
        prev = found;
        first = false;
    }
    return total;
}

/* Items matching a lowercase query, best first; everything when it is empty. */
function fuzzyFilter(items, query, textOf) {
    var shown = [];
    var out = [];
    var i;
    for (i = 0; i < items.length; i++) {
        var score = query ? fuzzyScore(query, textOf(items[i])) : 1;
        if (score) { shown.push({ score: score, item: items[i], order: i }); }
    }
    if (query) {
        shown.sort(function (a, b) { return b.score - a.score || a.order - b.order; });
    }
    for (i = 0; i < shown.length; i++) { out.push(shown[i].item); }
    return out;
}

function trimmed(id) {
    return (byId(id).value || "").replace(/^\s+|\s+$/g, "");
}

function stopTap(ev) {
    if (ev.preventDefault) { ev.preventDefault(); }
    if (ev.stopPropagation) { ev.stopPropagation(); }
}

/* The tapped node or its nearest parent below `root` that has `attr`, so a
   tap on a row's text, icon, or padding still picks the row. */
function tappedNode(ev, root, attr) {
    var node = ev.target || ev.srcElement;
    while (node && node !== root) {
        if (node.getAttribute && node.getAttribute(attr)) { return node; }
        node = node.parentNode;
    }
    return null;
}

function tappedInside(ev, ids) {
    var node = ev.target || ev.srcElement;
    while (node && node !== document) {
        for (var i = 0; i < ids.length; i++) {
            if (node.id === ids[i]) { return true; }
        }
        node = node.parentNode;
    }
    return false;
}

/* A popup's search row. Tapping anywhere on it focuses the box, Enter picks,
   and any other key filters the list again. */
function wireSearchBox(rowId, inputId, isOpen, pick, refilter) {
    var input = byId(inputId);
    byId(rowId).addEventListener("mousedown", function (ev) {
        if ((ev.target || ev.srcElement) === input) { return; }
        /* This WebKit swallows a focus inside a mousedown, so defer it. */
        setTimeout(function () {
            if (isOpen() && document.activeElement !== input) { input.focus(); }
        }, 0);
    });
    function pickOnEnter(ev) {
        if ((ev.keyCode || ev.which) !== 13) { return false; }
        pick();
        if (ev.preventDefault) { ev.preventDefault(); }
        return true;
    }
    input.addEventListener("keydown", pickOnEnter);
    input.addEventListener("keyup", function (ev) {
        if (!pickOnEnter(ev) && lastData) { refilter(lastData); }
    });
}

/* Rows that load their text into Compose once the tap has been shown. */
function wirePickList(listId, attr, load) {
    var list = byId(listId);
    list.addEventListener("mousedown", function (ev) {
        var row = tappedNode(ev, list, attr);
        if (ev.stopPropagation) { ev.stopPropagation(); }
        if (row) {
            afterPressFlash(function () { load(parseInt(row.getAttribute(attr), 10)); });
        }
    });
}
