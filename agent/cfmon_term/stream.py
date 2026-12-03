from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING

import websockets
from websockets.exceptions import ConnectionClosed, InvalidStatus

from .protocol import decode, encode
from .pty_session import PtySession

if TYPE_CHECKING:
    from .main import Agent

log = logging.getLogger("cfmon-term.stream")


class StreamSession:
    """One PTY + one stream WebSocket. The PTY survives short network drops."""

    def __init__(self, agent: "Agent", session_id: str, cols: int, rows: int):
        self.agent = agent
        self.session_id = session_id
        self.cols = cols
        self.rows = rows
        self.closed = False
        self.pty: PtySession | None = None

    def start_pty(self) -> None:
        """Start the PTY synchronously so failures can be reported to the server immediately."""
        pty = PtySession(
            self.session_id,
            cols=self.cols,
            rows=self.rows,
            shell_argv=self.agent.config.shell_argv,
        )
        pty.start()
        self.pty = pty

    async def run(self) -> None:
        config = self.agent.config
        pty = self.pty
        if pty is None:
            pty = PtySession(
                self.session_id,
                cols=self.cols,
                rows=self.rows,
                shell_argv=config.shell_argv,
            )
            try:
                pty.start()
            except Exception as exc:
                log.warning("session %s: pty start failed: %s", self.session_id[:8], exc)
                await self.agent.terminate_session(self.session_id, "pty_start_failed")
                return
            self.pty = pty

        backoff = 1.0
        try:
            while not self.closed and not self.agent.stopping:
                url = config.ws_url(f"/api/term/stream?session={self.session_id}")
                try:
                    async with websockets.connect(
                        url,
                        extra_headers={
                            "X-Node-Id": config.node_id,
                            "X-Node-Token": config.token,
                        },
                        ping_interval=20,
                        ping_timeout=20,
                        max_size=2 * 1024 * 1024,
                        close_timeout=5,
                    ) as ws:
                        log.info("session %s: stream connected", self.session_id[:8])
                        backoff = 1.0
                        await self._pump(ws, pty)
                except InvalidStatus as exc:
                    status = getattr(exc.response, "status_code", 0)
                    log.info("session %s: stream rejected (%s)", self.session_id[:8], status)
                    self.closed = True
                    break
                except (ConnectionClosed, OSError, asyncio.TimeoutError) as exc:
                    log.info("session %s: stream disconnected: %s", self.session_id[:8], exc)
                except Exception as exc:
                    log.warning("session %s: stream error: %s", self.session_id[:8], exc)

                if self.closed or self.agent.stopping:
                    break
                await asyncio.sleep(backoff)
                backoff = min(10.0, backoff * 1.7)
        finally:
            await asyncio.to_thread(pty.close)
            await self.agent.forget_session(self.session_id)
            log.info("session %s: closed", self.session_id[:8])

    async def _pump(self, ws, pty: PtySession) -> None:
        recv_task = asyncio.create_task(self._recv(ws, pty))
        send_task = asyncio.create_task(self._send(ws, pty))
        try:
            done, pending = await asyncio.wait(
                {recv_task, send_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in pending:
                task.cancel()
            for task in done:
                try:
                    task.result()
                except (asyncio.CancelledError, ConnectionClosed):
                    pass
                except Exception as exc:
                    log.debug("session %s: pump task ended: %s", self.session_id[:8], exc)
            if send_task in done and not send_task.cancelled() and send_task.exception() is None:
                # PTY EOF (shell exit) -> tell the server this is final.
                # A send_task exception means the WebSocket dropped; keep the PTY
                # alive so the outer loop can reconnect the same session.
                self.closed = True
                try:
                    await ws.send(encode({"type": "terminate"}))
                except Exception:
                    pass
        finally:
            for task in (recv_task, send_task):
                task.cancel()
            await asyncio.gather(recv_task, send_task, return_exceptions=True)

    async def _send(self, ws, pty: PtySession) -> None:
        await pty.pump(ws.send)

    async def _recv(self, ws, pty: PtySession) -> None:
        async for message in ws:
            if isinstance(message, str):
                data = decode(message)
                if not data:
                    continue
                kind = data.get("type")
                if kind == "resize":
                    pty.resize(int(data.get("cols") or 80), int(data.get("rows") or 24))
                elif kind == "terminate":
                    self.closed = True
                    return
                elif kind == "ping":
                    try:
                        await ws.send(encode({"type": "pong"}))
                    except Exception:
                        return
                continue
            if isinstance(message, (bytes, bytearray)):
                pty.write(bytes(message))

    def close(self) -> None:
        self.closed = True
