from __future__ import annotations

import asyncio
import logging
import os
import platform
import socket
from typing import TYPE_CHECKING

import websockets
from websockets.exceptions import ConnectionClosed, InvalidStatus

from . import __version__
from .protocol import decode, encode

if TYPE_CHECKING:
    from .main import Agent

log = logging.getLogger("cfmon-term.control")


class ControlConnection:
    """Persistent control channel: term.open / term.kill / heartbeat."""

    def __init__(self, agent: "Agent"):
        self.agent = agent
        self.ws = None

    async def run(self) -> None:
        config = self.agent.config
        backoff = 1.0
        while not self.agent.stopping:
            try:
                url = config.ws_url("/api/term/agent")
                async with websockets.connect(
                    url,
                    extra_headers={
                        "X-Node-Id": config.node_id,
                        "X-Node-Token": config.token,
                    },
                    ping_interval=20,
                    ping_timeout=20,
                    max_size=1024 * 1024,
                    close_timeout=5,
                ) as ws:
                    self.ws = ws
                    backoff = 1.0
                    await ws.send(encode({
                        "type": "ready",
                        "node_id": config.node_id,
                        "version": __version__,
                        "os": platform.system().lower(),
                        "arch": platform.machine(),
                        "host": socket.gethostname(),
                        "pid": os.getpid(),
                    }))
                    log.info("control connected: %s", config.node_id[:8])
                    hb = asyncio.create_task(self._heartbeat(ws))
                    try:
                        async for message in ws:
                            if isinstance(message, str):
                                await self._handle(ws, message)
                    finally:
                        hb.cancel()
                        await asyncio.gather(hb, return_exceptions=True)
            except InvalidStatus as exc:
                status = getattr(exc.response, "status_code", 0)
                log.warning("control rejected (%s), check node token", status)
                await asyncio.sleep(min(30.0, backoff))
            except (ConnectionClosed, OSError, asyncio.TimeoutError) as exc:
                log.info("control disconnected: %s", exc)
            except Exception as exc:
                log.warning("control error: %s", exc)
            finally:
                self.ws = None

            if self.agent.stopping:
                break
            await asyncio.sleep(backoff)
            backoff = min(30.0, backoff * 1.8)

    async def _heartbeat(self, ws) -> None:
        try:
            while True:
                await asyncio.sleep(25)
                await ws.send(encode({"type": "ping"}))
        except Exception:
            return

    async def _handle(self, ws, message: str) -> None:
        data = decode(message)
        if not data:
            return
        kind = data.get("type")
        if kind == "term.open":
            session_id = str(data.get("session_id") or "")
            if session_id:
                ok, reason = self.agent.open_session(
                    session_id,
                    int(data.get("cols") or 80),
                    int(data.get("rows") or 24),
                )
                try:
                    await ws.send(encode({
                        "type": "term.opened",
                        "session_id": session_id,
                        "ok": ok,
                        "reason": reason,
                    }))
                except Exception:
                    pass
        elif kind == "term.kill":
            session_id = str(data.get("session_id") or "")
            if session_id:
                self.agent.close_session(session_id)
        elif kind == "ping":
            try:
                await ws.send(encode({"type": "pong"}))
            except Exception:
                pass
