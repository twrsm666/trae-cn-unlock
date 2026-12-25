import ctypes, sys, time, json, os
from ctypes import wintypes

u32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32

u32.WindowFromPoint.argtypes = [wintypes.POINT]
u32.WindowFromPoint.restype = wintypes.HWND
u32.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
u32.GetAncestor.restype = wintypes.HWND
u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
u32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
u32.mouse_event.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
u32.keybd_event.argtypes = [wintypes.BYTE, wintypes.BYTE, wintypes.DWORD, ctypes.c_void_p]
u32.OpenClipboard.argtypes = [wintypes.HWND]
u32.GetClipboardData.argtypes = [wintypes.UINT]
u32.GetClipboardData.restype = wintypes.HANDLE
u32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
k32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
k32.GlobalAlloc.restype = wintypes.HANDLE
k32.GlobalLock.argtypes = [wintypes.HANDLE]
k32.GlobalLock.restype = ctypes.c_void_p
k32.GlobalUnlock.argtypes = [wintypes.HANDLE]

CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002

def get_clip():
    txt = None
    if u32.OpenClipboard(None):
        h = u32.GetClipboardData(CF_UNICODETEXT)
        if h:
            p = k32.GlobalLock(h)
            if p:
                txt = ctypes.wstring_at(p)
                k32.GlobalUnlock(h)
        u32.CloseClipboard()
    return txt

def set_clip(s):
    data = (s + '\0').encode('utf-16-le')
    h = k32.GlobalAlloc(GMEM_MOVEABLE, len(data))
    p = k32.GlobalLock(h)
    ctypes.memmove(p, data, len(data))
    k32.GlobalUnlock(h)
    for _ in range(12):
        if u32.OpenClipboard(None):
            u32.EmptyClipboard()
            u32.SetClipboardData(CF_UNICODETEXT, h)
            u32.CloseClipboard()
            return True
        time.sleep(0.05)
    return False

def click_at(x, y):
    u32.SetCursorPos(x, y)
    time.sleep(0.08)
    u32.mouse_event(0x0002, 0, 0, 0, None)
    time.sleep(0.05)
    u32.mouse_event(0x0004, 0, 0, 0, None)

def tap(vk):
    u32.keybd_event(vk, 0, 0, None)
    time.sleep(0.035)
    u32.keybd_event(vk, 0, 2, None)

def ctrl_combo(vk):
    u32.keybd_event(0x11, 0, 0, None)
    time.sleep(0.05)
    tap(vk)
    time.sleep(0.03)
    u32.keybd_event(0x11, 0, 2, None)

if __name__ == '__main__':
    mode = sys.argv[1]
    base = os.path.dirname(os.path.abspath(__file__))
    cal = json.load(open(os.path.join(base, 'runtime', 'calibration.json'), encoding='utf-8'))

    # Find window root from calibration anchor point if possible, fallback Trae process main window
    pt = wintypes.POINT(int(cal['x']), int(cal['y']))
    root = u32.GetAncestor(u32.WindowFromPoint(pt), 2)
    rc = wintypes.RECT()
    u32.GetWindowRect(root, ctypes.byref(rc))
    w = rc.right - rc.left
    h = rc.bottom - rc.top
    tx = int(rc.left + cal['relX'] * w)
    ty = int(rc.top + cal['relY'] * h)

    click_at(tx, ty)
    time.sleep(0.45)

    if mode in ('paste_enter', 'paste_ctrlenter'):
        old = get_clip()
        payload = open(sys.argv[2], encoding='utf-8').read().strip()
        okc = set_clip(payload)
        time.sleep(0.2)
        ctrl_combo(0x56)  # Ctrl+V
        time.sleep(0.65)
        if mode == 'paste_enter':
            tap(0x0D)
        else:
            ctrl_combo(0x0D)  # Ctrl+Enter
        time.sleep(0.9)
        if old is not None:
            set_clip(old)
        print('SENT_OK mode=' + mode + ' clip_ok=' + str(okc) + ' pos=' + str((tx, ty)))
    elif mode == 'ctrlenter_only':
        ctrl_combo(0x0D)
        time.sleep(0.4)
        print('CTRLENTER_SENT')
