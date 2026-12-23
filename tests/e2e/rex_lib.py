"""An isolated Rex server: private socket and state, never the developer's own."""
import json
import os
from pathlib import Path
import pwd
import subprocess
import time

TERMINAL = 'com.superlogical.terminal.'


class RexServer:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.address = 'unix://' + str(self.directory / 'rex.sock')
        self.environment = {k: v for k, v in os.environ.items() if not k.startswith('REX_')}
        self.environment['REX_AUTOSTART'] = '0'
        # A missing config keeps the developer's init.lua out of the fixture.
        config = self.directory / 'rex-init.lua'
        config.write_text('')
        self.environment['REX_CONFIG'] = str(config)
        self.process = None
        self.start()

    def host(self, host_id='rex'):
        return {'id': host_id, 'target': 'local:' + pwd.getpwuid(os.getuid()).pw_name,
                'backend': 'rex', 'rexServer': self.address}

    def start(self):
        self.process = subprocess.Popen(
            ['rex', 'server', 'run', '--listen', self.address,
             '--state-dir', str(self.directory / 'rex-state')], env=self.environment,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 10
        while subprocess.run(self.command('api', 'call', 'server.version'), env=self.environment,
                             capture_output=True).returncode:
            assert time.monotonic() < deadline, 'Rex fixture server did not start'
            time.sleep(.1)

    def stop(self):
        self.process.terminate()
        self.process.wait(timeout=15)

    def command(self, *args):
        return ['rex', '-S', self.address, *args]

    def run(self, *args):
        return subprocess.run(self.command(*args), env=self.environment, check=True,
                              capture_output=True, text=True).stdout

    def popen(self, *args):
        return subprocess.Popen(self.command(*args), env=self.environment,
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True)

    def terminal(self, session, block, method):
        return json.loads(self.run('api', 'call', '-s', session, TERMINAL + method,
                                   json.dumps({'block_id': block})))
