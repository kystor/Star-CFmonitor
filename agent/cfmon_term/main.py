from __future__ import annotations

import argparse
import asyncio
import logging
import signal
import sys

from . import __version__
from .config import load_config
from .control import ControlConnection
from .stream import StreamSession

log = logging.getLogger("cfmon-term")

# 服务端（Worker）按后台配置执行真正的会话上限（默认 5）；
# 这里只留一个很高的硬保护，避免异常情况下无限制 fork。
HARD_MAX_SESSIONS = 10


class Agent:
    def __init__(self, config):
        self.config = config
        self.sessions: dict[str, StreamSession] = {}
        self.tasks: dict[str, asyncio.Task] = {}
        self.stopping = False
        self._stop_event = asyncio.Event()

    def open_session(self, session_id: str, cols: int, rows: int) -> tuple[bool, str]:
        """Open one PTY session. Returns (ok, reason) so the server can tell the user why it failed."""
        if self.stopping:
            return False, "agent_stopping"
        if session_id in self.sessions:
            return True, ""
        if len(self.sessions) >= HARD_MAX_SESSIONS:
            log.warning("too many sessions (%d), rejecting %s", len(self.sessions), session_id[:8])
            return False, "agent_limit"
        session = StreamSession(self, session_id, cols, rows)
        # 先把 PTY 真正启动起来，失败能立刻回执给服务端，而不是让浏览器一直等输出。
        try:
            session.start_pty()
        except Exception as exc:
            log.warning("session %s: pty start failed: %s", session_id[:8], exc)
            return False, "pty_start_failed"
        self.sessions[session_id] = session
        self.tasks[session_id] = asyncio.create_task(session.run(), name=f"term-{session_id[:8]}")
        log.info("session %s: opening %sx%s", session_id[:8], cols, rows)
        return True, ""

    def close_session(self, session_id: str) -> None:
        session = self.sessions.get(session_id)
        if session:
            session.close()
        task = self.tasks.get(session_id)
        if task and task is not asyncio.current_task():
            task.cancel()

    async def terminate_session(self, session_id: str, reason: str) -> None:
        log.info("session %s: terminate (%s)", session_id[:8], reason)
        self.close_session(session_id)

    async def forget_session(self, session_id: str) -> None:
        current = self.sessions.get(session_id)
        if current is not None:
            self.sessions.pop(session_id, None)
        task = self.tasks.pop(session_id, None)
        if task and task is not asyncio.current_task():
            task.cancel()

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig, self._stop_event.set)
            except (NotImplementedError, RuntimeError):
                pass

        control = ControlConnection(self)
        control_task = asyncio.create_task(control.run(), name="control")
        await self._stop_event.wait()
        self.stopping = True
        log.info("stopping, closing %d session(s)", len(self.sessions))
        for session in list(self.sessions.values()):
            session.close()
        for task in list(self.tasks.values()):
            task.cancel()
        control_task.cancel()
        await asyncio.gather(control_task, return_exceptions=True)
        tasks = list(self.tasks.values())
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="CF Server Monitor terminal agent (Linux)")
    parser.add_argument("--config", default=None, help="config.json path")
    parser.add_argument("--version", action="version", version=__version__)
    parser.add_argument("--debug", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.debug else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stderr,
    )
    try:
        config = load_config(args.config)
    except Exception as exc:
        log.error("%s", exc)
        return 1

    agent = Agent(config)
    try:
        asyncio.run(agent.run())
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
