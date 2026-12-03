export const TERMINAL_CLIENT_JS = String.raw`
(function () {
  'use strict';

  var cfg = window.__TERM_CONFIG__ || {};
  var NODE_ID = cfg.nodeId || '';
  var ADMIN_PATH = cfg.adminPath || '/admin';
  var $ = function (id) { return document.getElementById(id); };

  var term = null;
  var fit = null;
  var searchAddon = null;
  var socket = null;
  var sessionId = '';
  var lastAck = 0;
  var lastAckSent = 0;
  var ackBytes = 0;
  var intentionalClose = false;
  var reconnectTimer = null;
  var reconnectAttempts = 0;
  var pingTimer = null;
  var pingSentAt = 0;
  var latency = 0;
  var pendingInput = [];
  var flushTimer = null;
  var ctrlArmed = false;
  var ctrlTimer = null;
  var modalOk = null;
  var historyIndex = -1;
  var historyDraft = '';
  var renderTimer = null;
  var readyTimer = null;

  var HIST_KEY = 'cfmon.term.hist.' + NODE_ID;
  var SNIP_KEY = 'cfmon.term.snippets';

  var DANGEROUS = [
    /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+\/(\s|$)/i,
    /\bmkfs(\.\w+)?\b/i,
    /\bdd\b[^\n]*\bof=\/dev\//i,
    /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    /\b(shutdown|reboot|halt|poweroff)\b/i,
    />\s*\/dev\/sd[a-z]/i,
    /\bchmod\s+-R\s+777\s+\//i,
    /\b(curl|wget)\b[^\n]*\|\s*(ba)?sh\b/i
  ];

  function toast(text) {
    var el = $('toast');
    if (!el) return;
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  function setStatus(kind, text) {
    var dot = $('dot');
    if (dot) dot.className = 'dot ' + (kind || '');
    var meta = $('meta');
    if (meta) meta.textContent = text || '';
  }

  function setBanner(show, text) {
    var b = $('banner');
    if (!b) return;
    if (text) $('banner-text').textContent = text;
    b.classList.toggle('hidden', !show);
  }

  function wsURL(raw) {
    try { return new URL(raw, location.href).toString(); }
    catch (e) { return raw; }
  }

  function sendControl(obj) {
    if (!socket || socket.readyState !== 1) return false;
    try { socket.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  function sendBinary(bytes) {
    if (!socket || socket.readyState !== 1) return false;
    try { socket.send(bytes); return true; } catch (e) { return false; }
  }

  function flushInput() {
    flushTimer = null;
    if (!pendingInput.length) return;
    var text = pendingInput.join('');
    pendingInput = [];
    if (!text) return;
    sendBinary(new TextEncoder().encode(text));
  }

  function queueInput(text) {
    if (!text) return;
    pendingInput.push(text);
    if (/[\r\n\x03\x04\x0c\t]/.test(text)) {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      flushInput();
      return;
    }
    if (!flushTimer) flushTimer = setTimeout(flushInput, 16);
  }

  function scheduleAck(len) {
    ackBytes += len || 0;
    var now = Date.now();
    if (now - lastAckSent > 900 || ackBytes > 65536) {
      lastAckSent = now;
      ackBytes = 0;
      sendControl({ type: 'ack', seq: lastAck });
    }
  }

  function handleControl(msg) {
    if (!msg || !msg.type) return;
    if (msg.type === 'assigned' && msg.session_id) {
      sessionId = msg.session_id;
      return;
    }
    if (msg.type === 'ready') {
      clearTimeout(readyTimer);
      setBanner(false);
      setStatus('online', '已连接 · ' + NODE_ID + (latency ? ' · ' + latency + 'ms' : ''));
      reconnectAttempts = 0;
      if (term) sendControl({ type: 'resize', cols: term.cols, rows: term.rows });
      return;
    }
    if (msg.type === 'pong') {
      if (pingSentAt) latency = Math.max(0, Date.now() - pingSentAt);
      setStatus('online', '已连接 · ' + NODE_ID + (latency ? ' · ' + latency + 'ms' : ''));
      return;
    }
    if (msg.type === 'reset') {
      try { term.reset(); } catch (e) {}
      lastAck = 0;
      return;
    }
    if (msg.type === 'abort') {
      setBanner(true, '连接中断，正在尝试恢复…');
      setStatus('', '已中断');
      return;
    }
    if (msg.type === 'error') {
      toast(msg.message || '终端错误');
      return;
    }
    if (msg.type === 'exit') {
      intentionalClose = true;
      clearTimeout(readyTimer);
      setStatus('offline', '会话已结束');
      setBanner(false);
      return;
    }
    if (msg.type === 'terminate') {
      intentionalClose = true;
      clearTimeout(readyTimer);
      setStatus('offline', '会话已结束');
      setBanner(false);
      toast('终端会话已结束');
    }
  }

  function handleFrame(buffer) {
    if (!buffer || buffer.byteLength < 4) return;
    var view = new DataView(buffer);
    var seq = view.getUint32(0);
    if (seq <= lastAck) return;
    var data = new Uint8Array(buffer, 4);
    lastAck = seq;
    try { term.write(data); } catch (e) {}
    scheduleAck(data.byteLength);
  }

  function attachSocket(url) {
    if (socket) {
      try { socket.onclose = null; socket.close(); } catch (e) {}
    }
    socket = new WebSocket(wsURL(url));
    socket.binaryType = 'arraybuffer';

    socket.onopen = function () {
      setBanner(false);
      setStatus('', '终端启动中…');
      doFit();
      // Always resume, including ack=0: a new/reloaded browser may attach after
      // the agent has already produced output; the DO replays its ring buffer.
      sendControl({ type: 'resume', ack: lastAck });
      sendControl({ type: 'resize', cols: term.cols, rows: term.rows });
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(function () {
        if (!socket || socket.readyState !== 1) return;
        pingSentAt = Date.now();
        sendControl({ type: 'ping' });
      }, 15000);
      armReadyWatchdog();
    };

    socket.onmessage = function (ev) {
      if (typeof ev.data === 'string') {
        try { handleControl(JSON.parse(ev.data)); } catch (e) {}
        return;
      }
      handleFrame(ev.data);
    };

    socket.onclose = function () {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (intentionalClose) return;
      setBanner(true, '连接中断，5 分钟内可恢复…');
      setStatus('', '已断开');
      scheduleReconnect();
    };

    socket.onerror = function () {
      try { socket.close(); } catch (e) {}
    };
  }

  function scheduleReconnect() {
    if (reconnectTimer || intentionalClose) return;
    reconnectAttempts += 1;
    var delay = Math.min(15000, 700 * Math.pow(1.7, Math.min(6, reconnectAttempts)));
    $('banner-text').textContent = '连接中断，' + Math.ceil(delay / 1000) + 's 后重试…';
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      reattach();
    }, delay);
  }

  function shortUA(ua) {
    var s = String(ua || '');
    if (/iphone|ipad|ios/i.test(s)) return 'iPhone/iPad';
    if (/android/i.test(s)) return 'Android';
    if (/windows/i.test(s)) return 'Windows';
    if (/mac os|macintosh/i.test(s)) return 'macOS';
    if (/linux/i.test(s)) return 'Linux';
    return s ? s.slice(0, 24) : '未知设备';
  }

  function timeText(ts) {
    var n = Number(ts) || 0;
    if (!n) return '未知时间';
    try { return new Date(n).toLocaleString(); } catch (e) { return '未知时间'; }
  }

  function failStart(message) {
    setStatus('offline', '会话创建失败');
    toast(message);
    setBanner(true, message);
  }

  function closeSession(id) {
    return fetch('/api/term/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ session: id })
    }).catch(function () {});
  }

  function releaseSession() {
    if (!sessionId) return;
    try {
      fetch('/api/term/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ session: sessionId }),
        keepalive: true
      }).catch(function () {});
    } catch (e) {}
  }

  function armReadyWatchdog() {
    clearTimeout(readyTimer);
    readyTimer = setTimeout(function () {
      if (!sessionId) return;
      if (socket && socket.readyState === 1) {
        setStatus('', '等待终端响应…');
        setBanner(true, '终端组件未响应，请点击“立即重连”');
      }
    }, 10000);
  }

  function startSession(retried) {
    setStatus('', '正在建立会话…');
    fetch('/api/term/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ node: NODE_ID, cols: term.cols, rows: term.rows })
    }).then(function (res) {
      return res.json().then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
    }).then(function (r) {
      if (r.ok) {
        sessionId = r.data.session_id;
        setBanner(false);
        attachSocket(r.data.ws_url);
        return;
      }
      var data = r.data || {};
      if (data.error === 'session_limit' && !retried && data.sessions && data.sessions.length) {
        var lines = data.sessions.slice(0, 5).map(function (s, i) {
          return (i + 1) + '. ' + (s.ip || '未知 IP') + ' · ' + shortUA(s.ua) + ' · ' + timeText(s.started_at);
        }).join('\n');
        var ask = '该节点终端会话已达上限（' + (data.limit || 5) + ' 个）：\n' + lines
          + '\n\n是否结束最早的一个会话并继续？';
        if (window.confirm(ask)) {
          closeSession(data.sessions[0].id).then(function () { startSession(true); });
        } else {
          failStart('已取消：请先关闭一个旧终端会话');
        }
        return;
      }
      failStart(data.message || '创建会话失败');
    }).catch(function () {
      failStart('无法连接服务器，请检查网络');
    });
  }

  function reattach() {
    if (!sessionId) { startSession(); return; }
    fetch('/api/term/reattach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ session: sessionId })
    }).then(function (res) {
      return res.json().then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
    }).then(function (r) {
      if (!r.ok) {
        if (r.status === 404 || r.status === 410) {
          sessionId = '';
          setStatus('', '会话已结束，正在新建…');
          startSession();
          return;
        }
        throw new Error(r.data && r.data.error ? r.data.error : '恢复失败');
      }
      attachSocket(r.data.ws_url);
    }).catch(function (e) {
      setBanner(true, e.message || '恢复失败');
      scheduleReconnect();
    });
  }

  function doFit() {
    if (!fit) return;
    try { fit.fit(); } catch (e) {}
    if (socket && socket.readyState === 1) {
      sendControl({ type: 'resize', cols: term.cols, rows: term.rows });
    }
  }

  function debounceFit() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(doFit, 140);
  }

  function historyLoad() {
    try {
      var raw = JSON.parse(localStorage.getItem(HIST_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter(function (x) { return typeof x === 'string' && x; }) : [];
    } catch (e) { return []; }
  }
  function historySave(items) {
    try { localStorage.setItem(HIST_KEY, JSON.stringify(items.slice(0, 500))); } catch (e) {}
  }
  function remember(cmd) {
    if (!cmd) return;
    var items = historyLoad().filter(function (x) { return x !== cmd; });
    items.unshift(cmd);
    historySave(items);
  }
  function historyPrev() {
    var items = historyLoad();
    if (!items.length) return;
    if (historyIndex < 0) { historyDraft = $('cmd').value; historyIndex = 0; }
    else historyIndex = Math.min(items.length - 1, historyIndex + 1);
    $('cmd').value = items[historyIndex];
    $('cmd').setSelectionRange($('cmd').value.length, $('cmd').value.length);
  }
  function historyNext() {
    var items = historyLoad();
    if (historyIndex < 0) return;
    historyIndex -= 1;
    $('cmd').value = historyIndex < 0 ? historyDraft : items[historyIndex];
    $('cmd').setSelectionRange($('cmd').value.length, $('cmd').value.length);
  }

  function openHistory() {
    $('snippets-pop').classList.add('hidden');
    $('history-pop').classList.remove('hidden');
    $('history-search').value = '';
    renderHistory('');
    $('history-search').focus();
  }
  function renderHistory(q) {
    var box = $('history-list');
    var items = historyLoad().filter(function (x) { return !q || x.toLowerCase().indexOf(q.toLowerCase()) >= 0; });
    box.innerHTML = '';
    if (!items.length) { box.innerHTML = '<div class="empty">暂无历史</div>'; return; }
    items.slice(0, 200).forEach(function (cmd) {
      var el = document.createElement('div');
      el.className = 'item';
      el.textContent = cmd;
      el.addEventListener('click', function () {
        $('cmd').value = cmd;
        $('history-pop').classList.add('hidden');
        $('cmd').focus();
      });
      box.appendChild(el);
    });
  }

  function defaultSnippets() {
    return [
      { name: '磁盘', cmd: 'df -h' },
      { name: '内存', cmd: 'free -h' },
      { name: '负载', cmd: 'uptime' },
      { name: '网络', cmd: 'ip addr' },
      { name: '服务状态', cmd: 'systemctl status nginx --no-pager' },
      { name: '系统日志', cmd: 'journalctl -n 80 --no-pager' },
      { name: 'Docker', cmd: 'docker ps -a' },
      { name: '重启', cmd: 'reboot' }
    ];
  }
  function snippetsLoad() {
    try {
      var raw = JSON.parse(localStorage.getItem(SNIP_KEY) || 'null');
      if (Array.isArray(raw) && raw.length) return raw;
    } catch (e) {}
    return defaultSnippets();
  }
  function snippetsSave(items) {
    try { localStorage.setItem(SNIP_KEY, JSON.stringify(items)); } catch (e) {}
  }
  function openSnippets() {
    $('history-pop').classList.add('hidden');
    $('snippets-pop').classList.remove('hidden');
    renderSnippets();
  }
  function renderSnippets() {
    var box = $('snippet-list');
    var items = snippetsLoad();
    box.innerHTML = '';
    items.forEach(function (item, idx) {
      var el = document.createElement('div');
      el.className = 'item';
      el.textContent = (item.name || '命令') + '  ' + (item.cmd || '');
      el.addEventListener('click', function () {
        $('snippets-pop').classList.add('hidden');
        var expanded = expandSnippet(item.cmd || '');
        if (expanded === null) return;
        $('cmd').value = expanded;
        $('cmd').focus();
        sendLine(expanded);
      });
      var del = document.createElement('button');
      del.type = 'button';
      del.textContent = '删';
      del.style.cssText = 'float:right;margin-left:8px;padding:2px 6px;font-size:11px;';
      del.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var arr = snippetsLoad().filter(function (_, i) { return i !== idx; });
        snippetsSave(arr);
        renderSnippets();
      });
      el.appendChild(del);
      box.appendChild(el);
    });
  }

  function isDangerous(cmd) {
    return DANGEROUS.some(function (re) { return re.test(cmd); });
  }

  function expandSnippet(text) {
    var re = /\{\{(\w+)\}\}/g;
    var out = String(text || '');
    var seen = {};
    var m;
    while ((m = re.exec(text))) {
      var name = m[1];
      if (seen[name] !== undefined) continue;
      var value = prompt('参数 ' + name);
      if (value === null) return null;
      seen[name] = value;
      out = out.split('{{' + name + '}}').join(value);
    }
    return out;
  }

  function jumpField(dir) {
    var el = $('cmd');
    var value = el.value;
    var pos = el.selectionStart || 0;
    var target = pos;
    if (dir < 0) {
      var left = value.slice(0, pos).replace(/\s+$/, '');
      var idx = left.lastIndexOf(' ');
      target = idx < 0 ? 0 : idx + 1;
    } else {
      var rest = value.slice(pos);
      var mm = rest.match(/^\s*\S+/);
      target = pos + (mm ? mm[0].length : 0);
    }
    el.setSelectionRange(target, target);
  }

  function showModal(title, desc, cmd, okText, onOk) {
    $('modal-title').textContent = title;
    $('modal-desc').textContent = desc || '';
    $('modal-cmd').textContent = cmd || '';
    $('modal-ok').textContent = okText || '确认执行';
    modalOk = onOk;
    $('modal').classList.remove('hidden');
    $('modal-ok').focus();
  }
  function closeModal() {
    $('modal').classList.add('hidden');
    modalOk = null;
  }

  function sendMultiline(cmd) {
    var lines = cmd.split(/\r?\n/).filter(function (x) { return x.trim() !== ''; });
    if (!lines.length) return;
    var i = 0;
    var tick = function () {
      if (i >= lines.length) return;
      var line = lines[i++];
      if (line.trim() && !/^\s*#/.test(line)) {
        remember(line);
        sendBinary(new TextEncoder().encode(line + '\r'));
      }
      setTimeout(tick, 80);
    };
    tick();
  }

  function doSend(cmd) {
    if (!cmd || !cmd.trim()) return;
    if (/\r?\n/.test(cmd)) {
      if (!confirm('检测到 ' + cmd.split(/\r?\n/).filter(Boolean).length + ' 行命令，将逐行执行，是否继续？')) return;
      sendMultiline(cmd);
    } else {
      remember(cmd);
      sendBinary(new TextEncoder().encode(cmd + '\r'));
    }
    $('cmd').value = '';
    $('cmd').style.height = '38px';
    $('cmd').focus();
  }

  function sendLine(cmd) {
    if (!cmd || !cmd.trim()) return;
    if (isDangerous(cmd)) {
      showModal(
        '危险命令确认',
        '目标节点：' + (cfg.nodeName || NODE_ID) + '。该命令可能造成数据丢失或服务中断，请确认。',
        cmd,
        '仍要执行',
        function () { closeModal(); doSend(cmd); }
      );
      return;
    }
    doSend(cmd);
  }

  function complete() {
    var value = $('cmd').value;
    if (!value) return;
    var m = value.match(/(\S+)$/);
    if (!m) return;
    var token = m[1];
    var pool = historyLoad().concat(snippetsLoad().map(function (s) { return s.cmd || ''; }));
    var set = {};
    pool.forEach(function (s) {
      if (s && s.toLowerCase().indexOf(token.toLowerCase()) === 0) set[s] = 1;
    });
    var candidates = Object.keys(set).sort();
    if (!candidates.length) {
      sendBinary(new TextEncoder().encode('\t'));
      return;
    }
    var pick = candidates[0];
    $('cmd').value = value.slice(0, value.length - token.length) + pick;
  }

  function keySequence(name) {
    var map = {
      esc: '\x1b', tab: '\t', up: '\x1b[A', down: '\x1b[B',
      right: '\x1b[C', left: '\x1b[D', home: '\x1b[H', end: '\x1b[F',
      pgup: '\x1b[5~', pgdn: '\x1b[6~',
      'ctrl-c': '\x03', 'ctrl-d': '\x04', 'ctrl-l': '\x0c'
    };
    return map[name] || '';
  }

  function bindUI() {
    $('btn-send').addEventListener('click', function () { sendLine($('cmd').value); });
    $('btn-history').addEventListener('click', openHistory);
    $('btn-snippets').addEventListener('click', openSnippets);
    $('btn-history-clear').addEventListener('click', function () {
      historySave([]);
      renderHistory($('history-search').value);
    });
    $('history-search').addEventListener('input', function (e) { renderHistory(e.target.value); });
    $('btn-snippet-add').addEventListener('click', function () {
      var name = prompt('快捷命令名称');
      if (!name) return;
      var cmd = prompt('命令内容');
      if (!cmd) return;
      var items = snippetsLoad();
      items.push({ name: name, cmd: cmd });
      snippetsSave(items);
      renderSnippets();
    });

    $('modal-cancel').addEventListener('click', closeModal);
    $('modal-ok').addEventListener('click', function () {
      var fn = modalOk;
      closeModal();
      if (fn) fn();
    });
    $('modal').addEventListener('click', function (e) {
      if (e.target === $('modal')) closeModal();
    });

    $('btn-reconnect').addEventListener('click', function () {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (sessionId) reattach(); else startSession();
    });
    $('btn-banner-retry').addEventListener('click', function () {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (sessionId) reattach(); else startSession();
    });
    $('btn-clear').addEventListener('click', function () { try { term.clear(); } catch (e) {} });
    $('btn-search').addEventListener('click', function () {
      var q = prompt('搜索终端内容');
      if (q && searchAddon) searchAddon.findNext(q);
    });
    $('btn-font-dec').addEventListener('click', function () {
      term.options.fontSize = Math.max(10, (term.options.fontSize || 14) - 1);
      doFit();
    });
    $('btn-font-inc').addEventListener('click', function () {
      term.options.fontSize = Math.min(28, (term.options.fontSize || 14) + 1);
      doFit();
    });
    $('btn-close').addEventListener('click', function () {
      intentionalClose = true;
      releaseSession();
      if (socket) { try { socket.close(); } catch (e) {} }
      // 由后台新标签页打开时直接关掉标签页；否则退回后台。
      try { window.close(); } catch (e) {}
      setTimeout(function () { location.href = ADMIN_PATH; }, 150);
    });

    var cmd = $('cmd');
    cmd.addEventListener('input', function () {
      cmd.style.height = 'auto';
      cmd.style.height = Math.min(150, Math.max(38, cmd.scrollHeight)) + 'px';
    });
    cmd.addEventListener('keydown', function (e) {
      if (e.isComposing) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendLine(cmd.value);
        return;
      }
      if (e.key === 'Enter' && e.ctrlKey) {
        e.preventDefault();
        sendLine(cmd.value);
        return;
      }
      if (e.key === 'ArrowUp' && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        historyPrev();
        return;
      }
      if (e.key === 'ArrowDown' && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        historyNext();
        return;
      }
      if (e.key === 'ArrowUp' && e.altKey) {
        e.preventDefault();
        openHistory();
        return;
      }
      if (e.key === 'ArrowLeft' && e.altKey) {
        e.preventDefault();
        jumpField(-1);
        return;
      }
      if (e.key === 'ArrowRight' && e.altKey) {
        e.preventDefault();
        jumpField(1);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        complete();
        return;
      }
      if (e.key === 'Escape') {
        $('history-pop').classList.add('hidden');
        $('snippets-pop').classList.add('hidden');
        closeModal();
      }
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Control') {
        if (ctrlArmed) {
          ctrlArmed = false;
          if (ctrlTimer) { clearTimeout(ctrlTimer); ctrlTimer = null; }
          term.focus();
        } else {
          ctrlArmed = true;
          ctrlTimer = setTimeout(function () { ctrlArmed = false; }, 420);
        }
      }
    });

    $('keybar').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-key]');
      if (!btn) return;
      var key = btn.getAttribute('data-key');
      if (key === 'ctrl') { btn.classList.toggle('sticky'); return; }
      var seq = keySequence(key);
      if (seq) queueInput(seq);
      term.focus();
    });

    document.addEventListener('click', function (e) {
      if (!e.target.closest('#history-pop') && !e.target.closest('#btn-history')) {
        $('history-pop').classList.add('hidden');
      }
      if (!e.target.closest('#snippets-pop') && !e.target.closest('#btn-snippets')) {
        $('snippets-pop').classList.add('hidden');
      }
    });

    window.addEventListener('resize', debounceFit);
    if (window.ResizeObserver) new ResizeObserver(debounceFit).observe($('term'));

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && socket && socket.readyState > 1) reattach();
    });

    window.addEventListener('pageshow', function (e) {
      if (e && e.persisted && socket && socket.readyState > 1) reattach();
    });

    // 页面真正被关闭/离开时立即释放会话；进入 bfcache（切后台/前进后退）不动它。
    window.addEventListener('pagehide', function (e) {
      if (e && e.persisted) return;
      releaseSession();
    });
  }

  function boot() {
    if (!window.Terminal) {
      setStatus('offline', 'xterm 资源加载失败');
      toast('xterm.js 加载失败，请检查网络或 CDN');
      return;
    }
    // 管理员正在操作终端时，也把指标频率保持在 admin 档（5s）。
    (function presence() {
      var pws = null, phb = null, stopped = false;
      function connect() {
        if (stopped) return;
        fetch('/api/presence/ticket', { method: 'POST', credentials: 'same-origin' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (d) {
            if (!d || !d.ticket) return;
            var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
            pws = new WebSocket(proto + '//' + location.host + '/api/presence/ws?ticket=' + encodeURIComponent(d.ticket));
            pws.onopen = function () {
              clearInterval(phb);
              phb = setInterval(function () { if (pws && pws.readyState === 1) pws.send('ping'); }, 25000);
            };
            pws.onclose = function () { clearInterval(phb); if (!stopped) setTimeout(connect, 5000); };
            pws.onerror = function () { try { pws.close(); } catch (e) {} };
          }).catch(function () { setTimeout(connect, 5000); });
      }
      document.addEventListener('visibilitychange', function () {
        if (pws && pws.readyState === 1) pws.send(JSON.stringify({ type: 'view', visible: !document.hidden }));
      });
      window.addEventListener('pagehide', function () { stopped = true; if (pws) { try { pws.close(); } catch (e) {} } });
      connect();
    })();
    term = new window.Terminal({
      cursorBlink: true,
      scrollback: 5000,
      fontSize: 14,
      fontFamily: '"JetBrains Mono", Consolas, "Courier New", monospace',
      allowProposedApi: true,
      theme: {
        background: '#0b1220', foreground: '#e5edf9', cursor: '#38bdf8',
        selectionBackground: 'rgba(56,189,248,.35)',
        black: '#0f172a', red: '#f87171', green: '#34d399', yellow: '#fbbf24',
        blue: '#60a5fa', magenta: '#c084fc', cyan: '#22d3ee', white: '#e2e8f0',
        brightBlack: '#475569', brightRed: '#fca5a5', brightGreen: '#6ee7b7',
        brightYellow: '#fde68a', brightBlue: '#93c5fd', brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9', brightWhite: '#f8fafc'
      }
    });
    if (window.FitAddon && window.FitAddon.FitAddon) {
      fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
    }
    if (window.WebLinksAddon && window.WebLinksAddon.WebLinksAddon) {
      term.loadAddon(new window.WebLinksAddon.WebLinksAddon());
    }
    if (window.SearchAddon && window.SearchAddon.SearchAddon) {
      searchAddon = new window.SearchAddon.SearchAddon();
      term.loadAddon(searchAddon);
    }
    if (window.Unicode11Addon && window.Unicode11Addon.Unicode11Addon) {
      try {
        term.loadAddon(new window.Unicode11Addon.Unicode11Addon());
        term.unicode.activeVersion = '11';
      } catch (e) {}
    }

    term.open($('term'));
    doFit();
    term.onData(function (data) { queueInput(data); });

    term.attachCustomKeyEventHandler(function (e) {
      if (e.type !== 'keydown') return true;
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
        var sel = term.getSelection();
        if (sel) navigator.clipboard.writeText(sel).catch(function () {});
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyV') {
        navigator.clipboard.readText().then(function (text) { queueInput(text); }).catch(function () {});
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyK') { term.clear(); return false; }
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyF') {
        var q = prompt('搜索终端内容');
        if (q && searchAddon) searchAddon.findNext(q);
        return false;
      }
      return true;
    });

    bindUI();
    startSession();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
`;
