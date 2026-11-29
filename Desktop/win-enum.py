import ctypes, sys
from ctypes import wintypes
u = ctypes.windll.user32
pids = set(int(x) for x in sys.argv[1:]) if len(sys.argv) > 1 else None

rows = []
CB = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)

def cb(hwnd, _):
    pid = wintypes.DWORD(0)
    u.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if pids is not None and pid.value not in pids:
        return True
    buf = ctypes.create_unicode_buffer(512)
    u.GetWindowTextW(hwnd, buf, 512)
    r = wintypes.RECT()
    u.GetWindowRect(hwnd, ctypes.byref(r))
    rows.append((hwnd, pid.value, u.IsWindowVisible(hwnd),
                 (r.left, r.top, r.right, r.bottom), buf.value))
    return True

u.EnumWindows(CB(cb), 0)
for hwnd, pid, vis, rect, title in rows:
    print(f"h={hwnd} pid={pid} vis={vis} rect={rect} title={title!r}")
if not rows:
    print("(none)")
