#!/usr/bin/env python3
"""Rex behaviour outside the shared contract, against a private real server."""
import json
from pathlib import Path
import subprocess
import tempfile
import time
import urllib.request
import socket

from rex_lib import RexServer

ROOT = Path(__file__).resolve().parents[2]
# Stands in for the desktop app: a client that owns the block at its own size.
DESKTOP = '''
local a = rex.args
assert(rex.call("session.attach", {session_id = a.session}))
assert(rex.call("session.own_block", {session_id = a.session, block_ids = {a.block}}))
assert(rex.call("com.superlogical.terminal.resize",
  {session_id = a.session, block_id = a.block, args = {columns = 120, rows = 40}}))
print("ready")
rex.every(60000, function() end)
'''


def main():
    with tempfile.TemporaryDirectory(prefix='kmux-rex-') as directory:
        rex = RexServer(directory)
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        config = Path(directory) / 'proxy.json'
        config.write_text(json.dumps({'bind': '127.0.0.1', 'port': port, 'token': 'fixture',
                                      'hosts': [rex.host()]}))
        proxy = subprocess.Popen([str(ROOT / 'target/debug/kmux-proxy'), str(config)],
                                 stdout=subprocess.DEVNULL)
        desktops = []

        def post(path, body):
            body = json.dumps({'version': 1, 'token': 'fixture', 'machine': 'rex', **body}).encode()
            request = urllib.request.Request(f'http://127.0.0.1:{port}{path}', body,
                                             {'Content-Type': 'application/json'})
            try:
                with urllib.request.urlopen(request, timeout=25) as response:
                    return json.load(response)
            except urllib.error.HTTPError as error:
                raise RuntimeError(error.read().decode()) from error

        def call(op, expected=None, **action):
            return post('/v1/action', {'action': {'op': op, **action}, 'expected_pane': expected})

        def changes(after, timeout_ms):
            return post('/v1/changes', {'after': after, 'timeout_ms': timeout_ms})

        def until(predicate, message, timeout=10):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                value = predicate()
                if value:
                    return value
                time.sleep(.1)
            raise AssertionError(message)

        def screen_has(text):
            def check():
                snap = call('snapshot')
                return snap if text in '\n'.join(snap['terminal']['screen']) else None
            return check

        def new_session(label, *command):
            created = json.loads(rex.run('new', label, '--json', '--shell=none', '--', *command))
            window = created['initial_windows'][0]
            return created['session_id'], window['window_id'], window['block_ids'][0]

        def size(session, block):
            value = rex.terminal(session, block, 'size')
            return value['columns'], value['rows']

        def desktop(session, block):
            child = rex.popen('do', '--args', json.dumps({'session': session, 'block': block}),
                              '-e', DESKTOP)
            assert child.stdout.readline().strip() == 'ready'
            desktops.append(child)
            return child

        try:
            time.sleep(.5)
            session, window, block = new_session('sizing', 'sh')
            other_session, _, other_block = new_session('other', 'sh')
            desktop(session, block)
            assert size(session, block) == (120, 40)
            call('select', session=session, tab=window, pane=block)
            assert size(session, block) == (80, 24), 'select must claim the block at 80x24'
            call('select', session=other_session)
            until(lambda: size(session, block) == (120, 40), 'switching away must restore the desktop')
            call('select', session=session)
            assert size(session, block) == (80, 24)
            desktop(session, block)
            call('snapshot')
            assert size(session, block) == (120, 40), 'polling must not fight the desktop'
            call('select', session=session)
            assert size(session, block) == (80, 24), 'an explicit select claims it again'
            call('detach')
            until(lambda: size(session, block) == (120, 40), 'detach must restore the desktop')
            print('Rex sizing: claim, hand back, no fighting, reclaim, detach OK', flush=True)

            # A fresh screen keeps its prompt on row 0 with a real cursor.
            snap = call('select', session=other_session)
            assert snap['terminal']['screen'][0].strip(), snap['terminal']['screen'][:3]
            assert snap['terminal']['cursorY'] == 0 and snap['terminal']['cursorX'] > 0
            call('text', text="printf 'gap\\033[6Cend\\n'; seq 1 300000; printf 'TAIL_λ\\n'", paste=False)
            call('key', key='Enter')
            snap = until(screen_has('TAIL_λ'), 'large output did not arrive', timeout=30)
            snap = call('snapshot')
            rows = [row.rstrip() for row in snap['terminal']['screen']]
            tail = rows.index('TAIL_λ')
            assert rows[tail - 1] == '300000' and rows[tail - 20] == '299981', rows
            assert snap['terminal']['cursorY'] == tail + 1, (snap['terminal']['cursorY'], rows)
            assert len(json.dumps(snap)) < 1024 * 1024, 'scrollback must stay bounded'
            print('Rex capture: blank screen, cursor, large scrollback tail OK', flush=True)

            pane = snap['selection']['pane']
            for state, want in (('working', 'working'), ('blocked', 'blocked'),
                                ('error', 'blocked'), ('done', 'done')):
                call('text', pane, text=f"printf '\\033]7501;state={state}:app=kmux-fixture\\007'")
                call('key', pane, key='Enter')

                def reported():
                    found = next(p for p in call('snapshot')['panes'] if p['id'] == pane)
                    agent = found.get('agent') or {}
                    return agent == {'name': 'kmux-fixture', 'state': want, 'source': 'rex'}
                until(reported, 'agent state not shown: ' + state)
            print('Rex agents: reported states OK', flush=True)

            # Settle first, then prove kmux's own requests do not wake it.
            time.sleep(1)
            call('snapshot')
            revision = call('snapshot')['terminal']['eventRevision']
            quiet = changes(revision, 1500)
            assert quiet['event_updates'] and quiet['revision'] == revision, 'idle server caused a wakeup'
            rex.run('session', 'rename', other_session, 'renamed')
            assert changes(revision, 4000)['revision'] != revision
            until(lambda: any(s['name'] == 'renamed' for s in call('snapshot')['sessions']),
                  'external rename not shown')
            print('Rex events: quiet when idle, external rename wakes OK', flush=True)

            snap = call('create_session', name='--json')
            assert any(s['name'] == '--json' for s in snap['sessions'])
            snap = call('create_tab', cwd='/tmp')
            until(lambda: next(p for p in call('snapshot')['panes']
                               if p['tab'] == snap['selection']['tab'])['cwd'] == '/tmp',
                  'new tab ignored its directory')
            tab = snap['selection']['tab']
            snap = call('close_tab')
            assert all(t['id'] != tab for t in snap['tabs'])
            try:
                call('key', key='Bogus')
                raise AssertionError('unsupported key accepted')
            except RuntimeError as error:
                assert 'unsupported key' in str(error)
            print('Rex tabs: option-like names, directory, close, key validation OK', flush=True)

            rex.stop()
            try:
                call('snapshot')
                raise AssertionError('a stopped server must be reported')
            except RuntimeError as error:
                assert 'disconnected' in str(error), error
            rex.start()

            def recovered():
                try:
                    return call('snapshot')['terminal']['connected']
                except RuntimeError:
                    return False
            until(recovered, 'proxy did not reconnect', timeout=20)
            print('Rex recovery: server restart OK', flush=True)
        finally:
            proxy.terminate()
            proxy.wait(timeout=10)
            for child in desktops:
                child.kill()
                child.wait()
            time.sleep(.5)
            held = subprocess.run(['pgrep', '-f', rex.address + ' (do|events)'],
                                  capture_output=True, text=True).stdout.split()
            rex.stop()
            assert not held, 'bridge left Rex clients behind: ' + ' '.join(held)


if __name__ == '__main__':
    main()
