/* Exercise real compose handlers and scroll synchronization, using ES5 DOM stubs. */
var assert = require('assert');
var fs = require('fs');
var vm = require('vm');
var timers = [];
var sent = [];
var elements = {};
var doc = { listeners: {}, activeElement: null };
doc.addEventListener = function (kind, fn) {
    if (!this.listeners[kind]) { this.listeners[kind] = []; }
    this.listeners[kind].push(fn);
};
function element(id, parent, tag) {
    var el = { id: id, parentNode: parent || doc, tagName: tag || 'DIV',
        style: { display: 'none' }, value: '', listeners: {},
        addEventListener: doc.addEventListener,
        focus: function () { doc.activeElement = this; },
        blur: function () { if (doc.activeElement === this) { doc.activeElement = null; } }
    };
    elements[id] = el;
    return el;
}
var pop = element('term-compose');
var field = element('f-compose', pop, 'TEXTAREA');
var send = element('btn-compose-send', pop, 'BUTTON');
var cancel = element('btn-compose-cancel', pop, 'BUTTON');
var sendIcon = element('send-icon', send, 'SPAN');
var closeIcon = element('close-icon', cancel, 'SPAN');
var capture = element('f-text', doc, 'INPUT');
var term = element('term');
var context = { document: doc, Date: Date,
    byId: function (id) { return elements[id] || null; },
    setTimeout: function (fn, ms) { timers.push(fn); return timers.length; },
    clearTimeout: function () {}
};
vm.createContext(context);
vm.runInContext(fs.readFileSync('kpm/waf/script.js', 'utf8'), context);
['hideSnippetPop','hidePastePop','hideErrPop','closeWinMenu','closeActMenu']
    .forEach(function (name) { context[name] = function () {}; });
context.showView = function () { context.holdVkb(); };
context.sendCmd = function (op) {
    sent.push(op);
    if (op.op === 'draft_clear') { context.composeDiscarding = false; }
};
context.afterPressFlash = function (fn) { timers.push(fn); };
function flush() { while (timers.length) { timers.shift()(); } }
function fire(target, kind, key, shift, y) {
    var event = { target: target, keyCode: key, clientY: y || 0, touches: [{clientY:y || 0}], stopped: false,
        shiftKey: !!shift, prevented: false,
        preventDefault: function () { this.prevented = true; }, stopPropagation: function () { this.stopped = true; } };
    var node = target;
    while (node && !event.stopped) {
        (node.listeners[kind] || []).forEach(function (fn) { fn.call(node, event); });
        node = node.parentNode;
    }
    return event;
}
context.wireCompose();
context.wireTerminalDrag();

fire(term, 'mousedown');
fire(term, 'mousedown');
flush();
assert(context.composeVisible(), 'opening double-tap must not trigger outside-close');
assert.strictEqual(doc.activeElement, field, 'first tap must not steal compose focus');
assert(context.otherInputFocused(), 'textarea must retain editing focus');
field.value = 'do not execute';
fire(closeIcon, 'mousedown');
flush();
assert(!context.composeVisible());
assert.strictEqual(doc.activeElement, capture);
assert(!sent.some(function (op) { return op.op === 'compose_send'; }));

context.showCompose('escape draft'); flush();
fire(field, 'keydown', 27); flush();
assert(!context.composeVisible());
assert(!sent.some(function (op) { return op.op === 'compose_send'; }));
context.showCompose('toolbar escape draft'); flush();
context.sendWithMods('key','Escape'); flush();
assert(!context.composeVisible());
assert(!sent.some(function (op) { return op.op === 'compose_send'; }));

context.showCompose('outside draft'); flush();
fire(term, 'mousedown'); flush();
assert(!context.composeVisible());
assert(!sent.some(function (op) { return op.op === 'compose_send'; }));

context.showCompose('old draft'); flush();
fire(send, 'mousedown');
fire(cancel, 'mousedown');
context.showCompose('new draft'); flush();
assert(!sent.some(function (op) { return op.op === 'compose_send'; }),
    'a cancelled Send callback must not send a new dialog draft');
fire(sendIcon, 'mousedown'); fire(sendIcon, 'mousedown'); flush();
assert.equal(sent.filter(function (op) { return op.op === 'compose_send'; }).length, 1);
assert(context.composeVisible(), 'the editor remains open until delivery is confirmed');
assert.equal(field.value, 'new draft');
var firstSend = sent.filter(function (op) { return op.op === 'compose_send'; })[0];
context.syncComposeStatus({composeDraft:'old',
    composeReceipt:{id:'older-send',state:'sent'}});
assert(context.composeVisible(), 'a stale receipt cannot clear the new draft');
context.syncComposeStatus({composeDraft:'',composeReceipt:{id:firstSend.id,state:'sent'}});
assert(!context.composeVisible());
assert.equal(field.value, '');
sent = [];
context.showCompose('with enter'); flush();
fire(field, 'keydown', 13); fire(field, 'keydown', 13); flush();
assert.equal(sent.filter(function (op) { return op.op === 'compose_send'; }).length, 1);
assert.equal(sent.filter(function (op) { return op.op === 'compose_send'; })[0].enter, true);
var secondSend = sent.filter(function (op) { return op.op === 'compose_send'; })[0];
fire(closeIcon,'mousedown'); flush();
assert(!context.composeVisible());
assert.equal(field.value,'with enter','closing during Send retains the draft');
assert(!sent.some(function (op) { return op.op === 'draft_clear'; }));
context.lastData={composeDraft:'with enter'};
context.showCompose(); flush();
assert.equal(field.value,'with enter');
context.syncComposeStatus({composeDraft:'with enter',
    composeReceipt:{id:secondSend.id,state:'uncertain',detail:'timeout'}});
