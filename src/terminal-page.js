function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function terminalPageHtml(config) {
  const cfg = JSON.stringify({
    nodeId: config.nodeId,
    nodeName: config.nodeName,
    adminPath: config.adminPath,
    theme: config.theme || 'theme1',
    terminalEnabled: config.terminalEnabled !== false,
    agentOs: config.agentOs || 'debian',
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<title>终端 · ${escapeHtml(config.nodeName)}</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/css/xterm.css">
<style>
  :root {
    --bg: #0b1220; --panel: #111a2b; --line: rgba(148,163,184,.22);
    --text: #e5edf9; --muted: #93a4bd; --accent: #38bdf8; --green: #34d399;
    --danger: #f87171; --warn: #fbbf24;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    background: var(--bg); color: var(--text); overflow: hidden;
    font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  #app { height: 100%; display: flex; flex-direction: column; }
  header {
    flex: 0 0 auto; display: flex; align-items: center; gap: 10px;
    padding: 10px 14px; background: var(--panel); border-bottom: 1px solid var(--line);
  }
  header .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--warn); box-shadow: 0 0 10px currentColor; }
  header .dot.online { background: var(--green); }
  header .dot.offline { background: var(--danger); }
  header .title { font-weight: 650; letter-spacing: .2px; white-space: nowrap; }
  header .meta { color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  header .spacer { flex: 1; }
  header button, .dock button, .keybar button {
    border: 1px solid var(--line); background: #172338; color: var(--text);
    border-radius: 6px; padding: 6px 10px; cursor: pointer; font-size: 12px;
  }
  header button:hover, .dock button:hover, .keybar button:hover { border-color: var(--accent); color: #fff; }
  header button.danger:hover { border-color: var(--danger); color: var(--danger); }
  main { position: relative; flex: 1 1 auto; min-height: 0; padding: 8px 10px 0; }
  #term { width: 100%; height: 100%; }
  #term .xterm-viewport { background: transparent !important; }
  #banner {
    position: absolute; left: 50%; top: 10px; transform: translateX(-50%);
    z-index: 20; display: flex; align-items: center; gap: 10px;
    background: rgba(120,53,15,.92); border: 1px solid rgba(251,191,36,.5);
    color: #fef3c7; padding: 8px 12px; border-radius: 8px; font-size: 12px;
    box-shadow: 0 8px 30px rgba(0,0,0,.35);
  }
  #banner.hidden { display: none; }
  #banner button { border-color: rgba(251,191,36,.6); background: transparent; color: #fef3c7; }
  .dock {
    flex: 0 0 auto; border-top: 1px solid var(--line); background: var(--panel);
    padding: 8px 10px 7px;
  }
  .dock-row { display: flex; gap: 8px; align-items: flex-end; }
  .dock textarea {
    flex: 1; resize: none; min-height: 38px; max-height: 150px; padding: 9px 10px;
    color: var(--text); background: #0d1626; border: 1px solid var(--line);
    border-radius: 8px; outline: none; font: 13px/1.4 "JetBrains Mono", Consolas, monospace;
  }
  .dock textarea:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(56,189,248,.12); }
  .dock .send { background: #0e7490; border-color: #0e7490; font-weight: 650; padding: 9px 16px; }
  .hint { color: var(--muted); font-size: 11px; margin-top: 5px; display: flex; gap: 14px; flex-wrap: wrap; }
  .keybar {
    flex: 0 0 auto; display: none; gap: 6px; padding: 7px 10px;
    background: #0d1626; border-top: 1px solid var(--line); overflow-x: auto;
  }
  .keybar button { min-width: 42px; padding: 7px 8px; }
  .keybar button.sticky { border-color: var(--accent); color: var(--accent); }
  .pop {
    position: fixed; left: 50%; bottom: 92px; transform: translateX(-50%);
    width: min(680px, 92vw); max-height: 46vh; overflow: auto; z-index: 30;
    background: #111a2b; border: 1px solid var(--line); border-radius: 10px;
    box-shadow: 0 20px 60px rgba(0,0,0,.5); padding: 8px;
  }
  .pop.hidden { display: none; }
  .pop .item { padding: 8px 10px; border-radius: 6px; cursor: pointer; font-family: "JetBrains Mono", Consolas, monospace; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
  .pop .item:hover, .pop .item.active { background: #1b2a44; }
  .pop .empty { color: var(--muted); padding: 10px; text-align: center; }
  .pop .head { display: flex; gap: 8px; align-items: center; padding: 4px 6px 8px; color: var(--muted); font-size: 12px; }
  .pop input { flex: 1; background: #0d1626; color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: 7px 9px; outline: none; }
  .modal { position: fixed; inset: 0; z-index: 40; background: rgba(2,6,23,.72); display: flex; align-items: center; justify-content: center; padding: 16px; }
  .modal.hidden { display: none; }
  .modal .box { width: min(520px, 96vw); background: #111a2b; border: 1px solid var(--line); border-radius: 12px; padding: 18px; box-shadow: 0 30px 80px rgba(0,0,0,.55); }
  .modal h3 { margin: 0 0 8px; font-size: 15px; color: var(--warn); }
  .modal p { margin: 0 0 10px; color: var(--muted); font-size: 12px; }
  .modal code { display: block; white-space: pre-wrap; word-break: break-all; background: #0d1626; border: 1px solid var(--line); border-radius: 8px; padding: 10px; color: #fecaca; font: 12px/1.5 "JetBrains Mono", Consolas, monospace; max-height: 160px; overflow: auto; }
  .modal .actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 14px; }
  .modal .actions button { border: 1px solid var(--line); background: #172338; color: var(--text); border-radius: 6px; padding: 8px 14px; cursor: pointer; }
  .modal .actions .confirm { background: #b91c1c; border-color: #b91c1c; }
  .toast { position: fixed; right: 14px; bottom: 14px; z-index: 50; background: #0f172a; border: 1px solid var(--line); color: var(--text); padding: 8px 12px; border-radius: 8px; font-size: 12px; opacity: 0; transition: opacity .18s; pointer-events: none; }
  .toast.show { opacity: 1; }
  .hidden { display: none !important; }
  @media (max-width: 760px) {
    header .meta { display: none; }
    header { padding: 8px 10px; gap: 8px; }
    header button { padding: 6px 8px; }
    main { padding: 4px 4px 0; }
    .keybar { display: flex; }
    .dock { padding: 6px 6px 4px; }
    .dock .hint { display: none; }
    .dock textarea { font-size: 16px; }
  }
</style>
</head>
<body>
<div id="app">
  <header>
    <span id="dot" class="dot"></span>
    <span class="title">${escapeHtml(config.nodeName)}</span>
    <span class="meta" id="meta">连接中…</span>
    <span class="spacer"></span>
    <button id="btn-reconnect" type="button">重连</button>
    <button id="btn-clear" type="button">清屏</button>
    <button id="btn-search" type="button">搜索</button>
    <button id="btn-font-dec" type="button">A−</button>
    <button id="btn-font-inc" type="button">A+</button>
    <button id="btn-close" class="danger" type="button">关闭</button>
  </header>
  <main>
    <div id="term"></div>
    <div id="banner" class="hidden">
      <span id="banner-text">连接中断</span>
      <button id="btn-banner-retry" type="button">立即重连</button>
    </div>
  </main>
  <section class="dock">
    <div class="dock-row">
      <button id="btn-history" type="button" title="Alt+↑">历史</button>
      <button id="btn-snippets" type="button">快捷命令</button>
      <textarea id="cmd" rows="1" spellcheck="false" placeholder="输入命令，Enter 发送；Shift+Enter 换行；Ctrl 连按两次切到终端"></textarea>
      <button id="btn-send" class="send" type="button">发送</button>
    </div>
    <div class="hint">
      <span>Alt+↑ 历史</span><span>Tab 补全</span><span>Ctrl+Enter 多行</span>
      <span>Ctrl×2 终端</span><span>↑/↓ 历史</span>
    </div>
  </section>
  <div class="keybar" id="keybar">
    <button type="button" data-key="ctrl-c">^C</button>
    <button type="button" data-key="ctrl-d">^D</button>
    <button type="button" data-key="ctrl-l">^L</button>
    <button type="button" data-key="esc">Esc</button>
    <button type="button" data-key="tab">Tab</button>
    <button type="button" data-key="up">↑</button>
    <button type="button" data-key="down">↓</button>
    <button type="button" data-key="left">←</button>
    <button type="button" data-key="right">→</button>
    <button type="button" data-key="home">Home</button>
    <button type="button" data-key="end">End</button>
    <button type="button" data-key="pgup">PgUp</button>
    <button type="button" data-key="pgdn">PgDn</button>
  </div>
</div>

<div id="history-pop" class="pop hidden">
  <div class="head"><input id="history-search" placeholder="搜索历史命令"><button id="btn-history-clear" type="button">清空</button></div>
  <div id="history-list"></div>
</div>

<div id="snippets-pop" class="pop hidden">
  <div class="head"><span style="flex:1">快捷命令</span><button id="btn-snippet-add" type="button">新增</button></div>
  <div id="snippet-list"></div>
</div>

<div id="modal" class="modal hidden">
  <div class="box">
    <h3 id="modal-title">确认执行</h3>
    <p id="modal-desc"></p>
    <code id="modal-cmd"></code>
    <div class="actions">
      <button id="modal-cancel" type="button">取消</button>
      <button id="modal-ok" class="confirm" type="button">确认执行</button>
    </div>
  </div>
</div>

<div id="toast" class="toast"></div>

<script>window.__TERM_CONFIG__ = ${cfg};</script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/lib/xterm.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.11.0/lib/addon-fit.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-web-links@0.12.0/lib/addon-web-links.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-search@0.16.0/lib/addon-search.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-unicode11@0.9.0/lib/addon-unicode11.js"></script>
<script src="${escapeHtml(config.adminPath)}/terminal.js"></script>
</body>
</html>`;
}
