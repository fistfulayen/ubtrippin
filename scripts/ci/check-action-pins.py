"""Reject mutable action and reusable workflow references in CI."""
from pathlib import Path
import re
import sys

failed = False
for workflow in Path(".github/workflows").glob("*.y*ml"):
    for number, line in enumerate(workflow.read_text().splitlines(), 1):
        match = re.match(r"""^\s*(?:-\s*)?['"]?uses['"]?\s*:\s*['"]?([^\s'"]*)""", line)
        if match:
            ref = match.group(1)
            if not ref.startswith("./") and not re.fullmatch(r"[^@]+@[0-9a-f]{40}", ref):
                print(f"{workflow}:{number} requires an immutable action reference")
                failed = True
sys.exit(int(failed))
