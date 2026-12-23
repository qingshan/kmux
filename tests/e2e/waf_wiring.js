/* Taps on the real page markup reach the right command or popup. This is the
 * only scenario that runs the complete startup handler. */
var assert = require('assert');
var fs = require('fs');
var path = require('path');
var waf = require('./waf_page.js');

var rows = [];
while (rows.length < 24) { rows.push(rows.length ? '' : '\u276F make test'); }
var history = [];
while (history.length < 60) { history.push('line ' + history.length); }
var status = {
    configured: true, connected: true, activeHost: 'outbox', session: 's1', rows: 24, cols: 80,
    cursorX: 2, cursorY: 0, screen: rows, attrs: [], scrollback: history, scrollOffset: 0,
    cwd: '/home/dev', files: [{name: '..', dir: true}, {name: 'src', dir: true}, {name: 'my file', dir: false}],
    hosts: [{id: 'outbox', name: 'Outbox'}, {id: 'devbox', name: 'Devbox'}],
    sessions: ['S s1 1'], sessionNames: {s1: 'Main'}, tabNames: {t1: 'Shell', t2: 'Logs'},
    windows: ['W s1 t1 Shell *', 'W s1 t2 Logs -'], panes: ['P s1 t1 p1 0 fish [80x24] 1'],
    clipboardHistory: ['copied text'],
    sessionCatalog: [{machine: 'outbox', sessions: [{id: 's1', name: 'Main'}]},
        {machine: 'devbox', sessions: [{id: 's9', name: 'Remote'}], tabs: [{id: 't9', name: 'Review'}],
            panes: [{id: 'p9', session: 's9', tab: 't9', command: 'codex'}],
            agent_panes: [{id: 'p9', session: 's9', tab: 't9', agent: {name: 'Reviewer', state: 'blocked'}}]}]
};

// Every script in the folder is on the page, versioned with the package.
var version = JSON.parse(fs.readFileSync('kpm/manifest.json', 'utf8')).version.join('.');
var assets = waf.markup().match(/(?:src|href)="[^"]+\.(?:js|css)[^"]*"/g);
assets.forEach(function (asset) {
    assert(asset.indexOf('?v=' + version + '"') > 0, asset + ' must load the package version');
});
assert.deepEqual(waf.scripts().map(function (file) { return path.basename(file); }).sort(),
    fs.readdirSync('kpm/waf').filter(function (name) { return /\.js$/.test(name); }).sort());

var page = waf.open({status: status});

// Startup asks for updates, paints the live screen, and draws both tabs.
assert.equal(page.take('watch_start').length, 1);
assert.equal(page.byId('term').getElementsByTagName('tr').length, 24);
assert(page.byId('window-tabs').innerHTML.indexOf('Logs') > 0);

function tapped(target, op) {
    page.sent.length = 0;
    page.tap(typeof target === 'string' ? page.byId(target) : target);
    var found = page.take(op);
    assert.equal(found.length, 1, 'one ' + op + ' command per tap');
    return found[0];
}

// Tab strip.
var tab = page.byId('window-tabs').find(function (node) { return node.getAttribute('data-id') === 't2'; })[0];
assert.equal(tapped(tab, 'window').index, 't2');
tapped(page.withData('kind', 'wintab-new'), 'new_window');
page.tap('act-more');
assert(page.visible('act-menu'));
tapped(page.withData('op', 'next_window'), 'next_window');
assert(!page.visible('act-menu'));

// Switcher rows, its search box, and closing it by tapping outside.
page.tap('session-chip');
assert(page.visible('win-menu'));
assert.equal(tapped(page.withData('id', 's9'), 'host_session').id, 'devbox');
assert(!page.visible('win-menu'));
page.tap('session-chip');
page.byId('f-menu-search').value = 'remote';
page.key('f-menu-search', 69); // a letter's keyup filters the list
page.sent.length = 0;
page.key('f-menu-search', 13);
assert.deepEqual(page.take('host_session').map(function (op) { return op.session; }), ['s9'],
    'keydown and keyup report one Enter');
page.tap('session-chip');
page.tap(page.withData('menu-group', 'hosts'));
var star = page.byId('menu-list').find(function (node) { return node.getAttribute('data-kind') === 'save-toggle'; })[1];
assert.equal(tapped(star, 'place_toggle').host, 'devbox');
assert(page.visible('win-menu'), 'saving a place keeps the switcher open');
page.tap('term');
assert(!page.visible('win-menu'));

// The status chip jumps to the blocked agent.
assert.equal(page.byId('state').innerHTML, 'Needs input');
assert.equal(tapped('state', 'host_pane').pane, 'p9');

