from __future__ import annotations

import json
import os
import sys
from dataclasses import dataclass
from urllib.parse import urlparse

try:
    import pwd
except ImportError:  # Windows / non-POSIX: agent is Linux-only, but keep imports testable
    pwd = None


DEFAULT_CONFIG = "/etc/cfmon-term/config.json"


def _login_shell() -> str:
    shell = ""
    if pwd is not None:
        try:
            shell = pwd.getpwuid(os.getuid()).pw_shell or ""
        except Exception:
            shell = ""
    for candidate in (shell, "/bin/bash", "/bin/sh"):
        if candidate and os.path.exists(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return "/bin/sh"


def _is_bash_like(shell: str) -> bool:
    name = os.path.basename(shell)
    return name in ("bash", "zsh", "ksh") or "bash" in name


@dataclass
class Config:
    worker_url: str
    node_id: str
    token: str
    shell: str = ""

    @property
    def base(self) -> str:
        return self.worker_url.rstrip("/")

    def ws_url(self, path: str) -> str:
        parsed = urlparse(self.base)
        scheme = "wss" if parsed.scheme == "https" else "ws"
        host = parsed.netloc
        return f"{scheme}://{host}{path}"

    @property
    def shell_argv(self) -> list[str]:
        shell = self.shell or _login_shell()
        if _is_bash_like(shell):
            return [shell, "-l"]
        return [shell]


def load_config(path: str | None = None) -> Config:
    path = path or os.environ.get("CFMON_CONFIG") or DEFAULT_CONFIG
    data: dict = {}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        data = {}
    except Exception as exc:
        raise RuntimeError(f"读取配置失败: {path}: {exc}") from exc

    worker_url = os.environ.get("CFMON_WORKER_URL") or data.get("worker_url") or ""
    node_id = os.environ.get("CFMON_NODE_ID") or data.get("node_id") or ""
    token = os.environ.get("CFMON_TOKEN") or data.get("token") or ""
    shell = os.environ.get("CFMON_SHELL") or data.get("shell") or ""

    if not worker_url or not node_id or not token:
        raise RuntimeError(f"配置缺少 worker_url/node_id/token: {path}")
    parsed = urlparse(worker_url)
    if parsed.scheme not in ("https", "http") or not parsed.netloc:
        raise RuntimeError("worker_url 必须是 http(s)://host")
    if parsed.scheme == "http" and parsed.hostname not in ("127.0.0.1", "localhost"):
        print("警告: 生产环境请使用 https:// 作为 worker_url", file=sys.stderr)

    return Config(worker_url=worker_url, node_id=node_id, token=token, shell=shell)
