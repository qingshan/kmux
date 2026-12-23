/* File picker: folders navigate, files load a quoted path into Compose. */

var filePickerOpen = false;
/* Pane cwd when the picker opened; insert paths are relative to this. */
var pickerRoot = "";
var lastPickerCwd = "";
var pickerAwaitingRoot = false;
var fileRows = [];

function isSafeShellWord(s) {
    return s && /^[A-Za-z0-9._/+\-]+$/.test(s);
}

function shellQuote(s) {
    s = String(s || "");
    if (isSafeShellWord(s)) {
        return s;
    }
    return "'" + s.replace(/'/g, "'\\''") + "'";
}

function joinPath(dir, name) {
    if (name === "..") {
        if (!dir || dir === "/") {
            return "/";
        }
        var i = dir.lastIndexOf("/");
        if (i <= 0) {
            return "/";
        }
        return dir.substring(0, i);
    }
    if (!dir || dir === "/") {
        return "/" + name;
    }
    return dir + "/" + name;
}

/* Relative to pickerRoot when listing is under it; otherwise absolute. */
function insertPath(root, listing, name) {
    if (name === "..") {
        return joinPath(listing, name);
    }
    if (!root || listing === root) {
        return name;
    }
    var abs = joinPath(listing, name);
    var prefix = root === "/" ? "/" : root + "/";
    if (abs.indexOf(prefix) === 0) {
        return abs.substring(prefix.length);
    }
    return abs;
}

function openFilePicker() {
    prepareOverlay("file-picker");
    var f = byId("f-text");
    if (f && document.activeElement === f) {
        f.blur();
    }
    clearMods();
    var search = byId("f-file-search");
    if (search) {
        search.value = "";
    }
    pickerRoot = "";
    lastPickerCwd = "";
    pickerAwaitingRoot = true;
    filePickerOpen = true;
    var btn = byId("btn-files");
    if (btn) {
        btn.className = "active";
    }
    var picker = byId("file-picker");
    if (picker) {
        picker.style.display = "";
    }
    var cwdEl = byId("file-cwd");
    if (cwdEl) {
        cwdEl.innerHTML = "Listing\u2026";
    }
    var list = byId("file-list");
    if (list) {
        list.innerHTML = '<div class="empty">Listing\u2026</div>';
    }
    sendCmd({ op: "list_files" });
    setTimeout(function () {
        var fs = byId("f-file-search");
        if (filePickerOpen && fs && document.activeElement !== fs) {
            fs.focus();
        }
    }, 0);
}

function closeFilePicker(restoreKeyboard) {
    filePickerOpen = false;
    pickerRoot = "";
    lastPickerCwd = "";
    pickerAwaitingRoot = false;
    var picker = byId("file-picker");
    if (picker) {
        picker.style.display = "none";
    }
    var btn = byId("btn-files");
    if (btn) {
        btn.className = "";
    }
    var search = byId("f-file-search");
    if (search && document.activeElement === search) {
        search.blur();
    }
    if (restoreKeyboard !== false) {
        holdVkb();
    }
}

function toggleFilePicker() {
    if (filePickerOpen) {
        closeFilePicker();
    } else {
        openFilePicker();
    }
}

function renderFilePicker(data) {
    var list = byId("file-list");
    var cwdEl = byId("file-cwd");
    if (!list || !filePickerOpen) {
        return;
    }
    var cwd = (data && data.cwd) || "";
    if (cwd && cwd !== lastPickerCwd) {
        var navigated = lastPickerCwd !== "";
        lastPickerCwd = cwd;
        if (pickerAwaitingRoot || !pickerRoot) {
            pickerRoot = cwd;
            pickerAwaitingRoot = false;
        }
        var searchBox = byId("f-file-search");
        if (searchBox && navigated) {
            searchBox.value = "";
        }
    }
    if (cwdEl) {
        cwdEl.innerHTML = esc(cwd || lastPickerCwd || "Listing\u2026");
    }
    var q = trimmed("f-file-search").toLowerCase();
    var files = (data && data.files) || [];
    var listed = [];
    var i;
    for (i = 0; i < files.length; i++) {
        if (files[i].name && !(files[i].name === ".." && cwd === "/")) { listed.push(files[i]); }
    }
    fileRows = fuzzyFilter(listed, q, function (file) { return file.name.toLowerCase(); });
    var html = "";
    for (i = 0; i < fileRows.length; i++) {
        var it = fileRows[i];
        var ico = it.dir ? ICON_FOLDER : ICON_FILE;
        var label = it.dir ? (it.name + "/") : it.name;
        html += '<div class="win-menu-item" data-kind="' +
            (it.dir ? "dir" : "file") + '" data-name="' +
            esc(it.name).replace(/'/g, "&#39;") + '">' +
            '<span class="win-ico">' + ico + "</span>" +
            esc(label) + "</div>";
    }
    if ((data && data.filesTruncated) && !q) {
        html += '<div class="empty">Listing truncated \u2014 type to search</div>';
    }
    if (!fileRows.length && html === "") {
        html = '<div class="empty">' +
            (q ? "No matches" : (cwd ? "Empty directory" : "Listing\u2026")) +
            "</div>";
    }
    list.innerHTML = html;
}

function pickFileResult() {
    if (!fileRows.length) {
        return;
    }
    applyFileRow(fileRows[0]);
}

function applyFileRow(it) {
    if (!it || !it.name) {
        return;
    }
    var listing = lastPickerCwd || pickerRoot || "";
    if (it.dir) {
        var next = joinPath(listing, it.name);
        sendCmd({ op: "list_files", path: next });
        return;
    }
    insertPickedFile(insertPath(pickerRoot, listing, it.name));
}

function insertPickedFile(path) {
    if (!path) {
        return;
    }
    closeFilePicker(false);
    showCompose(shellQuote(path));
}

function wireFilePicker() {
    var picker = byId("file-picker");
    picker.addEventListener("mousedown", function (ev) {
        var row = tappedNode(ev, picker, "data-kind");
        if (row) {
            /* Picking a file opens Compose, which cancels on any tap that
               reaches the document from outside it. */
            if (ev.stopPropagation) { ev.stopPropagation(); }
            applyFileRow({ name: row.getAttribute("data-name"), dir: row.getAttribute("data-kind") === "dir" });
        }
    });
    wireSearchBox("file-search-field", "f-file-search", function () { return filePickerOpen; },
        pickFileResult, renderFilePicker);
}
