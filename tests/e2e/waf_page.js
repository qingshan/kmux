/* Loads the WAF for host tests. Scripts come from index.html in page order, so
 * a new file is tested without editing every scenario. `load` runs them in a
 * scenario's own stubs; `open` starts the whole page on a small fake DOM with
 * a virtual clock, so taps go through the real startup wiring. */
var fs = require('fs');
var path = require('path');
var vm = require('vm');
var ROOT = path.join(__dirname, '../..');
var WAF = path.join(ROOT, 'kpm/waf');
var VOID_TAGS = /^(?:br|col|input|link|meta)$/;

function markup() { return fs.readFileSync(path.join(WAF, 'index.html'), 'utf8'); }

/* The package's own scripts, without the shared waf-base.js. */
function scripts() {
    var found = [];
    markup().replace(/<script[^>]*\bsrc="([^"?]+)/g, function (_, name) {
        if (name !== 'waf-base.js') { found.push(path.join(WAF, name)); }
    });
    return found;
}

function run(files, context) {
    files.forEach(function (file) {
        vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    });
}

function load(context) {
    vm.createContext(context);
    run(scripts(), context);
    return context;
}

function decode(text) {
    return text.replace(/&#x([0-9a-f]+);/gi, function (_, n) { return String.fromCharCode(parseInt(n, 16)); })
        .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(n); })
        .replace(/&hellip;/g, '\u2026').replace(/&quot;/g, '"').replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function open(options) {
    options = options || {};
    var now = 1000000;
    var nextTimer = 0;
    var timers = {};
    var page = { sent: [], status: options.status || {} };
    var doc;

    function Node(tag, parent) {
        this.tagName = tag.toUpperCase();
        this.parentNode = parent;
        this.children = [];
        this.attrs = {};
        this.listeners = {};
        this.style = {};
        this.className = '';
        this.value = '';
        this.id = '';
        this.html = '';
    }
    Node.prototype = {
        getAttribute: function (name) {
            return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
        },
        setAttribute: function (name, value) { this.attrs[name] = String(value); },
        addEventListener: function (kind, fn) {
            (this.listeners[kind] || (this.listeners[kind] = [])).push(fn);
        },
        getElementsByTagName: function (tag) {
            return this.find(function (node) { return node.tagName === tag.toUpperCase(); });
        },
        find: function (test) {
            var out = [];
            this.children.forEach(function (child) {
                if (test(child)) { out.push(child); }
                out = out.concat(child.find(test));
            });
            return out;
        },
        focus: function () {
            if (doc.activeElement === this) { return; }
            if (doc.activeElement) { doc.activeElement.blur(); }
            doc.activeElement = this;
            emit(this, 'focus', {}, true);
        },
        blur: function () {
            if (doc.activeElement !== this) { return; }
            doc.activeElement = null;
            emit(this, 'blur', {}, true);
        },
        select: function () {}
    };
    Object.defineProperty(Node.prototype, 'innerHTML', {
        get: function () { return this.html; },
        set: function (html) { this.html = String(html); this.children = []; parse(this, this.html); }
    });
    Object.defineProperty(Node.prototype, 'rows', {
        get: function () { return this.getElementsByTagName('tr'); }
    });
    Object.defineProperty(Node.prototype, 'offsetHeight', {
        get: function () { return this.tagName === 'TR' ? 20 : 0; }
    });

    function parse(root, html) {
        var node = root;
        html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(\/?)([a-z0-9]+)((?:"[^"]*"|[^>"])*)>/gi,
            function (_, closing, tag, rest) {
                if (closing) {
                    if (node !== root) { node = node.parentNode; }
                    return;
                }
                var child = new Node(tag, node);
                rest.replace(/([\w-]+)="([^"]*)"/g, function (_, name, value) {
                    value = decode(value);
                    child.attrs[name] = value;
                    if (name === 'id' || name === 'value') { child[name] = value; }
                    if (name === 'class') { child.className = value; }
                    if (name === 'style' && /display:\s*none/.test(value)) { child.style.display = 'none'; }
                });
                if (child.style.display === undefined) { child.style.display = ''; }
                node.children.push(child);
                if (!VOID_TAGS.test(tag)) { node = child; }
            });
    }

    function emit(target, kind, fields, local) {
        var ev = { target: target, stopped: false, prevented: false,
            preventDefault: function () { this.prevented = true; },
            stopPropagation: function () { this.stopped = true; } };
        Object.keys(fields || {}).forEach(function (name) { ev[name] = fields[name]; });
        for (var node = target; node && !ev.stopped; node = local ? null : node.parentNode) {
            (node.listeners[kind] || []).slice().forEach(function (fn) { fn.call(node, ev); });
        }
        return ev;
    }

    doc = new Node('#document', null);
    doc.activeElement = null;
    doc.execCommand = function () { return true; };
    doc.getElementById = function (id) {
        return doc.find(function (node) { return node.id === id; })[0] || null;
    };
    parse(doc, markup().replace(/<script[\s\S]*?<\/script>/g, ''));
    doc.documentElement = doc.getElementsByTagName('html')[0];
    doc.body = doc.getElementsByTagName('body')[0];

    function FakeDate() { return new Date(now); }
    FakeDate.now = function () { return now; };
    function Xhr() {}
    Xhr.prototype.open = function (_, url) { this.url = url.split('?')[0]; };
    Xhr.prototype.send = function () {
        this.readyState = 4;
        this.status = 200;
        this.responseText = this.url === 'status.json' ? JSON.stringify(page.status) :
            fs.readFileSync(path.join(WAF, this.url), 'utf8');
        this.onreadystatechange();
    };
    var windowNode = new Node('#window', null);
    windowNode.innerHeight = 1000;
    windowNode.kindle = {
        messaging: {
            sendStringMessage: function (_, name, body) { page.sent.push(JSON.parse(body)); },
            sendMessage: function () {}
        },
        appmgr: { back: function () { page.sent.push({ op: 'exit' }); } }
    };
    var context = vm.createContext({
        document: doc, window: windowNode, Date: FakeDate, XMLHttpRequest: Xhr,
        setTimeout: function (fn, ms) { timers[++nextTimer] = { fn: fn, at: now + (ms || 0) }; return nextTimer; },
        clearTimeout: function (id) { delete timers[id]; }
    });
    run([path.join(ROOT, 'common/waf-base.js')].concat(options.scripts || scripts()), context);

    page.context = context;
    page.document = doc;
    page.window = windowNode;
    page.emit = emit;
    page.byId = doc.getElementById;
    page.visible = function (id) { return page.byId(id).style.display !== 'none'; };
    /* Run timers in order; polling never ends, so always give a duration. */
    page.wait = function (ms) {
        var until = now + ms;
        while (true) {
            var due = Object.keys(timers).filter(function (id) { return timers[id].at <= until; })
                .sort(function (a, b) { return timers[a].at - timers[b].at || a - b; })[0];
            if (!due) { break; }
            var timer = timers[due];
            delete timers[due];
            now = Math.max(now, timer.at);
            timer.fn();
        }
        now = until;
    };
    /* A tap is mousedown only: Mesquite rarely delivers mouseup or click. */
    page.tap = function (target) {
        var node = typeof target === 'string' ? page.byId(target) : target;
        if (!node) { throw new Error('nothing to tap: ' + target); }
        var ev = emit(node, 'mousedown', { clientY: 100 });
        page.wait(1000);
        return ev;
    };
    page.key = function (target, code, fields) {
        fields = fields || {};
        fields.keyCode = code;
        emit(page.byId(target), 'keydown', fields);
        emit(page.byId(target), 'keyup', fields);
        page.wait(1000);
    };
    page.withData = function (name, value) {
        return doc.find(function (node) { return node.getAttribute('data-' + name) === value; })[0];
    };
    page.take = function (op) {
        var found = page.sent.filter(function (sent) { return sent.op === op; });
        page.sent.length = 0;
        return found;
    };
    emit(doc, 'DOMContentLoaded', {});
    page.wait(1000);
    return page;
}

module.exports = { load: load, markup: markup, open: open, scripts: scripts };
