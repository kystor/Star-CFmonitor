from __future__ import annotations

import asyncio
import errno
import fcntl
import os
import pty
import signal
import struct
import termios
import time
from threading import Event
from typing import Awaitable, Callable, Optional


class PtySession:
    """One Linux PTY. Uses pty.fork() so the shell owns a controlling terminal."""

    def __init__(self, session_id: str, cols: int = 80, rows: int = 24, shell_argv: Optional[list[str]] = None):
        self.session_id = session_id
        self.cols = max(2, min(500, int(cols or 80)))
        self.rows = max(2, min(300, int(rows or 24)))
        self.shell_argv = shell_argv or ["/bin/sh"]
        self.pid: int = 0
        self.fd: int = -1
        self.closed = False
        self.created_at = time.time()
        self._stop = Event()
        self._reader_added = False

    @property
    def alive(self) -> bool:
        return not self.closed and self.pid > 0

    def start(self) -> None:
        env = os.environ.copy()
        env.update({
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
        })
        pid, fd = pty.fork()
        if pid == 0:  # child
            try:
                os.execvpe(self.shell_argv[0], self.shell_argv, env)
            except Exception:
                os._exit(127)
        self.pid = pid
        self.fd = fd
        os.set_blocking(fd, False)
        self.resize(self.cols, self.rows)

    def resize(self, cols: int, rows: int) -> None:
        self.cols = max(2, min(500, int(cols or self.cols)))
        self.rows = max(2, min(300, int(rows or self.rows)))
        if self.fd < 0:
            return
        try:
            fcntl.ioctl(
                self.fd,
                termios.TIOCSWINSZ,
                struct.pack("HHHH", self.rows, self.cols, 0, 0),
            )
        except OSError:
            pass

    def write(self, data: bytes) -> None:
        if self.closed or self.fd < 0 or not data:
            return
        try:
            os.write(self.fd, data)
        except OSError:
            self.close()

    async def pump(self, send: Callable[[bytes], Awaitable[None]]) -> None:
        """Read PTY in 64KB chunks and await send for natural backpressure."""
        loop = asyncio.get_running_loop()
        ready = asyncio.Event()

        def on_readable() -> None:
            ready.set()

        if self.fd < 0:
            return
        loop.add_reader(self.fd, on_readable)
        self._reader_added = True
        try:
            while not self._stop.is_set():
                await ready.wait()
                ready.clear()
                loop.remove_reader(self.fd)
                self._reader_added = False
                try:
                    data = os.read(self.fd, 65536)
                except BlockingIOError:
                    loop.add_reader(self.fd, on_readable)
                    self._reader_added = True
                    continue
                except OSError as exc:
                    if exc.errno == errno.EIO:
                        break
                    break
                if not data:
                    break
                await send(data)
                if self._stop.is_set():
                    break
                loop.add_reader(self.fd, on_readable)
                self._reader_added = True
        finally:
            if self._reader_added:
                try:
                    loop.remove_reader(self.fd)
                except Exception:
                    pass
                self._reader_added = False

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        self._stop.set()
        if self.fd >= 0:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = -1
        if self.pid > 0:
            try:
                os.killpg(self.pid, signal.SIGTERM)
            except OSError:
                pass
            deadline = time.time() + 5
            while time.time() < deadline:
                try:
                    done, _ = os.waitpid(self.pid, os.WNOHANG)
                    if done:
                        self.pid = 0
                        break
                except ChildProcessError:
                    self.pid = 0
                    break
                time.sleep(0.05)
            if self.pid > 0:
                try:
                    os.killpg(self.pid, signal.SIGKILL)
                except OSError:
                    pass
                try:
                    os.waitpid(self.pid, 0)
                except ChildProcessError:
                    pass
                self.pid = 0
