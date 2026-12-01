'use strict';

(function () {
  const api = window.wenchen;
  const UI = window.UI;
  const $ = (id) => document.getElementById(id);
  const esc = (value) => UI.escapeHtml(value);

  const SECURE_LABEL = { none: 'FTP', explicit: 'FTPS 显式', implicit: 'FTPS 隐式' };
  const DEAD_SESSION = /会话不存在|已断开|连接已关闭|未连接|响应超时/;

  const state = {
    servers: [],
    selectedId: '',
    sessions: new Map(), // serverId -> { sessionId, path, rows, loading }
    status: new Map(), // serverId -> 'connected' | 'busy' | 'error'
    editingId: '',
    cloudSyncing: false,
  };

  // 在线编辑器状态
  const editor = { path: '', name: '', dirty: false, saving: false, size: 0 };

  // ---------------------------------------------------------------- 外观
  async function applyTheme() {
    try {
      const settings = await api.settings.get();
      document.documentElement.dataset.theme = settings.theme === 'light' ? 'light' : 'dark';
      applyUiFont(((settings.ui || {}).fontFamily) || '');
    } catch {}
  }

  /** 界面全局字体（与主窗口 / 面板子窗口一致） */
  function applyUiFont(font) {
    const root = document.documentElement;
    const clean = String(font || '').replace(/["\\]/g, '').trim();
    if (clean) root.style.setProperty('--font-ui', '"' + clean + '", "Segoe UI", "Microsoft YaHei", sans-serif');
    else root.style.removeProperty('--font-ui');
  }

  function serverById(id) {
    return state.servers.find((s) => s.id === id) || null;
  }

  function setStatusText(text) {
    const box = $('ftp-status');
    if (box) box.textContent = text;
  }

  // ---------------------------------------------------------------- 左侧列表
  async function loadServers() {
    try {
      state.servers = (await api.ftp.listServers()) || [];
    } catch (err) {
      // 拉取失败（如保险库锁定）时保留已有列表，避免界面被清空
      if (!state.servers.length) UI.toast('error', err.message);
    }
    if (state.selectedId && !serverById(state.selectedId)) state.selectedId = '';
    renderList();
    renderDetail();
  }

  function markStatus(serverId, st) {
    if (st) state.status.set(serverId, st);
    else state.status.delete(serverId);
    renderList();
    renderDetailHead();
  }

  function renderList() {
    const list = $('ftp-server-list');
    if (!list) return;
    if (!state.servers.length) {
      list.innerHTML = '<div class="ftp-empty">还没有 FTP 服务器<br>点击右上角「添加服务器」创建连接</div>';
      return;
    }
    list.innerHTML = state.servers
      .map((s) => {
        const st = state.status.get(s.id) || '';
        return (
          '<button class="ftp-item ' + st + (state.selectedId === s.id ? ' active' : '') + '" type="button" data-id="' + esc(s.id) + '">' +
          '<span class="ftp-item-dot"></span>' +
          '<span class="ftp-item-meta">' +
          '<span class="ftp-item-name">' + esc(s.name) + '</span>' +
          '<span class="ftp-item-addr">' + esc(s.host + ':' + s.port) + '</span>' +
          '</span>' +
          '<span class="ftp-item-tag">' + esc(SECURE_LABEL[s.secure] || 'FTP') + '</span>' +
          '</button>'
        );
      })
      .join('');
    list.querySelectorAll('[data-id]').forEach((el) => {
      el.addEventListener('click', () => selectServer(el.dataset.id));
    });
  }

  function renderDetail() {
    const has = Boolean(state.selectedId);
    $('ftp-detail').classList.toggle('hidden', !has);
    $('ftp-placeholder').classList.toggle('hidden', has);
    renderDetailHead();
    renderFiles();
  }

  function renderDetailHead() {
    const s = serverById(state.selectedId);
    const st = s ? state.status.get(s.id) || '' : '';
    const dot = $('ftp-status-dot');
    dot.className = 'ftp-dot' + (st === 'connected' ? ' on' : st === 'busy' ? ' busy' : st === 'error' ? ' error' : '');
    $('ftp-title').textContent = s ? s.name : '—';
    $('ftp-detail-sub').textContent = s ? s.host + ':' + s.port + ' · ' + (SECURE_LABEL[s.secure] || 'FTP') + ' · ' + s.user : '—';
    const connected = Boolean(s && state.sessions.has(s.id));
    const busy = Boolean(s && (state.status.get(s.id) || '') === 'busy');
    const connectBtn = $('ftp-connect-btn');
    connectBtn.classList.toggle('hidden', connected || busy);
    connectBtn.textContent = '连接';
    $('ftp-disconnect').classList.toggle('hidden', !connected);
    // 连接中：按钮原地变成「连接中…」并禁用，避免重复点击与「点了没反应」的错觉
    const busyBtn = $('ftp-connecting');
    if (busyBtn) busyBtn.classList.toggle('hidden', !busy);
    $('ftp-edit').disabled = !s;
    $('ftp-delete').disabled = !s;
  }

  // ---------------------------------------------------------------- 文件浏览
  function currentSession() {
    return state.sessions.get(state.selectedId) || null;
  }

  function joinPath(base, name) {
    const root = String(base || '/').replace(/\/+$/, '');
    return (root === '' ? '' : root) + '/' + name;
  }

  function parentPath(current) {
    const parts = String(current || '/').split('/').filter(Boolean);
    parts.pop();
    return '/' + parts.join('/');
  }

  function formatSize(bytes) {
    const size = Number(bytes) || 0;
    if (size >= 1024 * 1024 * 1024) return (size / 1024 ** 3).toFixed(1) + ' GB';
    if (size >= 1024 * 1024) return (size / 1024 ** 2).toFixed(1) + ' MB';
    if (size >= 1024) return (size / 1024).toFixed(1) + ' KB';
    return size ? size + ' B' : '—';
  }

  function fileIcon(name, size) {
    if (name === 'folder') {
      return (
        '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">' +
        '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/></svg>'
      );
    }
    return (
      '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">' +
      '<path d="M7 3.5h7l4 4v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2z"/><path d="M14 3.5v4h4"/></svg>'
    );
  }

  // ---------------------------------------------------------------- 文件对比
  function showDiff(res) {
    const list = $('diff-list');
    $('diff-title').textContent = '文件对比';
    $('diff-sub').textContent = '本地 ' + res.localPath + '  ⇄  远端 ' + res.remotePath;
    const rows = (res.diff || []).slice(0, 4000);
    let del = 0;
    let add = 0;
    list.innerHTML = rows
      .map((line) => {
        if (line.type === 'del') del += 1;
        if (line.type === 'add') add += 1;
        const sign = line.type === 'del' ? '-' : line.type === 'add' ? '+' : ' ';
        return '<div class="diff-line ' + line.type + '"><span class="diff-sign">' + sign + '</span><span class="diff-text">' + esc(line.text) + '</span></div>';
      })
      .join('');
    $('diff-sub').textContent += ' · 仅本地 ' + del + ' 行 / 仅远端 ' + add + ' 行';
    UI.openModal('modal-diff');
  }

  // ---------------------------------------------------------------- 传输队列
  const transfers = [];

  function renderTransfers() {
    const box = $('ftp-queue');
    const count = $('ftp-queue-count');
    if (count) count.textContent = String(transfers.filter((t) => t.status !== 'done').length);
    if (!box) return;
    box.innerHTML =
      transfers
        .slice(0, 40)
        .map(
          (t) =>
            '<div class="q-item ' + (t.status || '') + '"><span class="q-name">' +
            (t.direction === 'upload' ? '↑ ' : '↓ ') +
            esc(t.name) +
            '</span><span class="q-bar"><i style="width:' + Math.max(2, Math.min(100, Number(t.percent) || 0)) + '%"></i></span><span class="q-pct">' +
            Math.round(Number(t.percent) || 0) +
            '%</span></div>'
        )
        .join('') || '<div class="pane-empty">暂无传输任务</div>';
  }

  function renderFiles() {
    const list = $('ftp-list');
    if (!list) return;
    const session = currentSession();
    const pathInput = $('ftp-path');
    if (pathInput) pathInput.value = session ? session.path : '';
    const count = $('ftp-count');
    if (count) count.textContent = session && session.rows.length ? session.rows.length + ' 项' : '';
    if (!session) {
      const busy = (state.status.get(state.selectedId) || '') === 'busy';
      list.innerHTML =
        '<div class="ftp-empty">' + (busy ? '正在建立连接…' : '尚未连接，点击上方「连接」建立 FTP 会话') + '</div>';
      return;
    }
    if (!session.rows.length) {
      list.innerHTML = '<div class="ftp-empty">' + (session.loading ? '正在读取目录…' : '该目录为空') + '</div>';
      return;
    }
    list.innerHTML = session.rows
      .map((row) => {
        const full = joinPath(session.path, row.name);
        return (
          '<div class="ftp-row" data-name="' + esc(row.name) + '" data-dir="' + (row.dir ? '1' : '0') + '" data-path="' + esc(full) + '" title="' +
          (row.dir ? '双击进入目录' : '双击在线编辑') + '">' +
          '<span class="f-name">' + fileIcon(row.dir ? 'folder' : 'file', 14) + esc(row.name) + '</span>' +
          '<span class="f-size">' + esc(row.dir ? '—' : formatSize(row.size)) + '</span>' +
          '<span class="f-ops">' +
          (!row.dir ? '<button data-op="edit">编辑</button><button data-op="download">下载</button>' : '') +
          '<button data-op="rename">重命名</button>' +
          '<button class="danger" data-op="delete">删除</button>' +
          '</span></div>'
        );
      })
      .join('');
  }

  function dropSession(serverId) {
    const session = state.sessions.get(serverId);
    if (session) {
      try {
        api.ftp.close(session.sessionId).catch(() => {});
      } catch {}
    }
    state.sessions.delete(serverId);
    markStatus(serverId, '');
    if (serverId === state.selectedId) renderFiles();
  }

  async function loadSession(serverId, dir) {
    const session = state.sessions.get(serverId);
    if (!session) return;
    session.loading = true;
    if (serverId === state.selectedId) {
      setStatusText('正在读取目录…');
      renderFiles();
    }
    try {
      const result = await api.ftp.list(session.sessionId, dir);
      session.path = result.path || dir || '/';
      session.rows = result.rows || [];
      session.loading = false;
      if (serverId === state.selectedId) {
        renderFiles();
        setStatusText('已连接 · ' + session.path + ' · 双击打开 · 右键重命名/删除');
      }
    } catch (err) {
      session.loading = false;
      const dead = DEAD_SESSION.test(err.message || '');
      if (serverId === state.selectedId) {
        renderFiles();
        setStatusText(dead ? '会话已断开，请重新连接' : '读取失败：' + err.message);
      }
      UI.toast('error', err.message);
      if (dead) dropSession(serverId);
    }
  }

  // ---------------------------------------------------------------- 连接 / 断开
  async function connect(serverId) {
    const s = serverById(serverId);
    if (!s) return;
    if (state.sessions.has(serverId)) {
      if (serverId === state.selectedId) renderFiles();
      return;
    }
    // 双击列表项/重复点击会并发发起两次连接，导致「已连接」toast 弹两遍
    if (state.status.get(serverId) === 'busy') return;
    markStatus(serverId, 'busy');
    if (serverId === state.selectedId) {
      setStatusText('正在建立连接 ' + s.host + ':' + s.port + '…');
      renderFiles();
    }
    try {
      const result = await api.ftp.connect({ serverId });
      state.sessions.set(serverId, { sessionId: result.sessionId, path: result.path || '/', rows: [], loading: true });
      markStatus(serverId, 'connected');
      if (serverId === state.selectedId) renderFiles();
      UI.toast('ok', '已连接 ' + s.host);
      await loadSession(serverId, state.sessions.get(serverId).path);
    } catch (err) {
      markStatus(serverId, 'error');
      if (serverId === state.selectedId) setStatusText('连接失败：' + err.message);
      UI.toast('error', err.message);
    }
  }

  async function disconnect(serverId) {
    const session = state.sessions.get(serverId);
    if (!session) return;
    try {
      await api.ftp.close(session.sessionId);
    } catch {}
    state.sessions.delete(serverId);
    markStatus(serverId, '');
    if (serverId === state.selectedId) {
      setStatusText('未连接');
      renderFiles();
    }
  }

  async function selectServer(id) {
    if (!serverById(id)) return;
    state.selectedId = id;
    renderList();
    renderDetail();
    if (!state.sessions.has(id)) await connect(id);
  }

  // ---------------------------------------------------------------- 在线编辑
  function updateEditorHint() {
    const hint = $('fe-hint');
    if (!hint) return;
    const size = new Blob([$('fe-content').value]).size;
    hint.textContent = (editor.dirty ? '已修改未保存' : '未修改') + ' · ' + UI.formatBytes(size) + ' · Ctrl+S 保存';
    hint.classList.toggle('dirty', editor.dirty);
  }

  async function openEditor(path, name) {
    const session = currentSession();
    if (!session) return;
    setStatusText('正在读取 ' + name + '…');
    try {
      const file = await api.ftp.readFile(session.sessionId, path);
      editor.path = file.path;
      editor.name = file.name;
      editor.size = file.size;
      editor.dirty = false;
      editor.saving = false;
      $('fe-title').textContent = file.name;
      $('fe-sub').textContent = file.path + ' · ' + UI.formatBytes(file.size);
      $('fe-content').value = file.content;
      $('fe-save').disabled = false;
      updateEditorHint();
      UI.openModal('modal-ftp-edit');
      setTimeout(() => $('fe-content').focus(), 80);
      setStatusText('已连接 · ' + session.path);
    } catch (err) {
      if (session) setStatusText('已连接 · ' + session.path);
      UI.toast('error', err.message);
    }
  }

  async function saveEditor() {
    const session = currentSession();
    if (!session || editor.saving) return;
    const content = $('fe-content').value;
    const btn = $('fe-save');
    editor.saving = true;
    btn.disabled = true;
    $('fe-hint').textContent = '正在保存…';
    try {
      const result = await api.ftp.writeFile(session.sessionId, editor.path, content);
      editor.dirty = false;
      editor.size = result.size;
      updateEditorHint();
      UI.toast('ok', '已保存 ' + editor.name);
      // 大小/修改时间可能变化，刷新当前目录
      loadSession(state.selectedId, session.path);
    } catch (err) {
      $('fe-hint').textContent = '保存失败：' + err.message;
      UI.toast('error', err.message);
    } finally {
      editor.saving = false;
      btn.disabled = false;
    }
  }

  async function closeEditor() {
    if (editor.dirty) {
      const ok = await UI.confirmDialog({
        title: '放弃修改',
        message: '「' + editor.name + '」尚未保存，确定放弃本次修改吗？',
        okText: '放弃修改',
        danger: true,
      });
      if (!ok) return;
    }
    editor.dirty = false;
    UI.closeModal('modal-ftp-edit');
  }

  // ---------------------------------------------------------------- 云端同步
  async function syncFromCloud() {
    if (state.cloudSyncing) return;
    const btn = $('ftp-cloud-sync');
    const local = state.servers.length;
    if (local > 0) {
      const ok = await UI.confirmDialog({
        title: '云端同步',
        message: '将用云端备份中的 FTP 连接信息「覆盖」本地当前的 ' + local + ' 个服务器（本地记录会被替换）。确定继续吗？',
        okText: '覆盖同步',
        danger: true,
      });
      if (!ok) return;
    }
    state.cloudSyncing = true;
    btn.disabled = true;
    btn.classList.add('busy');
    setStatusText('正在从云端同步 FTP 连接信息…');
    try {
      const result = await api.ftp.syncFromCloud();
      // 云端凭据已覆盖本地，旧会话一律失效
      state.sessions.clear();
      state.status.clear();
      state.servers = result.servers || [];
      if (state.selectedId && !serverById(state.selectedId)) state.selectedId = '';
      renderList();
      renderDetail();
      const count = result.count || state.servers.length;
      setStatusText('云端同步完成 · 已覆盖 ' + count + ' 个 FTP 服务器');
      UI.toast('ok', '云端同步完成，本地已覆盖为 ' + count + ' 个 FTP 服务器');
    } catch (err) {
      setStatusText('云端同步失败：' + err.message);
      UI.toast('error', err.message);
    } finally {
      state.cloudSyncing = false;
      btn.disabled = false;
      btn.classList.remove('busy');
    }
  }

  // ---------------------------------------------------------------- 服务器表单
  function openForm(server) {
    state.editingId = server ? server.id : '';
    $('ff-title').textContent = server ? '编辑服务器' : '添加服务器';
    $('ff-name').value = server ? server.name === server.host + ':' + server.port ? '' : server.name : '';
    $('ff-host').value = server ? server.host : '';
    $('ff-port').value = server ? server.port : 21;
    $('ff-user').value = server ? server.user : 'anonymous';
    $('ff-secure').value = server ? server.secure : 'none';
    $('ff-password').value = '';
    $('ff-password').placeholder = server && server.hasPassword ? '••••••（留空保持不变）' : '';
    $('ff-password-hint').textContent = server ? '留空表示保持原密码不变' : '匿名 FTP 可留空';
    $('ff-note').value = server ? server.note || '' : '';
    UI.openModal('modal-ftp-form');
    setTimeout(() => $('ff-host').focus(), 60);
  }

  async function saveForm() {
    const host = $('ff-host').value.trim();
    if (!host) {
      UI.toast('warn', '请填写服务器地址');
      return;
    }
    const payload = {
      name: $('ff-name').value.trim(),
      host,
      port: Number($('ff-port').value) || 21,
      user: $('ff-user').value.trim() || 'anonymous',
      secure: $('ff-secure').value,
      note: $('ff-note').value.trim(),
    };
    const pwd = $('ff-password').value;
    if (state.editingId) {
      payload.id = state.editingId;
      if (pwd) payload.password = pwd; // 留空 = 保持原密码
    } else {
      payload.password = pwd;
    }
    const btn = $('ff-save');
    btn.disabled = true;
    try {
      const saved = await api.ftp.saveServer(payload);
      UI.closeModal('modal-ftp-form');
      UI.toast('ok', '已保存 ' + saved.name);
      state.sessions.delete(saved.id);
      state.status.delete(saved.id);
      await loadServers();
      if (saved.id === state.selectedId) connect(saved.id);
    } catch (err) {
      UI.toast('error', err.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function deleteServer() {
    const s = serverById(state.selectedId);
    if (!s) return;
    const ok = await UI.confirmDialog({
      title: '删除服务器',
      message: '确定删除「' + s.name + '」吗？保存的账号密码将一并移除。',
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    await disconnect(s.id);
    try {
      await api.ftp.removeServer(s.id);
      state.selectedId = '';
      UI.toast('ok', '已删除');
      await loadServers();
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  // ---------------------------------------------------------------- 事件绑定
  function bind() {
    $('ftp-add').addEventListener('click', () => openForm(null));
    $('ftp-cloud-sync').addEventListener('click', syncFromCloud);
    $('ftp-edit').addEventListener('click', () => {
      const s = serverById(state.selectedId);
      if (s) openForm(s);
    });
    $('ftp-delete').addEventListener('click', deleteServer);
    $('ftp-connect-btn').addEventListener('click', () => connect(state.selectedId));
    $('ftp-disconnect').addEventListener('click', () => disconnect(state.selectedId));
    $('ff-save').addEventListener('click', saveForm);
    $('ftp-min').addEventListener('click', () => api.app.minimizeSelf());
    $('ftp-close').addEventListener('click', () => api.app.closeSelf());

    // 加密方式切换时联动默认端口
    $('ff-secure').addEventListener('change', () => {
      const port = $('ff-port');
      if ($('ff-secure').value === 'implicit' && Number(port.value) === 21) port.value = 990;
      else if ($('ff-secure').value !== 'implicit' && Number(port.value) === 990) port.value = 21;
    });

    // 弹窗关闭按钮（data-close）
    document.addEventListener('click', (e) => {
      const closer = e.target.closest('[data-close]');
      if (closer) UI.closeModal(closer.dataset.close);
    });

    // 编辑器：保存 / 关闭 / 脏数据保护 / Ctrl+S
    $('fe-save').addEventListener('click', saveEditor);
    $('fe-close').addEventListener('click', closeEditor);
    $('fe-cancel').addEventListener('click', closeEditor);
    $('fe-content').addEventListener('input', () => {
      editor.dirty = true;
      updateEditorHint();
    });
    $('fe-content').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveEditor();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('modal-ftp-edit').classList.contains('show')) return;
      e.preventDefault();
      closeEditor();
    });
    // 点击遮罩关闭时也走脏数据确认（捕获阶段拦下通用关闭逻辑）
    $('modal-ftp-edit').addEventListener(
      'mousedown',
      (e) => {
        if (e.target.id !== 'modal-ftp-edit') return;
        e.stopPropagation();
        closeEditor();
      },
      true
    );

    $('ftp-refresh').addEventListener('click', () => {
      const session = currentSession();
      if (session) loadSession(state.selectedId, session.path);
    });
    $('ftp-up').addEventListener('click', () => {
      const session = currentSession();
      if (session) loadSession(state.selectedId, parentPath(session.path));
    });
    $('ftp-go').addEventListener('click', () => {
      const session = currentSession();
      if (session) loadSession(state.selectedId, $('ftp-path').value.trim() || '/');
    });
    $('ftp-path').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const session = currentSession();
      if (session) loadSession(state.selectedId, $('ftp-path').value.trim() || '/');
    });

    const queueToggle = $('ftp-queue-toggle');
    if (queueToggle) queueToggle.addEventListener('click', () => $('ftp-queue').classList.toggle('hidden'));

    if (api.ftp.onTransfer) {
      api.ftp.onTransfer((p) => {
        if (!p) return;
        const key = p.direction + '|' + p.name;
        const found = transfers.find((t) => t.key === key && t.status !== 'done');
        if (found) {
          found.percent = p.percent;
          found.status = p.status === 'done' ? 'done' : '';
        } else {
          transfers.unshift({ key, name: p.name, direction: p.direction, percent: p.percent || 0, status: p.status === 'done' ? 'done' : '' });
          if (transfers.length > 40) transfers.length = 40;
        }
        renderTransfers();
      });
    }

    $('ftp-mkdir').addEventListener('click', () => mkdirHere());

    $('ftp-upload').addEventListener('click', () => uploadHere());

    // 双击：目录进入 / 文件在线编辑
    $('ftp-list').addEventListener('dblclick', (e) => {
      const session = currentSession();
      const row = e.target.closest('.ftp-row');
      if (!row || !session) return;
      if (row.dataset.dir === '1') loadSession(state.selectedId, row.dataset.path);
      else openEditor(row.dataset.path, row.dataset.name);
    });

    $('ftp-list').addEventListener('click', (e) => {
      const row = e.target.closest('.ftp-row');
      const btn = e.target.closest('[data-op]');
      if (!row || !btn) return;
      runRowOp(btn.dataset.op, row);
    });

    // 右键：文件/文件夹 → 打开、下载、重命名、删除；空白处 → 上传、新建、刷新
    $('ftp-list').addEventListener('contextmenu', (e) => {
      const session = currentSession();
      if (!session) return;
      e.preventDefault();
      const row = e.target.closest('.ftp-row');
      if (!row) {
        UI.contextMenu(e.clientX, e.clientY, [
          { label: '上传文件…', icon: 'upload', action: () => uploadHere() },
          { label: '新建文件夹…', icon: 'plus', action: () => mkdirHere() },
          { sep: true },
          { label: '刷新', icon: 'refresh', action: () => loadSession(state.selectedId, session.path) },
        ]);
        return;
      }
      const isDir = row.dataset.dir === '1';
      const items = [
        isDir
          ? { label: '打开文件夹', icon: 'folder', action: () => loadSession(state.selectedId, row.dataset.path) }
          : { label: '在线编辑', icon: 'edit', action: () => runRowOp('edit', row) },
      ];
      if (!isDir) {
        items.push({ label: '下载', icon: 'download', action: () => runRowOp('download', row) });
        items.push({ label: '与本地文件对比', icon: 'columns', action: () => runRowOp('diff', row) });
      }
      items.push({ sep: true });
      items.push({ label: '重命名', icon: 'edit', action: () => runRowOp('rename', row) });
      items.push({ label: '修改权限…', icon: 'shield', action: () => runRowOp('chmod', row) });
      items.push({ label: '删除', icon: 'trash', danger: true, action: () => runRowOp('delete', row) });
      UI.contextMenu(e.clientX, e.clientY, items);
    });
  }

  // ---------------------------------------------------------------- 工具栏 / 行操作
  async function mkdirHere() {
    const session = currentSession();
    if (!session) return;
    const name = await UI.promptDialog({ title: '新建文件夹', label: '文件夹名称', message: '将在 ' + session.path + ' 下创建' });
    if (!name) return;
    try {
      // 传完整路径：相对名会落到服务器登录目录（根目录）
      await api.ftp.mkdir(session.sessionId, joinPath(session.path, name));
      UI.toast('ok', '已创建文件夹');
      loadSession(state.selectedId, session.path);
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function uploadHere() {
    const session = currentSession();
    if (!session) return;
    try {
      const result = await api.ftp.upload(session.sessionId, session.path);
      if (!result || result.canceled) return;
      UI.toast('ok', '已上传 ' + (result.files || []).length + ' 个文件到 ' + session.path);
      loadSession(state.selectedId, session.path);
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  /** 行操作（工具按钮与右键菜单共用） */
  async function runRowOp(op, row) {
    const session = currentSession();
    if (!session || !row) return;
    const name = row.dataset.name;
    const full = row.dataset.path;
    try {
      if (op === 'edit') {
        openEditor(full, name);
        return;
      }
      if (op === 'download') {
        const result = await api.ftp.download(session.sessionId, full);
        if (result && !result.canceled) UI.toast('ok', '已下载到 ' + result.path);
        return;
      }
      if (op === 'rename') {
        const next = await UI.promptDialog({ title: '重命名', label: '新名称', value: name });
        if (!next || next === name) return;
        await api.ftp.rename(session.sessionId, full, joinPath(session.path, next));
        UI.toast('ok', '已重命名');
        loadSession(state.selectedId, session.path);
        return;
      }
      if (op === 'chmod') {
        const mode = await UI.chmodDialog({ name: name, current: row.dataset.mode || '644' });
        if (!mode) return;
        await api.ftp.chmod(session.sessionId, full, mode);
        UI.toast('ok', '权限已改为 ' + mode);
        loadSession(state.selectedId, session.path);
        return;
      }
      if (op === 'diff') {
        setStatusText('正在读取远端文件用于对比…');
        const res = await api.ftp.diff(session.sessionId, full);
        if (!res || res.canceled) {
          setStatusText('已连接 · ' + session.path);
          return;
        }
        showDiff(res);
        setStatusText('已连接 · ' + session.path);
        return;
      }
      if (op === 'delete') {
        const isDir = row.dataset.dir === '1';
        const ok = await UI.confirmDialog({
          title: '删除',
          message: isDir
            ? '确定删除目录 ' + name + ' 吗？\n\n目录内的所有文件和子目录会一并删除，且无法恢复。'
            : '确定删除 ' + name + ' 吗？该操作不可恢复。',
          okText: '删除',
          danger: true,
        });
        if (!ok) return;
        if (session.deleting) return;
        session.deleting = true;
        try {
          if (isDir) setStatusText('正在删除目录 ' + name + '（含子项）…');
          const res = await api.ftp.remove(session.sessionId, full, isDir, isDir);
          const count = (res && res.removed) || 1;
          UI.toast('ok', isDir ? '已删除目录 ' + name + '（共 ' + count + ' 项）' : '已删除 ' + name);
        } finally {
          session.deleting = false;
          if (isDir && state.sessions.get(state.selectedId) === session) {
            setStatusText('已连接 · ' + session.path + ' · 双击打开 · 右键重命名/删除');
          }
        }
        loadSession(state.selectedId, session.path);
      }
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function init() {
    await applyTheme();
    bind();
    // 设置变更（主题 / 界面字体）时即时跟随
    if (api.settings.onChanged) {
      api.settings.onChanged((next) => {
        if (!next) return;
        document.documentElement.dataset.theme = next.theme === 'light' ? 'light' : 'dark';
        applyUiFont(((next.ui || {}).fontFamily) || '');
      });
    }
    await loadServers();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
