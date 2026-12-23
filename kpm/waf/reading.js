/* Reading mode: hides the keyboard and fills the page with local history. */

var readingMode = false;
var readingLayoutTimer = null;
var readingLayoutPasses = 0;

function readingViewportRows(liveRows) {
    var area = byId("term-area");
    var wrap = byId("term");
    var chrome = byId("kb-chrome");
    var table = wrap && wrap.getElementsByTagName ?
        wrap.getElementsByTagName("table")[0] : null;
    var top = area && typeof area.offsetTop === "number" ? area.offsetTop : 0;
    var chromeHeight = chrome && chrome.offsetHeight ? chrome.offsetHeight : 0;
    var avail = (typeof window !== "undefined" && window.innerHeight) ?
        (window.innerHeight - top - chromeHeight) : 0;
    var rowH = 0;
    if (table && table.rows && table.rows.length && table.rows[0].offsetHeight) {
        rowH = table.rows[0].offsetHeight;
    }
    if (avail < 1 || rowH < 1) {
        return liveRows;
    }
    var n = Math.floor(avail / rowH);
    if (n < liveRows) {
        return liveRows;
    }
    if (n > 72) {
        return 72;
    }
    return n;
}

function setReadingMode(on) {
    on = !!on;
    if (readingMode === on) {
        paintReadingChrome();
        return;
    }
    readingMode = on;
    lastPaintedRows = [];
    lastPaintedCols = 0;
    if (readingMode) {
        clearMods();
        showPanel("scroll");
        var field = byId("f-text");
        if (field && document.activeElement === field && field.blur) {
            field.blur();
        }
        scheduleReadingLayout();
    } else {
        if (readingLayoutTimer) {
            clearTimeout(readingLayoutTimer);
            readingLayoutTimer = null;
        }
        if (!composeVisible() && !otherInputFocused()) {
            holdVkb();
        }
        if (lastData) {
            safeRender(lastData);
        }
        syncScrollPage();
    }
    paintReadingChrome();
}

function toggleReadingMode() {
    setReadingMode(!readingMode);
}

function paintReadingChrome() {
    var body = document.body;
    var roots = [document.documentElement, body];
    var r;
    for (r = 0; r < roots.length; r++) {
        if (roots[r]) {
            var cls = roots[r].className || "";
            cls = cls.replace(/(^|\s)reading(\s|$)/g, " ").replace(/^\s+|\s+$/g, "");
            roots[r].className = readingMode ? (cls ? cls + " reading" : "reading") : cls;
        }
    }
    var toolsBtn = byId("btn-read");
    var tabRead = byId("tab-read");
    if (toolsBtn) {
        toolsBtn.className = readingMode ? "active" : "";
    }
    if (tabRead) {
        tabRead.className = "tab" + (readingMode ? " active" : "");
    }
}

function relayoutReading() {
    if (!readingMode) {
        return;
    }
    lastPaintedRows = [];
    lastPaintedCols = 0;
    if (lastData) {
        safeRender(lastData);
    }
    syncScrollPage();
}

function scheduleReadingLayout() {
    readingLayoutPasses = 0;
    if (readingLayoutTimer) {
        clearTimeout(readingLayoutTimer);
        readingLayoutTimer = null;
    }
    function pass() {
        if (!readingMode) {
            return;
        }
        relayoutReading();
        readingLayoutPasses += 1;
        if (readingLayoutPasses < 4) {
            readingLayoutTimer = setTimeout(pass, readingLayoutPasses === 1 ? 200 : 400);
        }
    }
    pass();
}
