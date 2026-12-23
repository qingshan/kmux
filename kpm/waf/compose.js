/* Compose: an editable draft that is kept until its delivery is known. */

var composeSending = false;
var composeGeneration = 0;
var composeRequestId = "";
var composeSequence = 0;
var composeDraftTimer = null;
var composeDraftGeneration = 0;
var composeDiscarding = false;
var lastComposeReceiptKey = "";

function composeVisible() {
    var pop = byId("term-compose");
    return !!(pop && pop.style.display !== "none");
}

function setComposeStatus(message) {
    var inline = byId("compose-status");
    var badge = byId("send-status");
    if (inline) { inline.innerHTML = esc(message || ""); }
    if (badge) {
        var shortText = message.indexOf("Delivery uncertain") === 0 ? "Send uncertain" :
            (message.indexOf("Not sent") === 0 ? "Not sent" : message);
        badge.innerHTML = esc(shortText || "");
        badge.style.display = message ? "" : "none";
    }
}

function scheduleComposeDraft() {
    if (composeSending) { return; }
    var generation = ++composeDraftGeneration;
    if (composeDraftTimer) { clearTimeout(composeDraftTimer); }
    composeDraftTimer = setTimeout(function () {
        if (generation !== composeDraftGeneration) { return; }
        composeDraftTimer = null;
        var field = byId("f-compose");
        if (field) { sendCmd({op:"draft_set",text:field.value}); }
    }, 400);
}

function syncComposeStatus(data) {
    var receipt = data.composeReceipt;
    if (composeDiscarding) {
        if (!receipt) { composeDiscarding = false; setComposeStatus(""); }
        return;
    }
    if (!receipt || (composeRequestId && receipt.id !== composeRequestId)) { return; }
    var key = receipt.id + ":" + receipt.state;
    if (key === lastComposeReceiptKey) { return; }
    lastComposeReceiptKey = key;
    var field = byId("f-compose");
    if (receipt.state === "sending") {
        composeSending = true;
        if (field) { field.readOnly = true; }
        setComposeStatus("Sending…");
        return;
    }
    composeSending = false;
    composeRequestId = "";
    if (field) { field.readOnly = false; }
    if (receipt.state === "sent") {
        composeDraftGeneration++;
        if (composeDraftTimer) { clearTimeout(composeDraftTimer); composeDraftTimer = null; }
        if (field) { field.value = ""; }
        if (composeVisible()) { hideCompose(); keepCaptureFocus(); }
        setComposeStatus("Sent");
        setTimeout(function () {
            var badge = byId("send-status");
            if (lastComposeReceiptKey === key && badge) { badge.style.display = "none"; }
        }, 3000);
    } else {
        if (field && !field.value) { field.value = data.composeDraft || ""; }
        setComposeStatus(receipt.state === "rejected" ?
            "Not sent. Draft kept. " + (receipt.detail || "") :
            "Delivery uncertain. Check the pane before resending.");
    }
}

function hideCompose() {
    composeGeneration += 1;
    var pop = byId("term-compose");
    var field = byId("f-compose");
    if (field && document.activeElement === field) { field.blur(); }
    if (pop) { pop.style.display = "none"; }
}

function cancelCompose() {
    hideCompose();
    if (composeSending) { keepCaptureFocus(); return; }
    composeDraftGeneration++;
    if (composeDraftTimer) { clearTimeout(composeDraftTimer); composeDraftTimer = null; }
    var field = byId("f-compose");
    if (field) { field.value = ""; }
    composeDiscarding = true;
    if (sendCmd({op:"draft_clear"}) === false) { composeDiscarding = false; }
    setComposeStatus("");
    lastTermTapAt = 0;
    keepCaptureFocus();
}

function showCompose(text) {
    var pop = byId("term-compose");
    var field = byId("f-compose");
    if (!pop || !field) { return; }
    if (composeSending && typeof text === "string") {
        text = undefined; /* Keep the in-flight draft until Send resolves. */
    }
    if (typeof text === "string" && lastData && lastData.composeReceipt &&
            lastData.composeReceipt.state === "uncertain" && lastData.composeDraft &&
            text !== lastData.composeDraft) {
        text = undefined; /* A new picker/snippet must not replace an unconfirmed send. */
    }
    showView("view");
    pop.style.display = "";
    var generation = ++composeGeneration;
    field.value = (typeof text === "string") ? text :
        (composeSending && field.value ? field.value : ((lastData && lastData.composeDraft) || ""));
    if (typeof text === "string") { scheduleComposeDraft(); }
    setTimeout(function () {
        if (composeVisible() && generation === composeGeneration) { field.focus(); }
    }, 0);
}

function sendCompose(withEnter) {
    var field = byId("f-compose");
    var text;
    if (!composeVisible() || composeSending) { return; }
    text = field ? field.value : "";
    if (!text && !withEnter) { return; }
    if (unescape(encodeURIComponent(text)).length > 65536) {
        setComposeStatus("Not sent. Draft exceeds 64 KB.");
        return;
    }
    composeDiscarding = false;
    composeDraftGeneration++;
    if (composeDraftTimer) { clearTimeout(composeDraftTimer); composeDraftTimer = null; }
    composeRequestId = Date.now().toString(36) + "-" + (++composeSequence).toString(36);
    composeSending = true;
    if (field) { field.readOnly = true; }
    setComposeStatus("Sending…");
    if (sendCmd({op:"compose_send",id:composeRequestId,text:text,enter:!!withEnter}) === false) {
        composeSending = false;
        composeRequestId = "";
        if (field) { field.readOnly = false; }
        setComposeStatus("Not sent. Draft kept.");
    }
}

function wireCompose() {
    byId("btn-compose-send").addEventListener("mousedown", function (ev) {
        if (ev.preventDefault) { ev.preventDefault(); }
        var generation = composeGeneration;
        afterPressFlash(function () {
            if (generation === composeGeneration) { sendCompose(false); }
        });
    });
    byId("btn-compose-cancel").addEventListener("mousedown", function (ev) {
        if (ev.preventDefault) { ev.preventDefault(); }
        if (ev.stopPropagation) { ev.stopPropagation(); }
        cancelCompose();
    });
    byId("f-compose").addEventListener("keydown", function (ev) {
        var key = ev.keyCode || ev.which;
        if (key === 13 && ev.shiftKey) {
            if (ev.stopPropagation) { ev.stopPropagation(); }
            return true; /* Keep the textarea's native newline editing. */
        }
        if (key === 13 || key === 27) {
            if (ev.preventDefault) { ev.preventDefault(); }
            if (ev.stopPropagation) { ev.stopPropagation(); }
            if (key === 27) { cancelCompose(); } else { sendCompose(true); }
            return false;
        }
        return true;
    });
    byId("f-compose").addEventListener("input", scheduleComposeDraft);
    document.addEventListener("mousedown", function (ev) {
        if (!composeVisible()) { return; }
        var node = ev.target || ev.srcElement;
        while (node && node !== document) {
            if (node.id === "term-compose") { return; }
            node = node.parentNode;
        }
        cancelCompose();
    });
}
