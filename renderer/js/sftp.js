'use strict';

(function () {
  const api = window.wenchen;
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const state = {
    hosts: [],
    sessionId: '',
    hostName: '',
    connecting: false,
    local: { path: '', parent: '', entries: [], selected: null },
    remote: { path: '', parent: '', entries: [], selected: null },
    queue: [],
    busy: false,
  };

  function icon(name, size = 14) {
    return window.icon ? window.icon(name, size) : '';
  }

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(1) + ' GB';
    if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n ? n + ' B' : '—';
  }

  const isWin = navigator.userAgent.includes('Windows');
  const joinLocal = (base, name) => {
    const sep = isWin ? '\\' : '/';
    const root = String(base || '').replace(/[\\/]+$/, '');
    return root + sep + name;
  };
  const joinRemote = (base, name) => {
    const root = String(base || '/').replace(/\/+$/, '');
    return (root === '' ? '' : root) + '/' + name;
  };
  const parentLocal = (p) => {
    const s = String(p || '').replace(/[\\/]+$/, '');
    const idx = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    return idx <= 0 ? s : s.slice(0, idx);
  };
  const parentRemote = (p) => {
    const parts = String(p || '/').split('/').filter(Boolean);
    parts.pop();
    return '/' + parts.join('/');
  };

  function setStatus(text) {
    $('sftp-status').textContent = text;
  }

  // ---------------------------------------------------------------- 主题
  async function applyTheme() {
    let s = null;
    try {
      s = await api.settings.get();
    } catch {}
    const theme = (s && s.theme) === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
  }

  // ---------------------------------------------------------------- 本地
  async function loadLocal(dir) {
    try {
      const res = await api.fs.listDir(dir);
      state.local = { path: res.path, parent: res.parent, entries: res.entries || [], selected: null };
      $('local-path').value = res.path;
      renderPane('local');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  // ---------------------------------------------------------------- 远端
  async function loadRemote(dir) {
    if (!state.sessionId) return;
    try {
      const res = await api.sftp.list(state.sessionId, dir || '.');
      state.remote = {
        path: res.path,
        parent: parentRemote(res.path),
        entries: (res.entries || []).map((e) => ({
          name: e.name,
          path: e.path,
          isDir: e.isDir,
          size: e.size,
          mode: e.mode,
        })),
        selected: null,
      };
      $('remote-path').value = res.path;
      renderPane('remote');
    } catch (err) {
      UI.toast('error', '读取远端目录失败：' + err.message);
    }
  }

  function renderPane(side) {
    const data = state[side];
    const list = $(side + '-list');
    if (!list) return;
    if (!data.entries.length) {
      const empty =
        side === 'remote'
          ? state.sessionId
            ? '目录为空'
            : state.connecting
              ? '正在建立连接…'
              : '尚未连接主机'
          : '目录为空';
      list.innerHTML = '<div class="pane-empty">' + empty + '</div>';
      return;
    }
    list.innerHTML = data.entries
      .map(
        (e) =>
          '<div class="row' +
          (e.isDir ? ' is-dir' : '') +
          (data.selected === e.path ? ' selected' : '') +
          '" data-side="' +
          side +
          '" data-path="' +
          esc(e.path) +
          '" data-dir="' +
          (e.isDir ? '1' : '0') +
          '" title="' +
          esc(e.path) +
          '">' +
          '<span class="r-icon">' +
          icon(e.isDir ? 'folder' : 'files', 14) +
          '</span>' +
          '<span class="r-name">' +
          esc(e.name) +
          '</span>' +
          '<span class="r-size">' +
          esc(e.isDir ? '—' : formatSize(e.size)) +
          '</span>' +
          '</div>'
      )
      .join('');
  }

  function selectRow(side, path) {
    state[side].selected = path;
    renderPane(side);
  }

  function findEntry(side, path) {
    return (state[side].entries || []).find((e) => e.path === path) || null;
  }

  // ---------------------------------------------------------------- 连接
  function setConnecting(on) {
    state.connecting = Boolean(on);
    const sel = $('sftp-host');
    if (sel) sel.disabled = state.connecting;
    renderPane('remote');
  }

  async function loadHosts() {
    try {
      const data = await api.hosts.list();
      state.hosts = data.hosts || [];
    } catch (err) {
      UI.toast('error', err.message);
    }
    const select = $('sftp-host');
    // 默认不选中任何主机：留一行占位，选择主机即开始连接
    const options = state.hosts
      .map((h) => '<option value="' + esc(h.id) + '">' + esc(h.name || h.host) + '</option>')
      .join('');
    select.innerHTML =
      '<option value="">' + (state.hosts.length ? '选择主机并连接…' : '（没有已保存的主机）') + '</option>' + options;
    select.value = '';
  }

  async function connect(hostId) {
    const id = String(hostId || '');
    if (!id) return;
    const host = state.hosts.find((h) => h.id === id) || null;
    const label = host ? host.name || host.host : '主机';
    if (state.connecting) return;
    if (state.sessionId) await disconnect();
    // disconnect() 会把下拉框复位成占位项，这里立刻回填用户刚选中的主机
    const sel = $('sftp-host');
    if (sel) sel.value = id;
    setConnecting(true);
    $('sftp-sub').textContent = '正在连接 ' + label;
    setStatus('正在建立连接 ' + label + '…');
    try {
      const res = await api.ssh.connect({ hostId: id });
      state.sessionId = res.sessionId;
      state.hostName = res.hostName || label;
      $('sftp-sub').textContent = '已连接 ' + state.hostName;
      $('sftp-disconnect').classList.remove('hidden');
      setStatus('已连接 ' + state.hostName + ' · 正在读取目录…');
      setConnecting(false);
      const home = await api.sftp.home(state.sessionId);
      await loadRemote(home || '/');
      setStatus('已连接 ' + state.hostName + ' · ' + (state.remote.path || '/'));
    } catch (err) {
      setConnecting(false);
      $('sftp-sub').textContent = '选择主机并连接';
      $('sftp-disconnect').classList.add('hidden');
      setStatus('连接失败：' + err.message);
      UI.toast('error', '连接失败：' + err.message);
      $('sftp-host').value = '';
    }
  }

  /** 关闭窗口：先断开本窗口建立的会话，避免占用服务器连接 */
  function closeWindow() {
    if (state.sessionId) api.ssh.disconnect(state.sessionId).catch(() => {});
    api.app.closeSelf();
  }

  async function disconnect() {
    if (state.sessionId) {
      api.ssh.disconnect(state.sessionId).catch(() => {});
    }
    state.sessionId = '';
    state.hostName = '';
    state.remote = { path: '', parent: '', entries: [], selected: null };
    renderPane('remote');
    $('remote-path').value = '';
    $('sftp-disconnect').classList.add('hidden');
    $('sftp-sub').textContent = '选择主机并连接';
    const sel = $('sftp-host');
    if (sel) sel.value = '';
    setStatus('未连接');
  }

  // ---------------------------------------------------------------- 传输
  function pushQueue(item) {
    state.queue.unshift(item);
    if (state.queue.length > 60) state.queue.length = 60;
    $('queue-count').textContent = String(state.queue.filter((q) => q.status !== 'done').length);
    renderQueue();
  }

  function renderQueue() {
    const box = $('sftp-queue');
    if (!box) return;
    box.innerHTML =
      state.queue
        .map(
          (q) =>
            '<div class="q-item ' +
            (q.status || '') +
            '"><span class="q-name">' +
            (q.direction === 'upload' ? '↑ ' : '↓ ') +
            esc(q.name) +
            '</span><span class="q-bar"><i style="width:' +
            Math.max(2, Math.min(100, Number(q.percent) || 0)) +
            '%"></i></span><span class="q-pct">' +
            Math.round(Number(q.percent) || 0) +
            '%</span></div>'
        )
        .join('') || '<div class="pane-empty">暂无传输任务</div>';
  }

  async function uploadSelected() {
    if (!state.sessionId) {
      UI.toast('warn', '请先连接主机');
      return;
    }
    const sel = state.local.selected;
    const local = state.local;
    const files = sel ? [sel] : [];
    if (!files.length) {
      UI.toast('warn', '请先在左侧选中要上传的文件');
      return;
    }
    const target = state.remote.path || '/';
    try {
      setStatus('正在上传到 ' + target + ' …');
      const res = await api.sftp.upload(state.sessionId, target, files);
      if (res && !res.canceled) {
        UI.toast('ok', '已上传 ' + (res.files || []).length + ' 个文件到 ' + target);
        await loadRemote(target);
      }
      setStatus('已连接 ' + state.hostName);
    } catch (err) {
      UI.toast('error', '上传失败：' + err.message);
      setStatus('上传失败：' + err.message);
    }
  }

  async function downloadSelected() {
    if (!state.sessionId) {
      UI.toast('warn', '请先连接主机');
      return;
    }
    const sel = state.remote.selected;
    const entry = sel ? findEntry('remote', sel) : null;
    if (!entry || entry.isDir) {
      UI.toast('warn', '请先在右侧选中一个文件');
      return;
    }
    try {
      const res = await api.sftp.download(state.sessionId, entry.path);
      if (res && !res.canceled) {
        UI.toast('ok', '已下载到 ' + res.path);
        await loadLocal(state.local.path);
      }
    } catch (err) {
      UI.toast('error', '下载失败：' + err.message);
    }
  }

  async function remoteMkdir() {
    if (!state.sessionId) return;
    const name = await UI.promptDialog({ title: '新建文件夹', label: '名称', message: '将在 ' + state.remote.path + ' 下创建' });
    if (!name) return;
    try {
      await api.sftp.mkdir(state.sessionId, joinRemote(state.remote.path, name));
      await loadRemote(state.remote.path);
      UI.toast('ok', '已创建');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function remoteRename() {
    const entry = state.remote.selected ? findEntry('remote', state.remote.selected) : null;
    if (!entry) {
      UI.toast('warn', '请先选中要重命名的项目');
      return;
    }
    const next = await UI.promptDialog({ title: '重命名', label: '新名称', value: entry.name });
    if (!next || next === entry.name) return;
    try {
      await api.sftp.rename(state.sessionId, entry.path, joinRemote(state.remote.path, next));
      await loadRemote(state.remote.path);
      UI.toast('ok', '已重命名');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function remoteChmod() {
    const entry = state.remote.selected ? findEntry('remote', state.remote.selected) : null;
    if (!entry) {
      UI.toast('warn', '请先选中要改权限的项目');
      return;
    }
    const mode = await UI.chmodDialog({ name: entry.name, current: entry.mode || '644' });
    if (!mode) return;
    try {
      await api.sftp.chmod(state.sessionId, entry.path, mode);
      await loadRemote(state.remote.path);
      UI.toast('ok', '权限已改为 ' + mode);
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function remoteDelete() {
    const entry = state.remote.selected ? findEntry('remote', state.remote.selected) : null;
    if (!entry) {
      UI.toast('warn', '请先选中要删除的项目');
      return;
    }
    const ok = await UI.confirmDialog({
      title: '删除',
      message: '确定删除远端 ' + entry.path + ' 吗？该操作不可恢复。',
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.sftp.remove(state.sessionId, entry.path);
      await loadRemote(state.remote.path);
      UI.toast('ok', '已删除');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  // ---------------------------------------------------------------- 事件
  function bind() {
    $('sftp-min').addEventListener('click', () => api.app.minimizeSelf());
    $('sftp-close').addEventListener('click', closeWindow);
    $('sftp-host').addEventListener('change', (e) => connect(e.target.value));
    $('sftp-disconnect').addEventListener('click', disconnect);

    $('local-up').addEventListener('click', () => state.local.parent && loadLocal(state.local.parent));
    $('local-refresh').addEventListener('click', () => loadLocal(state.local.path || '.'));
    $('remote-up').addEventListener('click', () => state.remote.path && loadRemote(state.remote.parent || '/'));
    $('remote-refresh').addEventListener('click', () => state.sessionId && loadRemote(state.remote.path));

    $('local-path').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') loadLocal($('local-path').value.trim() || '.');
    });
    $('remote-path').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !state.sessionId) return;
      loadRemote($('remote-path').value.trim() || '/');
    });

    for (const side of ['local', 'remote']) {
      $(side + '-list').addEventListener('click', (e) => {
        const row = e.target.closest('.row');
        if (!row) return;
        selectRow(side, row.dataset.path);
      });
      $(side + '-list').addEventListener('dblclick', (e) => {
        const row = e.target.closest('.row');
        if (!row) return;
        if (row.dataset.dir === '1') {
          if (side === 'local') loadLocal(row.dataset.path);
          else if (state.sessionId) loadRemote(row.dataset.path);
        } else if (side === 'remote') {
          selectRow('remote', row.dataset.path);
          downloadSelected();
        }
      });
    }

    $('btn-upload').addEventListener('click', uploadSelected);
    $('btn-download').addEventListener('click', downloadSelected);
    $('btn-remote-mkdir').addEventListener('click', remoteMkdir);
    $('btn-remote-rename').addEventListener('click', remoteRename);
    $('btn-remote-chmod').addEventListener('click', remoteChmod);
    $('btn-remote-delete').addEventListener('click', remoteDelete);
    $('queue-toggle').addEventListener('click', () => $('sftp-queue').classList.toggle('hidden'));

    api.ssh.onTransfer((p) => {
      if (!p || (state.sessionId && p.sessionId !== state.sessionId)) return;
      const key = p.sessionId + '|' + p.direction + '|' + p.name;
      const found = state.queue.find((q) => q.key === key && q.status !== 'done');
      if (found) {
        found.percent = p.percent;
        found.status = p.status === 'done' ? 'done' : '';
      } else {
        state.queue.unshift({
          key,
          name: p.name,
          direction: p.direction,
          percent: p.percent,
          status: p.status === 'done' ? 'done' : '',
        });
        if (state.queue.length > 60) state.queue.length = 60;
      }
      $('queue-count').textContent = String(state.queue.filter((q) => q.status !== 'done').length);
      renderQueue();
    });

    api.ssh.onStatus((p) => {
      if (!p || p.sessionId !== state.sessionId) return;
      if (p.status === 'closed' || p.status === 'error') {
        state.sessionId = '';
        $('sftp-disconnect').classList.add('hidden');
        const sel = $('sftp-host');
        if (sel) sel.value = '';
        setStatus(p.status === 'closed' ? '连接已断开' : '连接异常：' + (p.message || ''));
        renderPane('remote');
      }
    });

    if (api.settings.onChanged) {
      api.settings.onChanged((next) => {
        if (!next) return;
        document.documentElement.dataset.theme = next.theme === 'light' ? 'light' : 'dark';
      });
    }
  }

  async function init() {
    await applyTheme();
    bind();
    renderQueue();
    await loadHosts();
    try {
      const home = await api.fs.home();
      await loadLocal(home);
    } catch (err) {
      setStatus('读取本地目录失败：' + err.message);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
