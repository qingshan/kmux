"""List one directory for the file picker, without touching the user's terminal."""
import json
import os
import signal
import sys

LIMIT = 500  # Keeps a huge directory from ballooning the Kindle's status.json.

signal.alarm(5)
path = sys.argv[1]
assert os.path.isabs(path)
names = sorted(os.listdir(path))
print(json.dumps({
    "files": [{"name": name, "dir": os.path.isdir(os.path.join(path, name))}
              for name in names[:LIMIT]],
    "truncated": len(names) > LIMIT,
}))