// Files: folders navigate, files go to Compose.
page.wait(5000);
assert(page.sent.every(function (op) { return op.op !== 'list_files'; }));
tapped('btn-files', 'list_files');
assert.equal(tapped(page.withData('name', 'src'), 'list_files').path, '/home/dev/src');
page.tap(page.withData('name', 'my file'));
assert(!page.visible('file-picker'));
assert.equal(page.byId('f-compose').value, "'my file'");
var sent = tapped('btn-compose-send', 'compose_send');
assert.equal(sent.enter, false);
assert.equal(sent.expected_pane, 'p1');
status.composeReceipt = {id: sent.id, state: 'sent'};
page.wait(2000);
assert(!page.visible('term-compose'));

// Clipboard and snippet rows load Compose too; an outside tap closes a popup.
page.tap('btn-paste');
page.tap(page.withData('clip-index', '0'));
assert.equal(page.byId('f-compose').value, 'copied text');
page.tap('btn-compose-cancel');
page.tap('btn-snippets');
assert(page.visible('snippet-pop'));
page.tap('window-tabs');
assert(!page.visible('snippet-pop'));

// Keyboard row, prompt reply, sticky Ctrl, and page-turn buttons.
assert.equal(tapped(page.withData('key', 'Tab'), 'key').key, 'Tab');
page.tap(page.withData('mod', 'ctrl'));
page.byId('f-text').value = 'c';
page.sent.length = 0;
page.emit(page.byId('f-text'), 'input', {});
assert.equal(page.take('key')[0].key, 'C-c');
page.emit(page.document, 'keydown', {keyCode: 33});
assert.equal(page.take('scroll_to')[0].offset, 24, 'a page button moves one terminal height');
tapped('btn-bottom', 'scroll_to');

// Settings save without echoing the token back into the field.
page.tap('tab-settings');
assert(page.visible('view-settings'));
tapped('btn-diagnose', 'diagnose');
page.byId('f-token').value = ' example ';
assert.equal(tapped('btn-save', 'config_set').token, 'example');
assert.equal(page.byId('f-token').value, '');
assert(!page.visible('view-settings'));
tapped('btn-exit', 'exit');
// A pane left in its scrollback returns to the same lines, even if it grew.
// kmuxd clears the screen on a host switch, then fills in the new pane.
function switchHost(id, windows, panes, scrollback) {
    page.context.jumpToHost(id);
    status.activeHost = id;
    status.connected = false;
    status.screen = status.scrollback = status.windows = status.panes = [];
    page.wait(3000);
    status.connected = true;
    status.screen = rows;
    status.scrollback = scrollback;
    status.windows = windows;
    status.panes = panes;
    page.wait(3000);
}
var windows = status.windows;
var panes = status.panes;
page.emit(page.document, 'keydown', {keyCode: 33});
page.wait(3000);
switchHost('devbox', ['W s1 t9 Review *'], ['P s1 t9 p9 0 codex [80x24] 1'], history);
assert.equal(page.context.viewOffset, 0, 'another pane starts live');
switchHost('outbox', windows, panes, ['new line'].concat(history));
assert.equal(page.context.viewOffset, 25);

// A tab tap is answered late: polls still show the old tab for a moment. Its
// saved lines must survive that, and a second tap made before the answer.
function showTab(tab, pane) {
    status.windows = ['W s1 t1 Shell ' + (tab === 't1' ? '*' : '-'), 'W s1 t2 Logs ' + (tab === 't2' ? '*' : '-')];
    status.panes = ['P s1 ' + tab + ' ' + pane + ' 0 fish [80x24] 1'];
    page.wait(3000);
}
page.tap(page.withData('id', 't2'));
page.wait(1500);
assert.equal(page.context.viewOffset, 0, 'a tab switch shows Live at once');
page.tap(page.withData('id', 't2'));
page.wait(1500);
showTab('t2', 'p2');
assert.equal(page.context.viewOffset, 0, 'the other tab starts live');
page.tap(page.withData('id', 't1'));
page.wait(1500);
showTab('t1', 'p1');
assert.equal(page.context.viewOffset, 25, 'the first tab returns to its lines');
// A switch that never happens leaves the pane at Live for good.
page.tap(page.withData('id', 't1'));
page.wait(9000);
page.tap(page.withData('id', 't2'));
showTab('t2', 'p2');
page.tap(page.withData('id', 't1'));
showTab('t1', 'p1');
assert.equal(page.context.viewOffset, 0);

// A busy Kindle can report the old position long after the jump back to live.
page.context.scrollToOffset(3);
status.scrollOffset = 3;
page.wait(3000);
page.tap('btn-bottom');
page.wait(5000);
assert.equal(page.context.viewOffset, 0, 'a late status must not undo the jump to live');
status.scrollOffset = 0;
page.wait(3000);
assert.equal(page.context.viewOffset, 0);

console.log('WAF wiring: startup, taps, popups, keys and settings OK');
