/* The terminal table: cells, row HTML, and in-place painting. */

var searchNeedle = ""; /* lowercase; empty = no highlight */
var cmdHistIdx = -1; /* hist index of selected shell command, or -1 */
var lastPaintedRows = []; /* previous <tr> HTML, for in-place row patches */
var lastPaintedCols = 0;
var rowCache = {};
var rowCacheKeys = [];
var rowCacheNext = 0;

/* Patch dirty <tr>s in place. A full innerHTML of 80x24 cells forces the
   e-ink driver to refresh the whole pane; one row is a small rectangle.
   Fall back to a full rebuild when most rows changed (page, redraw) or
   if this WebKit rejects tr.innerHTML. */
function paintScreen(htmlRows, cols) {
    var wrap = byId("term");
    var table = wrap.getElementsByTagName("table")[0];
    var i;
    var dirty = 0;
    if (table && lastPaintedCols === cols && table.rows.length === htmlRows.length) {
        for (i = 0; i < htmlRows.length; i++) {
            if (lastPaintedRows[i] !== htmlRows[i]) {
                dirty += 1;
            }
        }
        if (dirty === 0) {
            return;
        }
        if (dirty <= htmlRows.length / 2) {
            try {
                for (i = 0; i < htmlRows.length; i++) {
                    if (lastPaintedRows[i] !== htmlRows[i]) {
                        var inner = htmlRows[i];
                        if (inner.substring(0, 4) === "<tr>") {
                            inner = inner.substring(4, inner.length - 5);
                        }
                        table.rows[i].innerHTML = inner;
                        lastPaintedRows[i] = htmlRows[i];
                    }
                }
                return;
            } catch (err) {
                /* fall through to a full table rebuild */
            }
        }
    }
    var html = "<colgroup>";
    for (i = 0; i < cols; i++) {
        html += "<col>";
    }
    html += "</colgroup>" + htmlRows.join("");
    wrap.innerHTML = "<table class=\"term\" cellpadding=\"0\" cellspacing=\"0\">" +
        html + "</table>";
    lastPaintedCols = cols;
    lastPaintedRows = htmlRows.slice(0);
}

/* kmuxd emits one Unicode scalar per cell. Mesquite has no codePointAt,
   so walk UTF-16 without splitting surrogate pairs (e.g. 🌐). */
function scalars(s) {
    var out = [];
    var i = 0;
    while (i < s.length) {
        var c = s.charCodeAt(i);
        if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
            var d = s.charCodeAt(i + 1);
            if (d >= 0xDC00 && d <= 0xDFFF) {
                out.push(s.substring(i, i + 2));
                i += 2;
                continue;
            }
        }
        out.push(s.charAt(i));
        i += 1;
    }
    return out;
}

function termTd(cls, text, span) {
    var inner = esc(text);
    if (!inner || inner === " ") {
        inner = "\u00a0";
    }
    return "<td" + (span > 1 ? " colspan=\"" + span + "\"" : "") +
        (cls ? " class=\"" + cls + "\"" : "") + ">" + inner + "</td>";
}

function attrClass(ch) {
    if (ch === "b") { return "b"; }
    if (ch === "i") { return "i"; }
    if (ch === "B") { return "bi"; }
    return "";
}

/* Display columns for one scalar. kmuxd stores one cell per Unicode
   scalar; i still advances by 1 after a wide glyph (the extra column
   comes from the table, not by eating the next cell).
   - Emoji / CJK: 2. A 1-col <td> with overflow:visible painted the
     globe over the space in "🌐 devbox".
   - Nerd Font PUA: 1. U+F054 is one tmux column; colspan=2 put the
     prompt cursor one cell right of tmux. */
