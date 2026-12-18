"""Windows default input for one explicitly requested dictation. No audio files."""

import ctypes as ct
import os
import sys
import threading


DENIED, MISSING, BUSY, FORMAT, UNAVAILABLE, TOO_SHORT = range(10, 16)
RATE = 16000
LIMIT = 180


class Format(ct.Structure):
    _pack_ = 1
    _fields_ = [("tag", ct.c_uint16), ("channels", ct.c_uint16),
                ("rate", ct.c_uint32), ("bytes_sec", ct.c_uint32),
                ("align", ct.c_uint16), ("bits", ct.c_uint16), ("extra", ct.c_uint16)]


class Header(ct.Structure):
    _fields_ = [("data", ct.c_void_p), ("length", ct.c_uint32), ("recorded", ct.c_uint32),
                ("user", ct.c_size_t), ("flags", ct.c_uint32), ("loops", ct.c_uint32),
                ("next", ct.c_void_p), ("reserved", ct.c_size_t)]


def privacy_blocked():
    import winreg
    key = r"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone"
    for hive, path in ((winreg.HKEY_LOCAL_MACHINE, key), (winreg.HKEY_CURRENT_USER, key),
                       (winreg.HKEY_CURRENT_USER, key + r"\NonPackaged")):
        try:
            with winreg.OpenKey(hive, path) as handle:
                if winreg.QueryValueEx(handle, "Value")[0] == "Deny":
                    return True
        except FileNotFoundError:
            continue
        except PermissionError:
            return True
    return False


def wait_for_stop():
    # EOF (e.g. AE closed) and cancellation discard the buffer. A stalled
    # client cannot extend capture beyond the single three-minute buffer.
    event = threading.Event()
    command = []

    def read():
        try:
            command.append(os.read(0, 1))
        finally:
            event.set()

    threading.Thread(target=read, daemon=True).start()
    return not event.wait(LIMIT) or command == [b"s"]


def capture(api, output, wait, probe=False):
    if not api.waveInGetNumDevs():
        return MISSING
    fmt = Format(1, 1, RATE, RATE * 2, 2, 16, 0)
    handle = ct.c_void_p()
    code = api.waveInOpen(ct.byref(handle), -1, ct.byref(fmt), 0, 0, 0)
    if code:
        return {2: MISSING, 4: BUSY, 6: MISSING, 32: FORMAT}.get(code, UNAVAILABLE)
    try:
        if probe:
            return 0  # Only open/close, no input buffer and no waveInStart.
        samples = ct.create_string_buffer(RATE * 2 * LIMIT)
        header = Header(ct.addressof(samples), len(samples))
        args = (handle, ct.byref(header), ct.sizeof(header))
        if api.waveInPrepareHeader(*args):
            return UNAVAILABLE
        try:
            if api.waveInAddBuffer(*args) or api.waveInStart(handle):
                return UNAVAILABLE
            output.write(b"R")
            output.flush()
            send = wait()
        finally:
            reset = api.waveInReset(handle)
            api.waveInUnprepareHeader(*args)
    finally:
        api.waveInClose(handle)
    if not send:
        return 0
    if reset or header.recorded > len(samples) or header.recorded % 2:
        return UNAVAILABLE
    if header.recorded < RATE // 2:
        return TOO_SHORT
    output.write(samples[:header.recorded])
    return 0


def main(args):
    if os.name != "nt" or args not in (["--probe"], ["--dictate"]) or not sys.stdin or not sys.stdout:
        return UNAVAILABLE
    if privacy_blocked():
        return DENIED
    api = ct.WinDLL("winmm.dll", winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
    return capture(api, sys.stdout.buffer, wait_for_stop, probe=args == ["--probe"])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
