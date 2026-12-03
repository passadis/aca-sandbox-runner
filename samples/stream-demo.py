# Demo for ACA Sandbox Runner: press Ctrl+Alt+Shift+R and watch the "ACA Sandbox" output panel.
# Each line should appear about a second apart. Without live streaming they'd all arrive at the end.
import platform
import sys
import time

print(f"Hello from {platform.node()} running Python {platform.python_version()} on {platform.platform()}")

for i in range(1, 6):
    print(f"step {i}/5 ...", flush=True)
    time.sleep(1)

print("this line goes to stderr", file=sys.stderr)
print("done ✓")