function glyphCols(ch) {
    if (!ch) {
        return 1;
    }
    var c0 = ch.charCodeAt(0);
    if (c0 >= 0xD800 && c0 <= 0xDBFF) {
        return 2;
    }
    if (c0 >= 0xE000 && c0 <= 0xF8FF) {
        return 1;
    }
    if ((c0 >= 0x1100 && c0 <= 0x115F) ||
            (c0 >= 0x2E80 && c0 <= 0xA4CF && c0 !== 0x303F) ||
            (c0 >= 0xAC00 && c0 <= 0xD7A3) ||
            (c0 >= 0xF900 && c0 <= 0xFAFF) ||
            (c0 >= 0xFE10 && c0 <= 0xFE19) ||
            (c0 >= 0xFE30 && c0 <= 0xFE6F) ||
            (c0 >= 0xFF00 && c0 <= 0xFF60) ||
            (c0 >= 0xFFE0 && c0 <= 0xFFE6)) {
        return 2;
    }
    return 1;
}

/* Cell indexes in `text` that belong to a case-insensitive match. */
function hitCells(text, needle) {
    var out = {};
    if (!needle || !text) {
        return out;
    }
    var cells = scalars(text);
    var lows = [];
    var i;
    for (i = 0; i < cells.length; i++) {
        lows.push(cells[i].toLowerCase());
    }
    var joined = lows.join("");
    var from = 0;
    var p;
    while ((p = joined.indexOf(needle, from)) !== -1) {
        var cell = 0;
        var pos = 0;
        while (cell < lows.length && pos + lows[cell].length <= p) {
            pos += lows[cell].length;
            cell += 1;
        }
        var endPos = p + needle.length;
        var j = cell;
        var pos2 = pos;
        while (j < lows.length && pos2 < endPos) {
            out[j] = true;
            pos2 += lows[j].length;
            j += 1;
        }
        from = p + 1;
        if (!needle.length) {
            break;
        }
    }
    return out;
}

/* Fish prompt as captured by kmux: `❯` (U+276F) + space, then the
   command. Desktop tmux copy-mode matches Nerd Font `` + nbsp; accept
   both, plus a couple of common prompt arrows. */
function isPromptGlyph(ch) {
    return ch === "\u276F" || ch === "\uF054" || ch === "\u276D" ||
        ch === "\u25B6";
}

function promptCmdHits(text) {
    var hits = {};
    var cells = scalars(text || "");
    var i;
    var start = -1;
    for (i = 0; i < cells.length; i++) {
        if (isPromptGlyph(cells[i])) {
            start = i + 1;
            if (start < cells.length &&
                    (cells[start] === "\u00A0" || cells[start] === " ")) {
                start += 1;
            }
            break;
        }
    }
    if (start < 0) {
        return null;
    }
    var end = cells.length;
    while (end > start && (cells[end - 1] === " " || cells[end - 1] === "\u00A0")) {
        end -= 1;
    }
    if (end <= start) {
        return null;
    }
    for (i = start; i < end; i++) {
        hits[i] = true;
    }
    return hits;
}

/* Wide glyphs get colspan=2; extra width is taken from trailing
   columns so the row still fills `cols`. */
function rowHtml(text, attrs, rowIdx, histIdx) {
    var cols = (lastData && lastData.cols) ? lastData.cols : 80;
    var cursorAt = null;
    if (rowIdx !== null && lastData && rowIdx === lastData.cursorY && viewOffset === 0) {
        cursorAt = lastData.cursorX;
        if (cursorAt < 0 || cursorAt >= cols) {
            cursorAt = null;
        }
    }
    var cacheKey = JSON.stringify([cols, text, attrs || "", cursorAt,
        searchNeedle, histIdx === cmdHistIdx]);
    if (Object.prototype.hasOwnProperty.call(rowCache, cacheKey)) {
        return rowCache[cacheKey];
    }
    var cells = scalars(text);
    while (cells.length < cols) {
        cells.push(" ");
    }
    if (cells.length > cols) {
        cells.length = cols;
    }
    var a = attrs || "";
    while (a.length < cols) {
        a += ".";
    }
    a = a.substring(0, cols);

    var hits = hitCells(text, searchNeedle);
    if (histIdx === cmdHistIdx) {
        var cmdHits = promptCmdHits(text);
        var hk;
        if (cmdHits) {
            for (hk in cmdHits) {
                if (cmdHits.hasOwnProperty(hk)) {
                    hits[hk] = true;
                }
            }
        }
    }

    var tds = [];
    var i = 0;
    var used = 0;
    while (i < cols && used < cols) {
        var w = glyphCols(cells[i]);
        if (w < 1) {
            w = 1;
        }
        if (used + w > cols) {
            w = cols - used;
        }
        var cls = (cursorAt !== null && i === cursorAt) ? "cur" : attrClass(a.charAt(i));
        if (hits[i]) {
            cls = cls ? (cls + " hl") : "hl";
        }
        tds.push(termTd(cls, cells[i], w));
        used += w;
        i += 1;
    }
    while (used < cols) {
        tds.push(termTd("", "\u00a0", 1));
        used += 1;
    }
    var html = "<tr>" + tds.join("") + "</tr>";
    // Bound memory to two maximum-height views, including rows just scrolled off.
    if (rowCacheKeys.length === 144) {
        delete rowCache[rowCacheKeys[rowCacheNext]];
    }
    rowCacheKeys[rowCacheNext] = cacheKey;
    rowCacheNext = (rowCacheNext + 1) % 144;
    rowCache[cacheKey] = html;
    return html;
}