assert(context.composeVisible(), 'an uncertain send retains the editor');
assert.equal(field.value, 'with enter');
assert.equal(context.composeSending,false);
context.lastData={composeDraft:'with enter',composeReceipt:{id:secondSend.id,state:'uncertain'}};
context.showCompose('new snippet'); flush();
assert.equal(field.value,'with enter','a snippet cannot replace an unconfirmed draft');

sent = [];
context.lastData={};
context.showCompose('first line'); flush();
var newline = fire(field, 'keydown', 13, true);
assert(!newline.prevented, 'Shift+Enter must preserve the native textarea newline');
assert(context.composeVisible());
assert(!sent.some(function (op) { return op.op === 'compose_send'; }),
    'editing a newline must not send remote input');
field.value = 'first line\nsecond line λ'; // Browser inserts the newline, not the key handler.
fire(sendIcon, 'mousedown'); fire(sendIcon, 'mousedown'); flush();
assert.equal(sent.filter(function (op) { return op.op === 'compose_send'; }).length,1);
assert.equal(sent.filter(function (op) { return op.op === 'compose_send'; })[0].text,
    'first line\nsecond line λ');
assert.equal(sent.filter(function (op) { return op.op === 'compose_send'; })[0].enter,false,
    'paper-plane sends the draft without appending Enter');
var thirdSend = sent.filter(function (op) { return op.op === 'compose_send'; })[0];
context.syncComposeStatus({composeDraft:'',composeReceipt:{id:thirdSend.id,state:'sent'}});

var markup = fs.readFileSync('kpm/waf/index.html', 'utf8');
assert(/<textarea[^>]*id="f-compose"[^>]*rows="5"/.test(markup));
assert(/id="btn-compose-send"[^>]*aria-label="Send text without Enter"[^>]*><span[^>]*>&#xF1D8;/.test(markup));
assert(/id="btn-compose-cancel"[^>]*aria-label="Close without sending"[^>]*><span[^>]*>&#xF00D;/.test(markup));

var clipboardOpens = 0;
var scrollOffsets = [];
context.showPastePop = function () { clipboardOpens++; };
context.scrollToOffset = function (offset) { scrollOffsets.push(offset); context.viewOffset = offset; };
term.getElementsByTagName = function () { return [{rows:[{offsetHeight:10}]}]; };
context.lastData = { rows:24, scrollback:new Array(80), copyMode:false };
context.viewOffset = 0;
['touchstart','mousedown'].forEach(function (kind) {
    context.lastTermTapAt = 0;
    fire(term,kind,null,false,100);
    flush(); // Run every timer, including any accidental long-press timer.
    fire(doc,'mousemove',null,false,105); flush(); // A slow start below drag threshold.
    fire(doc,'mousemove',null,false,130); flush();
});
assert.equal(clipboardOpens,0,'holding or slowly scrolling must never open clipboard history');
assert.deepEqual(scrollOffsets,[3,6],'touch and mouse drags follow finger distance in rows');
fire(doc,'mousemove',null,false,145); flush();
assert.equal(context.viewOffset,7,'continuing a drag moves another row');
fire(doc,'mousemove',null,false,115); flush();
assert.equal(context.viewOffset,4,'reversing a drag returns toward its start');
context.viewOffset = 0;
context.scrollPageUp();
assert.equal(context.viewOffset,24,'Oasis page-up advances a terminal page');
context.scrollUp();
assert.equal(context.viewOffset,25,'on-screen up advances one row');

context.pendingRestore = null;
context.switchPending = false;
context.dragActive = false;
context.viewOffset = 48;
context.scrollAckUntil = Date.now() + 10000;
context.syncDaemonScroll({scrollOffset:24,scrollRevision:100});
assert.equal(context.viewOffset, 24);
context.syncDaemonScroll({scrollOffset:0,scrollRevision:101});
assert.equal(context.viewOffset, 0, 'physical down must reach live');
context.syncDaemonScroll({scrollOffset:48,scrollRevision:100});
assert.equal(context.viewOffset, 0, 'older poll must not undo button scrolling');
context.syncDaemonScroll({scrollOffset:24,scrollRevision:102});
assert.equal(context.viewOffset, 24);
context.syncDaemonScroll({scrollOffset:0,scrollRevision:102});
assert.equal(context.viewOffset, 24, 'unmarked zero must not undo touch history');
context.syncDaemonScroll({scrollOffset:0,scrollRevision:103,copyMode:true});
assert.equal(context.viewOffset, 24, 'copy mode owns its own cursor');
console.log('WAF compose cancellation/focus/deduplication and physical scrolling: ok');
