#!/usr/bin/env python3
"""Real pseudo-terminal driver for installed-Babel terminal qualification.

Spawns a command on an actual PTY, applies window sizes with TIOCSWINSZ, feeds
scripted input, and reports timestamped ANSI-stripped output plus timings.
"""
import argparse
import errno
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

ANSI = re.compile(rb"\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[@-Z\\-_]")
SGR = re.compile(rb"\x1b\[([0-9;:]*)m")

# Attribute groups with selective resets. Unknown attributes require SGR 0.
STYLE_GROUPS = {
    1: 22, 2: 22, 3: 23, 20: 23, 4: 24, 21: 24, 5: 25, 6: 25,
    7: 27, 8: 28, 9: 29, 26: 50, 51: 54, 52: 54, 53: 55,
    60: 65, 61: 65, 62: 65, 63: 65, 64: 65, 73: 75, 74: 75,
}
COLOR_GROUPS = {38: 39, 48: 49, 58: 59}
SGR_RESETS = set(STYLE_GROUPS.values()) | set(COLOR_GROUPS.values()) | {10}


def set_size(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def strip(data):
    return ANSI.sub(b"", data).decode("utf-8", "replace")


def sgr_reset_at_exit(data):
    """Track terminal styles through the final byte, including selective resets."""
    active = set()
    for match in SGR.finditer(data):
        parameters = iter(match.group(1).split(b";"))
        for parameter in parameters:
            code = int(parameter.split(b":", 1)[0] or b"0")
            if code == 0:
                active.clear()
            elif code in SGR_RESETS:
                active.discard(code)
            elif code in COLOR_GROUPS:
                active.add(COLOR_GROUPS[code])
                # Semicolon color operands can contain zero; they are values,
                # not resets. Colon operands are already in one parameter.
                if b":" not in parameter:
                    mode = next(parameters, b"")
                    for _ in range({b"5": 1, b"2": 3}.get(mode, 0)):
                        next(parameters, None)
            elif 30 <= code <= 37 or 90 <= code <= 97:
                active.add(39)
            elif 40 <= code <= 47 or 100 <= code <= 107:
                active.add(49)
            elif 11 <= code <= 19:
                active.add(10)
            elif parameter == b"4:0":
                active.discard(24)
            else:
                active.add(STYLE_GROUPS.get(code, code))
    return not active


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--script", required=True)
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--rows", type=int, default=24)
    parser.add_argument("--cols", type=int, default=80)
    parser.add_argument("--timeout-ms", type=int, default=120000)
    parser.add_argument("--transcript")
    parser.add_argument("--raw-transcript", help="Write undecoded terminal bytes for screen replay")
    parser.add_argument("--ordered", action="store_true", help="Each wait must match new output")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command and args.command[0] == "--" else args.command
    if not command:
        raise SystemExit("command required after --")
    steps = json.load(open(args.script))

    started = time.monotonic()
    pid, master = pty.fork()
    if pid == 0:
        os.chdir(args.cwd)
        os.execvpe(command[0], command, os.environ)
    set_size(master, args.rows, args.cols)
    os.set_blocking(master, False)
    initial_lflags = termios.tcgetattr(master)[3]

    raw = bytearray()
    events = []
    first_byte_ms = None
    answer_ms = None
    search_from = 0
    status = None

    def drain(wait_ms):
        nonlocal first_byte_ms
        deadline = time.monotonic() + wait_ms / 1000.0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            ready, _, _ = select.select([master], [], [], min(remaining, 0.05))
            if not ready:
                continue
            try:
                chunk = os.read(master, 65536)
            except OSError as exc:
                if exc.errno in (errno.EAGAIN, errno.EIO):
                    return
                raise
            if not chunk:
                return
            raw.extend(chunk)
            at_ms = int((time.monotonic() - started) * 1000)
            if first_byte_ms is None:
                first_byte_ms = at_ms
            events.append({"at_ms": at_ms, "bytes": len(chunk)})

    try:
        for step in steps:
            if "wait_for" in step:
                needle = step["wait_for"]
                deadline = time.monotonic() + step.get("timeout_ms", 20000) / 1000.0
                found = None
                while time.monotonic() < deadline:
                    drain(50)
                    text = strip(bytes(raw))
                    idx = text.find(needle, search_from)
                    if idx >= 0:
                        if args.ordered:
                            search_from = idx + len(needle)
                        found = int((time.monotonic() - started) * 1000)
                        break
                if found is None:
                    events.append({"error": f"wait_for timeout: {needle}"})
                    if args.raw_transcript:
                        open(args.raw_transcript, "wb").write(bytes(raw))
                    if args.transcript:
                        open(args.transcript, "w", encoding="utf-8").write(strip(bytes(raw)))
                    print(json.dumps({"ok": False, "error": f"wait_for timeout: {needle}",
                                      "last_output": strip(bytes(raw))[-2000:]}, ensure_ascii=False))
                    return 2
                # This is when the scripted answer arrived, not the first
                # rendered byte. Keep the two metrics distinct.
                if answer_ms is None:
                    answer_ms = found
                events.append({"wait_for": needle, "at_ms": found})
            elif "send" in step:
                sent_at = time.monotonic()
                os.write(master, step["send"].encode())
                events.append({"send": step["send"], "at_ms": int((sent_at - started) * 1000)})
            elif "key" in step:
                key = step["key"]
                data = {"enter": b"\r", "ctrl-c": b"\x03", "esc": b"\x1b",
                        "tab": b"\t", "up": b"\x1b[A", "down": b"\x1b[B",
                        "pgup": b"\x1b[5~", "pgdn": b"\x1b[6~"}.get(key)
                if data is None:
                    data = key.encode()
                os.write(master, data)
                events.append({"key": key, "at_ms": int((time.monotonic() - started) * 1000)})
            elif "resize" in step:
                rows, cols = step["resize"]
                set_size(master, rows, cols)
                os.kill(pid, signal.SIGWINCH)
                events.append({"resize": [rows, cols], "at_ms": int((time.monotonic() - started) * 1000)})
            elif "sleep_ms" in step:
                drain(step["sleep_ms"])
            else:
                raise SystemExit(f"unknown step: {step}")

        # Give the process a moment to exit after its scripted input.
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            drain(50)
            done, st = os.waitpid(pid, os.WNOHANG)
            if done == pid:
                status = st
                break
        if status is None:
            os.killpg(pid, signal.SIGKILL)
            _, status = os.waitpid(pid, 0)
        exit_code = os.waitstatus_to_exitcode(status)
        tty_mode_mask = termios.ECHO | termios.ICANON | termios.ISIG
        tty_mode_restored = (termios.tcgetattr(master)[3] & tty_mode_mask) == (initial_lflags & tty_mode_mask)
        text = strip(bytes(raw))
        # Terminal restoration: the renderer hides the cursor while painting;
        # a clean exit must leave it visible again. Report the raw evidence.
        last_hide = raw.rfind(b"\x1b[?25l")
        last_show = raw.rfind(b"\x1b[?25h")
        if args.transcript:
            open(args.transcript, "w", encoding="utf-8").write(text)
        if args.raw_transcript:
            open(args.raw_transcript, "wb").write(bytes(raw))
        print(json.dumps({
            "ok": True,
            "exit_code": exit_code,
            "first_output_ms": first_byte_ms,
            "first_byte_ms": first_byte_ms,
            "answer_ms": answer_ms,
            "duration_ms": int((time.monotonic() - started) * 1000),
            "events": events,
            "bytes": len(raw),
            "cursor_restored": last_hide < 0 or last_show > last_hide,
            "tty_mode_restored": tty_mode_restored,
            "sgr_reset_at_exit": sgr_reset_at_exit(raw),
            "transcript_tail": text[-4000:],
        }, ensure_ascii=False))
        return 0 if exit_code == 0 else 1
    finally:
        if status is None:
            try:
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)
        try:
            os.close(master)
        except OSError:
            pass


if __name__ == "__main__":
    sys.exit(main())