function viewportRows(data) {
    var live = (data && data.rows) ? data.rows : 24;
    if (!readingMode || !data || data.copyMode || data.altScreen) {
        return live;
    }
    return readingViewportRows(live);
}

function fillTermHtmlRows(htmlRows, nrows) {
    htmlRows = htmlRows || [];
    nrows = nrows || 24;
    while (htmlRows.length < nrows) {
        var pad = htmlRows.length;
        htmlRows.push(rowHtml("", "", pad, pad));
    }
    if (htmlRows.length > nrows) {
        htmlRows.length = nrows;
    }
    return htmlRows;
}

function paintFullGrid(htmlRows, cols, nrows) {
    paintScreen(fillTermHtmlRows(htmlRows, nrows || 24), cols || 80);
}

function collectTermHtmlRows(data, paintOff, rows, attrs, sb) {
    var live = rows.length || 24;
    var viewRows = viewportRows(data);
    var htmlRows = [];
    var i;
    if (paintOff > sb.length) {
        paintOff = sb.length;
    }
    if (paintOff === 0) {
        /* Live view: skip reversing the full 500-line scrollback. Reading
           mode only prepends the extra visible history above the live
           80x24, without resizing the remote pane. */
        if (viewRows > live && sb.length) {
            var extra = Math.min(viewRows - live, sb.length);
            var prefix = sb.slice(0, extra).reverse();
            var base = sb.length - extra;
            for (i = 0; i < prefix.length; i++) {
                var histText = prefix[i] || "";
                var ha = histText ? new Array(histText.length + 1).join(".") : "";
                htmlRows.push(rowHtml(histText, ha, null, base + i));
            }
        }
        for (i = 0; i < rows.length; i++) {
            htmlRows.push(rowHtml(rows[i] || "", attrs[i] || "", i, sb.length + i));
        }
    } else {
        /* History in display order: scrolled-out lines (oldest first) then
           the live screen. Show EXACTLY `viewRows` rows — a window into the
           history — so the terminal box never grows when paging. */
        var total = sb.length + rows.length;
        var hist = sb.slice().reverse().concat(rows);
        var endIdx = total - paintOff;
        var startIdx = Math.max(0, endIdx - viewRows);
        var screenStart = Math.max(startIdx, total - live);
        for (i = startIdx; i < endIdx; i++) {
            var isScreen = i >= screenStart;
            var idx = isScreen ? (i - (total - live)) : null;
            var a = isScreen ? (attrs[idx] || "") : "";
            var rowText = hist[i] || "";
            if (!isScreen && a.length === 0 && rowText) {
                a = new Array(rowText.length + 1).join(".");
            }
            htmlRows.push(rowHtml(rowText, a, idx, i));
        }
    }
    return fillTermHtmlRows(htmlRows, viewRows);
}

function screenHasContent(rows, sb) {
    if (sb && sb.length) {
        return true;
    }
    var i;
    for (i = 0; i < (rows || []).length; i++) {
        if (String(rows[i] || "").replace(/[\s\u00a0]/g, "") !== "") {
            return true;
        }
    }
    return false;
}
