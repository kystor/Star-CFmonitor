# cfmon-term (Linux terminal agent)

在 **Linux / Alpine** 节点上为 CF-Server-Monitor-Pro 提供真实 PTY 终端。

## 依赖

- Python 3.9+
- `websockets==12.0`（仓库 `packaging/wheels/` 已带离线 wheel）

## 手动安装

```bash
install -d -m 700 /opt/cfmon-term /etc/cfmon-term
tar -xzf cfmon-term.tar.gz -C /opt/cfmon-term
python3 -m venv /opt/cfmon-term/venv
/opt/cfmon-term/venv/bin/pip install --no-index \
  --find-links /opt/cfmon-term/packaging/wheels websockets==12.0

cat > /etc/cfmon-term/config.json <<'EOF'
{"worker_url":"https://your-worker.example.com","node_id":"<node-uuid>","token":"<term-token>"}
EOF
chmod 600 /etc/cfmon-term/config.json

install -m 644 /opt/cfmon-term/packaging/cfmon-term.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now cfmon-term
```

OpenRC（Alpine）用 `packaging/cfmon-term.openrc` 安装到 `/etc/init.d/cfmon-term`，再 `rc-update add cfmon-term default && rc-service cfmon-term restart`。

## 配置

`/etc/cfmon-term/config.json`：

| 字段 | 说明 |
|---|---|
| `worker_url` | Worker 根地址，例如 `https://monitor.example.com` |
| `node_id` | 面板节点的 UUID |
| `token` | 安装命令里 `$3` 的终端 token（由 `API_SECRET` 派生） |
| `shell` | 可选，默认取登录 shell / bash / sh |

也可用环境变量 `CFMON_WORKER_URL`、`CFMON_NODE_ID`、`CFMON_TOKEN` 覆盖。

## 运行

```bash
/opt/cfmon-term/venv/bin/python -m cfmon_term.main --config /etc/cfmon-term/config.json --debug
```

Agent 会：

- 维持一条 `wss://.../api/term/agent` 控制连接，接收 `term.open`；
- 为每个会话打开 `wss://.../api/term/stream?session=...`，用 `pty.fork()` 启动登录 shell；
- 支持窗口 resize、PTY 输出 64KB 分块、断线重连（同一 session 保留 5 分钟）；
- 不记录终端内容到日志。

> Windows 不支持本 Agent；Windows 节点只保留指标探针。
