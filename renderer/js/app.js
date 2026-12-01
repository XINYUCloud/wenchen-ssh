'use strict';

(function () {
  const api = window.wenchen;
  const UI = window.UI;
  const icon = window.icon;

  const $ = (id) => document.getElementById(id);
  const esc = UI.escapeHtml;

  const state = {
    info: null,
    settings: null,
    vault: null,
    oauth: null,
    xgorb: null,
    cloud: null,
    hosts: [],
    groups: [],
    meta: {},
    filter: 'all',
    search: '',
    selectedHostId: null,
    tabs: [],
    activeTabId: null,
    sessionToTab: new Map(),
    recentIds: [],
    palette: { items: [], index: 0 },
    cloudBusy: false,
    bulkSelected: new Set(),
    bulkRunning: false,
    updateResult: null,
    updateDownloading: false,
    updateToastKey: '',
    updateToastAt: 0,
    updatePatchFile: '',
    updateFullMode: false,
    patchFailed: false,
    hostForm: { id: null, favorite: false, authType: 'password', jumps: [] },
    panels: null,
    broadcast: { on: false, ids: new Set() },
    split: { mode: 1, ids: [] },
  };

  // ---------------------------------------------------------------- 基础
  function loadRecent() {
    try {
      const raw = localStorage.getItem('wenchen.recent');
      const arr = raw ? JSON.parse(raw) : [];
      state.recentIds = Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : [];
    } catch {
      state.recentIds = [];
    }
  }

  function bumpRecent(hostId) {
    state.recentIds = [hostId, ...state.recentIds.filter((id) => id !== hostId)].slice(0, 9);
    try {
      localStorage.setItem('wenchen.recent', JSON.stringify(state.recentIds));
    } catch {}
  }

  function applySettings(settings) {
    state.settings = settings;
    const root = document.documentElement;
    root.dataset.theme = settings.theme === 'light' ? 'light' : 'dark';
    // 界面全局字体（终端字体单独配置）
    const font = String(((settings.ui || {}).fontFamily) || '').replace(/["\\]/g, '').trim();
    if (font) root.style.setProperty('--font-ui', '"' + font + '", "Segoe UI", "Microsoft YaHei", sans-serif');
    else root.style.removeProperty('--font-ui');

    // 右侧监控面板顶部的阈值提示（点击进入设置）
    const alerts = ((settings.monitor || {}).alerts) || {};
    const hint = $('panel-alert-hint');
    if (hint) {
      const on = settings.monitor && settings.monitor.enabled !== false && alerts.enabled !== false;
      hint.textContent = on
        ? '阈值 ' + (alerts.cpu || 90) + '/' + (alerts.mem || 90) + '/' + (alerts.disk || 85)
        : '告警已关闭';
    }
    // 片段条随「显示片段工具条」开关刷新
    if (document.readyState === 'complete') renderSnippetBar();
  }

  function applyPanelState(initial = false) {
    const ui = (state.settings && state.settings.ui) || {};
    const panel = $('right-panel');
    if (!panel) return;
    panel.classList.toggle('open', ui.rightPanelOpen !== false);
    // 仅在启动时恢复上次的标签页；运行期间由用户点击决定，避免设置回写把面板打回资源监控
    if (initial && state.panels && ui.rightPanelTab) state.panels.show(ui.rightPanelTab, false);
  }

  function setStatus(kind, text) {
    const box = $('sb-status');
    if (!box) return;
    const dot = box.querySelector('.status-dot');
    const label = box.querySelector('span:last-child');
    if (dot) {
      dot.className = 'status-dot';
      if (kind === 'connected') dot.classList.add('on');
      else if (kind === 'connecting') dot.classList.add('connecting');
      else if (kind === 'error') dot.classList.add('error');
    }
    if (label) label.textContent = text;
  }

  function refreshStatusbar() {
    const tab = activeTab();
    const hostBox = $('sb-host');
    if (hostBox) {
      if (tab && tab.status === 'connected') {
        hostBox.classList.remove('hidden');
        hostBox.textContent = tab.username + '@' + tab.host + ':' + tab.port;
      } else {
        hostBox.classList.add('hidden');
        hostBox.textContent = '';
      }
    }
    const vaultBox = $('sb-vault');
    if (vaultBox) {
      const span = vaultBox.querySelector('span');
      if (!state.vault || !state.vault.ready) {
        if (span) span.textContent = '保险库异常';
      } else if (state.vault.locked) {
        if (span) span.textContent = '保险库已锁定';
      } else if (state.vault.mode === 'master') {
        if (span) span.textContent = '主密码加密';
      } else {
        if (span) span.textContent = '本地加密 · DPAPI';
      }
    }
    const cloudBox = $('sb-cloud');
    if (cloudBox) {
      const span = cloudBox.querySelector('span');
      if (span) {
        if (!state.cloud || !state.cloud.loggedIn) span.textContent = '云端未连接';
        else span.textContent = '云端已连接 · v' + (state.cloud.version || 0);
      }
    }
    if (state.info && $('sb-version')) $('sb-version').textContent = 'v' + state.info.version;
  }

  function securityText() {
    if (!state.vault || !state.vault.ready) return '本地保险库不可用';
    if (state.vault.locked) return '保险库已锁定 · 输入主密码';
    if (state.vault.insecureKey) return '系统凭据不可用 · 降级存储';
    if (state.vault.mode === 'master') return '主密码 + AES-256-GCM';
    return '本地加密 · DPAPI + AES-256-GCM';
  }

  function updateSecurityCard() {
    const text = $('security-text');
    if (text) text.textContent = securityText();
    const mini = $('cloud-mini-text');
    if (mini) {
      const account = currentAccount();
      if (!account) mini.textContent = '未登录账号';
      else mini.textContent = '云端已连接 · ' + (state.cloud ? state.cloud.version || 0 : 0);
    }
    const cloudDot = $('cloud-dot');
    if (cloudDot) cloudDot.classList.toggle('hidden', true);
  }

  // ---------------------------------------------------------------- 启动
  async function init() {
    loadRecent();
    bindGlobal();
    bindWindow();
    bindSidebar();
    bindHostForm();
    bindPalette();
    bindCloud();
    bindUpdate();
    bindBulk();
    bindLock();
    bindQuickConnect();

    if (api.app.onConnectRequest) {
      api.app.onConnectRequest(async (payload) => {
        const hostId = payload && payload.hostId;
        if (!hostId) return;
        const requestId = payload.requestId || '';
        const result = await connectHost(hostId);
        if (!requestId) return;
        let sessionId = (result && result.sessionId) || '';
        const hostName = (result && result.hostName) || '';
        // 已存在标签正在重连时 connectHost 拿不到 sessionId，短时间内等它连上
        if (!sessionId) {
          const started = Date.now();
          while (Date.now() - started < 20000) {
            await new Promise((r) => setTimeout(r, 400));
            const tab = state.tabs.find((t) => t.hostId === hostId && t.status === 'connected' && t.sessionId);
            if (tab) {
              sessionId = tab.sessionId;
              break;
            }
          }
        }
        try {
          await api.ai.reportSession({
            requestId,
            sessionId,
            hostName,
            error: sessionId ? '' : '连接未完成，请先在应用里手动连接该主机',
          });
        } catch {}
      });
    }

    // 从托盘/迷你窗口唤回主窗口时重新适配终端尺寸
    window.addEventListener('focus', () => {
      for (const tab of state.tabs) {
        if (tab.view) {
          try {
            tab.view.fit();
          } catch {}
        }
      }
    });

    // 迷你窗口退出终端后，主窗口重新接管 PTY 尺寸
    if (api.app.onRefit) {
      api.app.onRefit(() => {
        for (const tab of state.tabs) {
          if (tab.view) {
            try {
              tab.view.fit();
            } catch {}
          }
        }
      });
    }

    state.panels = new window.PanelController({
      getActiveTab: () => activeTab(),
      getSettings: () => state.settings,
      sendToTerminal,
      runSnippet: (snippet) => runSnippet(snippet),
      savePanelState: (patch) => {
        if (!state.settings) return;
        state.settings.ui = { ...(state.settings.ui || {}), ...patch };
        api.settings.set({ ui: { ...(state.settings.ui || {}) } }).catch(() => {});
      },
      closePanel: () => {
        $('right-panel').classList.remove('open');
        state.settings.ui = { ...(state.settings.ui || {}), rightPanelOpen: false };
        api.settings.set({ ui: { ...(state.settings.ui || {}) } }).catch(() => {});
      },
    });
    state.panels.init();

    subscribeEvents();

    try {
      state.info = await api.app.info();
    } catch {}

    try {
      applySettings(await api.settings.get());
    } catch {}

    applyPanelState(true);

    try {
      state.vault = await api.vault.status();
    } catch (err) {
      state.vault = { ready: false, locked: false, mode: 'key' };
      UI.toast('error', '保险库初始化失败：' + err.message);
    }

    refreshStatusbar();
    updateSecurityCard();

    if (!state.vault || !state.vault.ready) {
      showLockScreen('本地保险库不可用。请检查应用数据目录的读写权限后重启应用。', true);
      return;
    }

    if (state.vault.locked) {
      showLockScreen();
    } else {
      await loadWorkspace();
    }

    await refreshAuth();
    await refreshCloud();
  }

  async function loadWorkspace() {
    await loadHosts();
    renderSidebar();
    refreshStatusbar();
    await renderSnippetBar();
    // 恢复上次的会话标签（设置项 ui.restoreTabs=false 可关闭）
    await restoreTabs();
  }

  function bindQuickConnect() {
    const box = $('quick-connect');
    if (!box) return;
    const input = $('qc-input');
    box.addEventListener('mousedown', (e) => {
      if (e.target === box) closeQuickConnect();
    });
    input.addEventListener('input', () => renderQuick());
    input.addEventListener('keydown', (e) => {
      const items = Array.from(document.querySelectorAll('#qc-list .qc-item'));
      const active = document.querySelector('#qc-list .qc-item.active');
      if (e.key === 'Escape') {
        e.preventDefault();
        closeQuickConnect();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!items.length) return;
        const idx = Math.max(0, items.indexOf(active));
        const next = e.key === 'ArrowDown' ? Math.min(items.length - 1, idx + 1) : Math.max(0, idx - 1);
        items.forEach((el, i) => el.classList.toggle('active', i === next));
        items[next].scrollIntoView({ block: 'nearest' });
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const target = active || items[0];
        if (target) target.click();
      }
    });
  }

  async function loadHosts() {
    try {
      const data = await api.hosts.list();
      state.hosts = data.hosts || [];
      state.groups = data.groups || [];
      state.meta = data.meta || {};
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function refreshAuth() {
    try {
      state.oauth = await api.oauth.me();
    } catch {
      state.oauth = { loggedIn: false, user: null, avatar: '' };
    }
    try {
      state.xgorb = await api.xgorb.me();
    } catch {
      state.xgorb = { loggedIn: false, user: null, avatar: '' };
    }
    renderAvatar();
    updateSecurityCard();
  }

  /** 当前登录的账号（文谶与 X-GORB 互斥） */
  function currentAccount() {
    if (state.oauth && state.oauth.loggedIn) return state.oauth;
    if (state.xgorb && state.xgorb.loggedIn) return state.xgorb;
    return null;
  }

  async function refreshCloud() {
    try {
      state.cloud = await api.cloud.status();
    } catch {
      state.cloud = null;
    }
    updateSecurityCard();
    refreshStatusbar();
    if ($('modal-cloud').classList.contains('show')) renderCloud();
  }

  function renderAvatar() {
    const box = $('avatar');
    if (!box) return;
    const fallback = $('avatar-fallback');
    const existing = box.querySelector('img');
    const account = currentAccount();
    const loggedIn = Boolean(account);
    const avatar = loggedIn ? account.avatar : '';
    if (avatar) {
      if (existing) existing.src = avatar;
      else {
        const img = document.createElement('img');
        img.src = avatar;
        img.alt = '头像';
        img.onerror = () => img.remove();
        box.insertBefore(img, fallback);
      }
      if (fallback) fallback.style.display = 'none';
      box.dataset.tip = loggedIn ? ((account.user && account.user.name) || '账户') + ' · 设置' : '账户与设置';
    } else {
      if (existing) existing.remove();
      if (fallback) {
        fallback.style.display = '';
        fallback.textContent = UI.initials(loggedIn ? account.user && account.user.name : '文');
      }
      box.dataset.tip = loggedIn ? ((account.user && account.user.name) || '账户') + ' · 设置' : '账户与设置';
    }
  }

  // ---------------------------------------------------------------- 全局事件
  function subscribeEvents() {
    api.ssh.onData((payload) => {
      const tab = state.sessionToTab.get(payload.sessionId);
      if (tab && tab.view) tab.view.write(payload.data);
    });

    api.ssh.onStatus((payload) => {
      const tab = tabBySession(payload.sessionId);
      if (!tab) return;
      if (payload.status === 'closed' || payload.status === 'error') {
        tab.status = payload.status === 'error' ? 'error' : 'closed';
        if (tab.view) {
          const reason = payload.message || (payload.status === 'error' ? '连接异常' : '连接已断开');
          tab.view.write('\r\n\x1b[90m[' + reason + ']\x1b[0m\r\n');
        }
        if (state.panels) state.panels.clearSession(payload.sessionId);
        state.sessionToTab.delete(payload.sessionId);
        tab.sessionId = null;
        updateTab(tab);
        if (tab.id === state.activeTabId) notifyActiveSession(tab);
        if (tab.id === state.activeTabId) setStatus(tab.status === 'error' ? 'error' : 'idle', tab.status === 'error' ? '连接异常' : '已断开');
        refreshSidebarRow(tab.hostId);
        maybeReconnect(tab);
      }
    });

    if (api.ssh.onMonitor && state.panels) {
      api.ssh.onMonitor((payload) => state.panels.onMonitor(payload));
    }
    if (api.ssh.onTransfer) {
      api.ssh.onTransfer((payload) => state.panels && state.panels.onTransfer && state.panels.onTransfer(payload));
    }
    if (api.ssh.onBulkProgress) {
      api.ssh.onBulkProgress((payload) => onBulkProgress(payload));
    }

    api.settings.onChanged((next) => {
      applySettings(next);
      applyPanelState();
      state.tabs.forEach((tab) => {
        if (tab.view) tab.view.updateSettings(next);
      });
    });

    api.vault.onChanged((status) => {
      state.vault = status;
      refreshStatusbar();
      updateSecurityCard();
      if (status.locked) {
        showLockScreen();
      } else {
        hideLockScreen();
        loadWorkspace();
      }
    });

    api.hosts.onChanged(() => {
      if (state.vault && !state.vault.locked) {
        loadHosts().then(() => {
          // 主机被删除后，对应的连接标签一并关闭，避免留下无法重连的会话
          const alive = new Set(state.hosts.map((h) => h.id));
          state.tabs.filter((t) => !alive.has(t.hostId)).forEach((t) => closeTab(t.id));
          renderSidebar();
          refreshStatusbar();
        });
      }
    });

    api.oauth.onChanged((payload) => {
      if (payload && payload.loggedIn !== undefined) state.oauth = payload;
      else refreshAuth();
      renderAvatar();
      updateSecurityCard();
      refreshCloud();
    });

    api.xgorb.onChanged(() => {
      refreshAuth();
      refreshCloud();
    });

    api.cloud.onEvent((payload) => {
      if (payload && payload.message) {
        UI.toast(payload.level || 'info', payload.message);
      }
      refreshCloud().then(renderCloud);
    });

    // 广播结果只作展示；提示由下方指纹守卫去重，避免与 IPC 返回重复弹两次
    api.update.onResult((result) => {
      onUpdateResult(result, false);
    });

    // 补丁应用失败（辅助进程写入 fail 标记）：提示并引导使用完整安装包
    if (api.update.onPatchFailed) {
      api.update.onPatchFailed((payload) => {
        const reason = (payload && payload.reason) || '';
        const perm = Boolean(payload && payload.permission);
        UI.toast(
          'error',
          (perm ? '补丁更新需要管理员权限' : '补丁更新未完成') +
            (reason ? '：' + String(reason).slice(0, 90) : '') +
            '，请改用完整安装包更新'
        );
        openUpdateModal(true);
        state.patchFailed = true; // openUpdateModal 会重置，重新置位以在检查结果中抑制补丁按钮
      });
    }

    // 补丁下载完成、应用即将自动退出重启
    if (api.update.onApplying) {
      api.update.onApplying((payload) => {
        const v = (payload && payload.version) || '';
        const msg = '补丁已下载完成，正在重启应用完成更新' + (v ? '（v' + v + '）' : '') + '…';
        const box = $('update-message');
        if (box) {
          box.style.color = '';
          box.textContent = msg;
        }
        $('update-open').classList.add('hidden');
        $('update-full').classList.add('hidden');
        UI.toast('info', msg, 6000);
      });
    }

    // 补丁应用成功并已重启：确认版本确实变了
    if (api.update.onPatched) {
      api.update.onPatched((payload) => {
        const v = (payload && payload.version) || '';
        UI.toast('ok', v ? '已更新到 v' + v : '补丁更新已完成');
      });
    }

    api.app.onToast((payload) => {
      if (payload && payload.message) UI.toast(payload.level || 'info', payload.message);
    });
  }

  function bindGlobal() {
    document.addEventListener('click', (e) => {
      const closer = e.target.closest('[data-close]');
      if (closer) UI.closeModal(closer.dataset.close);
      const settingsBtn = e.target.closest('[data-open-settings]');
      if (settingsBtn) api.app.openSettings(settingsBtn.dataset.openSettings).catch(() => {});
    });

    document.addEventListener('keydown', (e) => {
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openPalette();
        return;
      }
      if (ctrl && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        openQuickConnect();
        return;
      }
      if (ctrl && e.altKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        openLocalTab('powershell');
        return;
      }
      if (ctrl && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        openHostModal(null);
        return;
      }
      if (ctrl && !e.shiftKey && e.key.toLowerCase() === 'w') {
        e.preventDefault();
        if (state.activeTabId) closeTab(state.activeTabId);
        return;
      }
      if (ctrl && e.key === 'Tab') {
        e.preventDefault();
        cycleTab(e.shiftKey ? -1 : 1);
        return;
      }
      if (ctrl && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        const tab = activeTab();
        if (tab && tab.view) tab.view.openFind();
        return;
      }
      if (e.key === 'F5' && !e.ctrlKey) {
        e.preventDefault();
        const tab = activeTab();
        if (tab && tab.hostId) reconnectTab(tab);
        return;
      }
      if (e.key === 'Escape') {
        UI.closeAllModals();
      }
    });
  }

  function bindWindow() {
    $('win-min').addEventListener('click', () => api.app.minimize());
    $('win-max').addEventListener('click', () => api.app.toggleMaximize());
    $('win-close').addEventListener('click', () => api.app.close());
    $('avatar').addEventListener('click', () => api.app.openSettings('account').catch(() => {}));
    $('btn-cloud').addEventListener('click', openCloudModal);
    const miniBtn = $('btn-mini');
    if (miniBtn) miniBtn.addEventListener('click', () => api.app.openMini().catch(() => {}));
    const panelsBtn = $('btn-panels');
    if (panelsBtn) panelsBtn.addEventListener('click', () => api.app.openPanel().catch(() => {}));
    $('btn-update').addEventListener('click', () => openUpdateModal(true));
    $('btn-panel-toggle').addEventListener('click', () => {
      const panel = $('right-panel');
      const open = !panel.classList.contains('open');
      panel.classList.toggle('open', open);
      state.settings.ui = { ...(state.settings.ui || {}), rightPanelOpen: open };
      api.settings.set({ ui: { ...(state.settings.ui || {}) } }).catch(() => {});
      if (open && state.panels) state.panels.refresh();
    });
    const alertHint = $('panel-alert-hint');
    if (alertHint) alertHint.addEventListener('click', () => api.app.openSettings('connection').catch(() => {}));
    const sftpBtn = $('btn-sftp');
    if (sftpBtn) sftpBtn.addEventListener('click', () => api.app.openSftp().catch(() => {}));
    const ftpBtn = $('btn-ftp');
    if (ftpBtn) ftpBtn.addEventListener('click', () => api.app.openFtp().catch(() => {}));
    const aiBtn = $('btn-ai');
    if (aiBtn) {
      aiBtn.addEventListener('click', async () => {
        try {
          await api.app.openAi();
        } catch (err) {
          // 未配置时直接带用户去 AI 设置页
          if (/设置/.test(err.message || '')) {
            UI.toast('info', '请先配置 AI 提供商与模型');
            api.app.openSettings('ai').catch(() => {});
          } else {
            UI.toast('error', err.message);
          }
        }
      });
    }
    const broadcastBtn = $('btn-broadcast');
    if (broadcastBtn) broadcastBtn.addEventListener('click', () => setBroadcast(!state.broadcast.on));
    bindSplit();
    updateBroadcastUI();
  }

  // ---------------------------------------------------------------- 侧栏
  function bindSidebar() {
    $('btn-new-host').addEventListener('click', () => openHostModal(null));
    $('tab-new').addEventListener('click', () => openHostModal(null));
    $('btn-new-group').addEventListener('click', createGroup);
    $('btn-import-ssh').addEventListener('click', importSshConfig);

    $('host-search').addEventListener('input', (e) => {
      state.search = e.target.value.trim();
      renderSidebar();
    });

    $('host-list').addEventListener('click', (e) => {
      const add = e.target.closest('[data-gadd]');
      if (add) {
        e.stopPropagation();
        openHostModal(null, add.dataset.gadd);
        return;
      }
      const head = e.target.closest('.group-head');
      if (head && !e.target.closest('button')) {
        toggleGroup(head.dataset.group);
        return;
      }
      const action = e.target.closest('[data-act]');
      if (action) {
        e.stopPropagation();
        const row = action.closest('.host-row');
        const host = state.hosts.find((h) => h.id === row.dataset.id);
        if (!host) return;
        const act = action.dataset.act;
        if (act === 'connect') connectHost(host.id);
        else if (act === 'edit') openHostModal(host);
        else if (act === 'more') showHostMenu(host, e.clientX, e.clientY);
        return;
      }
      const row = e.target.closest('.host-row');
      if (row) {
        state.selectedHostId = row.dataset.id;
        document.querySelectorAll('.host-row').forEach((r) => r.classList.toggle('selected', r === row));
      }
    });

    $('host-list').addEventListener('dblclick', (e) => {
      const row = e.target.closest('.host-row');
      if (!row) return;
      connectHost(row.dataset.id);
    });

    $('host-list').addEventListener('contextmenu', (e) => {
      const head = e.target.closest('.group-head');
      if (head) {
        e.preventDefault();
        showGroupMenu(state.groups.find((g) => g.id === head.dataset.group), e.clientX, e.clientY);
        return;
      }
      const row = e.target.closest('.host-row');
      if (!row) return;
      e.preventDefault();
      const host = state.hosts.find((h) => h.id === row.dataset.id);
      if (host) showHostMenu(host, e.clientX, e.clientY);
    });
  }

  function visibleHosts() {
    let list = state.hosts.slice();
    if (state.filter === 'favorite') list = list.filter((h) => h.favorite);
    else if (state.filter === 'recent') {
      list = state.recentIds.map((id) => state.hosts.find((h) => h.id === id)).filter(Boolean);
    } else if (state.filter === 'connected') {
      const ids = new Set(state.tabs.filter((t) => t.status === 'connected').map((t) => t.hostId));
      list = list.filter((h) => ids.has(h.id));
    }
    const q = state.search.toLowerCase();
    if (q) {
      list = list.filter((h) => {
        const hay = [h.name, h.host, h.username, h.note, (h.tags || []).join(' ')].join(' ').toLowerCase();
        return hay.includes(q);
      });
    }
    return list;
  }

  function hostRowHtml(host) {
    const connected = state.tabs.some((t) => t.hostId === host.id && t.status === 'connected');
    const star = host.favorite ? '<span class="star">' + icon('star', 11) + '</span>' : '';
    return (
      '<div class="host-row ' + (connected ? 'connected' : '') + ' ' + (state.selectedHostId === host.id ? 'selected' : '') + '" data-id="' + esc(host.id) + '">' +
      '<div class="host-icon">' + icon('server', 15) + '<span class="status-dot ' + (connected ? 'on' : '') + '"></span></div>' +
      '<div class="host-info">' +
      '<div class="host-name">' + star + esc(host.name || host.host) + '</div>' +
      '<div class="host-sub">' + esc(host.username || '') + '@' + esc(host.host) + ':' + esc(host.port) + '</div>' +
      '</div>' +
      '<div class="host-actions">' +
      '<button data-act="connect" title="连接">' + icon('play', 12) + '</button>' +
      '<button data-act="edit" title="编辑">' + icon('edit', 12) + '</button>' +
      '<button data-act="more" title="更多">' + icon('more', 13) + '</button>' +
      '</div>' +
      '</div>'
    );
  }

  function renderSidebar() {
    const listBox = $('host-list');
    if (!listBox) return;
    const visible = visibleHosts();
    const parts = [];

    const renderGroup = (group, depth) => {
      const children = state.groups.filter((g) => (g.parentId || null) === group.id);
      const hosts = visible.filter((h) => h.groupId === group.id);
      const collapsed = Boolean(group.collapsed);
      if (!hosts.length && !children.length && state.search) return;
      parts.push(
        '<div class="group-head' + (collapsed ? ' collapsed' : '') + '" data-group="' + esc(group.id) + '" style="padding-left:' + (10 + depth * 12) + 'px">' +
          '<span class="chev">' + icon('chevronDown', 12) + '</span>' +
          '<span class="g-name">' + esc(group.name) + '</span>' +
          '<span class="g-count">' + hosts.length + '</span>' +
          '<button class="g-add" data-gadd="' + esc(group.id) + '" title="添加主机">' + icon('plus', 12) + '</button>' +
        '</div>'
      );
      if (!collapsed) {
        parts.push(hosts.map(hostRowHtml).join(''));
        children.forEach((child) => renderGroup(child, depth + 1));
      }
    };

    state.groups.filter((g) => !g.parentId).forEach((g) => renderGroup(g, 0));

    const ungrouped = visible.filter((h) => !h.groupId || !state.groups.some((g) => g.id === h.groupId));
    if (ungrouped.length) {
      if (state.groups.length) {
        parts.push('<div class="group-head static"><span class="g-name">未分组</span><span class="g-count">' + ungrouped.length + '</span></div>');
      }
      parts.push(ungrouped.map(hostRowHtml).join(''));
    }

    const orphanGroups = state.groups.filter((g) => g.parentId && !state.groups.some((p) => p.id === g.parentId));
    orphanGroups.forEach((g) => renderGroup(g, 0));

    if (!visible.length && !state.groups.length) {
      parts.push('<div class="panel-empty" style="padding:34px 12px">还没有主机。<br/>点击右上角 + 新建，或导入 SSH 配置。</div>');
    } else if (!visible.length) {
      parts.push('<div class="panel-empty" style="padding:34px 12px">没有匹配的主机。</div>');
    }

    listBox.innerHTML = parts.join('');
  }

  function refreshSidebarRow(hostId) {
    const row = document.querySelector('.host-row[data-id="' + hostId + '"]');
    if (!row) {
      renderSidebar();
      return;
    }
    const connected = state.tabs.some((t) => t.hostId === hostId && t.status === 'connected');
    row.classList.toggle('connected', connected);
    const dot = row.querySelector('.status-dot');
    if (dot) dot.classList.toggle('on', connected);
  }

  function showHostMenu(host, x, y) {
    const tab = state.tabs.find((t) => t.hostId === host.id);
    const connected = tab && tab.status === 'connected';
    UI.contextMenu(x, y, [
      { label: '打开连接', icon: 'play', action: () => connectHost(host.id) },
      { label: '编辑主机', icon: 'edit', action: () => openHostModal(host) },
      { label: '复制主机', icon: 'copy', action: () => duplicateHost(host) },
      { label: '在新标签打开', icon: 'external', action: () => connectHost(host.id, { forceNew: true }) },
      { label: '复制地址', icon: 'link', action: () => UI.copyText(host.username + '@' + host.host + ':' + host.port) },
      connected ? { label: '关闭连接', icon: 'power', action: () => closeTab(tab.id) } : null,
      { sep: true },
      { label: '删除主机', icon: 'trash', danger: true, action: () => removeHost(host) },
    ]);
  }

  function showGroupMenu(group, x, y) {
    if (!group) return;
    UI.contextMenu(x, y, [
      { label: '新建主机到此分组', icon: 'plus', action: () => openHostModal(null, group.id) },
      { label: '重命名分组', icon: 'edit', action: () => renameGroup(group) },
      { sep: true },
      { label: '删除分组', icon: 'trash', danger: true, action: () => removeGroup(group) },
    ]);
  }

  async function createGroup() {
    const name = await UI.promptDialog({ title: '新建分组', label: '分组名称', placeholder: '生产环境', validate: (v) => (v.trim() ? '' : '请输入分组名称') });
    if (!name) return;
    try {
      await api.groups.save({ name: name.trim() });
      await loadHosts();
      renderSidebar();
      UI.toast('ok', '分组已创建');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function renameGroup(group) {
    const name = await UI.promptDialog({ title: '重命名分组', label: '分组名称', value: group.name });
    if (!name) return;
    try {
      await api.groups.save({ id: group.id, name: name.trim() });
      await loadHosts();
      renderSidebar();
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function removeGroup(group) {
    const ok = await UI.confirmDialog({
      title: '删除分组',
      message: '删除「' + group.name + '」后，组内主机将移动到未分组。',
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.groups.remove(group.id);
      await loadHosts();
      renderSidebar();
      UI.toast('ok', '分组已删除');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function toggleGroup(groupId) {
    const group = state.groups.find((g) => g.id === groupId);
    if (!group) return;
    group.collapsed = !group.collapsed;
    renderSidebar();
    api.groups.save({ id: group.id, collapsed: group.collapsed }).catch(() => {});
  }

  async function duplicateHost(host) {
    try {
      await api.hosts.duplicate(host.id);
      await loadHosts();
      renderSidebar();
      UI.toast('ok', '已复制主机');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function removeHost(host) {
    const ok = await UI.confirmDialog({
      title: '删除主机',
      message: '确定删除「' + (host.name || host.host) + '」？该操作会从本地加密保险库中移除所有凭据。',
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.hosts.remove(host.id);
      await loadHosts();
      renderSidebar();
      UI.toast('ok', '主机已删除');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function importSshConfig() {
    try {
      const result = await api.data.importSshConfig();
      await loadHosts();
      renderSidebar();
      const count = (result && (result.imported || result.count || 0)) || 0;
      UI.toast('ok', count ? '已导入 ' + count + ' 台主机' : '导入完成');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  // ---------------------------------------------------------------- 主机表单
  function bindHostForm() {
    document.querySelectorAll('#host-form-tabs .form-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#host-form-tabs .form-tab').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.form-section').forEach((s) => s.classList.toggle('active', s.dataset.fsection === btn.dataset.ftab));
      });
    });

    document.querySelectorAll('#auth-options .auth-option').forEach((btn) => {
      btn.addEventListener('click', () => setAuthType(btn.dataset.auth));
    });

    $('hf-favorite-row').addEventListener('click', (e) => {
      e.preventDefault();
      $('hf-favorite-row').classList.toggle('checked');
    });

    $('hf-toggle-password').addEventListener('click', () => {
      const input = $('hf-password');
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      $('hf-toggle-password').textContent = show ? '隐藏' : '显示';
    });

    $('hf-browse-key').addEventListener('click', async () => {
      try {
        const picked = await api.app.pickFile({ title: '选择私钥文件' });
        if (picked) $('hf-keypath').value = picked;
      } catch (err) {
        UI.toast('error', err.message);
      }
    });

    $('hf-jump-add').addEventListener('click', () => {
      const id = $('hf-jump-select').value;
      if (!id || state.hostForm.jumps.includes(id)) return;
      if (state.hostForm.jumps.length >= 5) {
        UI.toast('warn', '最多 5 跳跳板机');
        return;
      }
      state.hostForm.jumps.push(id);
      renderJumps();
    });

    $('hf-jump-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-jump-remove]');
      if (!btn) return;
      state.hostForm.jumps = state.hostForm.jumps.filter((id) => id !== btn.dataset.jumpRemove);
      renderJumps();
    });

    $('hf-test').addEventListener('click', testHostForm);
    $('hf-save').addEventListener('click', saveHostForm);
  }

  function openHostModal(host, presetGroupId) {
    const editing = Boolean(host);
    const sshDefaults = (state.settings && state.settings.ssh) || {};
    state.hostForm = {
      id: editing ? host.id : null,
      favorite: editing ? Boolean(host.favorite) : false,
      authType: editing ? host.authType || 'password' : 'password',
      jumps: editing ? (host.jumpHostIds || []).slice() : [],
    };

    $('host-modal-title').textContent = editing ? '编辑主机' : '新建主机';
    $('hf-id').value = editing ? host.id : '';
    $('hf-name').value = editing ? host.name || '' : '';
    $('hf-host').value = editing ? host.host || '' : '';
    $('hf-port').value = editing ? host.port || 22 : sshDefaults.defaultPort || 22;
    $('hf-user').value = editing ? host.username || '' : sshDefaults.defaultUser || '';
    $('hf-tags').value = editing ? (host.tags || []).join(', ') : '';
    $('hf-note').value = editing ? host.note || '' : '';
    $('hf-password').value = '';
    $('hf-password').type = 'password';
    $('hf-toggle-password').textContent = '显示';
    $('hf-keypath').value = editing ? host.privateKeyPath || '' : '';
    $('hf-privatekey').value = '';
    $('hf-passphrase').value = '';
    $('hf-startup').value = editing ? host.startupCommand || '' : '';
    $('hf-timeout').value = editing ? host.readyTimeout || (sshDefaults.readyTimeout || 20000) : (sshDefaults.readyTimeout || 20000);
    const keepAliveDefault = sshDefaults.keepaliveInterval != null ? sshDefaults.keepaliveInterval : 30000;
    $('hf-keepalive').value = editing && host.keepaliveInterval != null ? host.keepaliveInterval : keepAliveDefault;

    $('hf-favorite-row').classList.toggle('checked', state.hostForm.favorite);

    const groupSelect = $('hf-group');
    groupSelect.innerHTML = '<option value="">未分组</option>' + state.groups.map((g) => '<option value="' + esc(g.id) + '">' + esc(g.name) + '</option>').join('');
    if (editing && host.groupId) groupSelect.value = host.groupId;
    else if (presetGroupId) groupSelect.value = presetGroupId;

    const jumpSelect = $('hf-jump-select');
    jumpSelect.innerHTML =
      '<option value="">选择跳板机…</option>' +
      state.hosts
        .filter((h) => !editing || h.id !== host.id)
        .map((h) => '<option value="' + esc(h.id) + '">' + esc(h.name || h.host) + ' · ' + esc(h.username || '') + '@' + esc(h.host) + '</option>')
        .join('');

    const proxy = (editing && host.proxy) || { type: 'none', host: '', port: 1080, username: '', password: '' };
    $('hf-proxy-type').value = proxy.type || 'none';
    $('hf-proxy-host').value = proxy.host || '';
    $('hf-proxy-port').value = proxy.port || 1080;
    $('hf-proxy-user').value = proxy.username || '';
    $('hf-proxy-pass').value = '';

    $('hf-password-hint').textContent = editing && host.hasPassword ? '已保存密码，留空则保持不变。' : '尚未保存密码。';

    setAuthType(state.hostForm.authType);
    renderJumps();

    document.querySelectorAll('#host-form-tabs .form-tab').forEach((b) => b.classList.toggle('active', b.dataset.ftab === 'basic'));
    document.querySelectorAll('.form-section').forEach((s) => s.classList.toggle('active', s.dataset.fsection === 'basic'));

    UI.openModal('modal-host');
    setTimeout(() => $('hf-name').focus(), 80);
  }

  function setAuthType(type) {
    state.hostForm.authType = type;
    document.querySelectorAll('#auth-options .auth-option').forEach((b) => b.classList.toggle('active', b.dataset.auth === type));
    $('auth-password').classList.toggle('hidden', type !== 'password');
    $('auth-key').classList.toggle('hidden', type !== 'key');
    $('auth-agent').classList.toggle('hidden', type !== 'agent');
  }

  function renderJumps() {
    const box = $('hf-jump-list');
    if (!box) return;
    if (!state.hostForm.jumps.length) {
      box.innerHTML = '<span class="hint">未设置跳板机，将直接连接目标主机。</span>';
      return;
    }
    box.innerHTML = state.hostForm.jumps
      .map((id, index) => {
        const host = state.hosts.find((h) => h.id === id);
        const name = host ? host.name || host.host : '已删除主机';
        const sub = host ? (host.username || '') + '@' + host.host : '';
        return (
          '<span class="jump-chip" title="' + esc(sub) + '">' +
          '<b>' + (index + 1) + '</b>' + esc(name) +
          '<button type="button" data-jump-remove="' + esc(id) + '">' + icon('x', 10) + '</button>' +
          '</span>'
        );
      })
      .join('');
  }

  function collectHostPayload(withSecrets) {
    const id = $('hf-id').value || undefined;
    const authType = state.hostForm.authType;
    const payload = {
      id,
      name: $('hf-name').value.trim(),
      host: $('hf-host').value.trim(),
      port: Number($('hf-port').value) || 22,
      username: $('hf-user').value.trim(),
      groupId: $('hf-group').value || null,
      tags: $('hf-tags').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
      note: $('hf-note').value.trim(),
      favorite: $('hf-favorite-row').classList.contains('checked'),
      authType,
      privateKeyPath: $('hf-keypath').value.trim(),
      startupCommand: $('hf-startup').value.trim(),
      readyTimeout: Number($('hf-timeout').value) || 20000,
      keepaliveInterval: Number($('hf-keepalive').value),
      jumpHostIds: state.hostForm.jumps.slice(),
      proxy: {
        type: $('hf-proxy-type').value,
        host: $('hf-proxy-host').value.trim(),
        port: Number($('hf-proxy-port').value) || 1080,
        username: $('hf-proxy-user').value.trim(),
        password: $('hf-proxy-pass').value,
      },
    };
    if (withSecrets) {
      const secrets = {};
      const password = $('hf-password').value;
      const privateKey = $('hf-privatekey').value.trim();
      const passphrase = $('hf-passphrase').value;
      const proxyPassword = $('hf-proxy-pass').value;
      if (password) secrets.password = password;
      if (privateKey) secrets.privateKey = privateKey;
      if (passphrase) secrets.passphrase = passphrase;
      if (proxyPassword) secrets.proxyPassword = proxyPassword;
      if (!id) {
        secrets.password = password;
        secrets.privateKey = privateKey;
        secrets.passphrase = passphrase;
        secrets.proxyPassword = proxyPassword;
      }
      if (Object.keys(secrets).length) payload.secrets = secrets;
    }
    return payload;
  }

  async function testHostForm() {
    const btn = $('hf-test');
    const payload = collectHostPayload(true);
    if (!payload.host) {
      UI.toast('warn', '请先填写主机地址');
      return;
    }
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = '测试中…';
    try {
      const result = await api.ssh.test(payload);
      UI.toast(result.ok ? 'ok' : 'warn', result.message || (result.ok ? '连接成功' : '连接完成但未收到预期输出'));
      $('host-form-tabs').querySelector('[data-ftab="auth"]').click();
      $('hf-password-hint').textContent = '测试结果：' + (result.message || '认证成功');
    } catch (err) {
      UI.toast('error', '连接失败：' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  async function saveHostForm() {
    const payload = collectHostPayload(true);
    if (!payload.host) {
      UI.toast('warn', '请填写主机地址');
      return;
    }
    if (!payload.name) payload.name = payload.host;
    if (!payload.username) {
      UI.toast('warn', '请填写用户名');
      return;
    }
    const btn = $('hf-save');
    btn.disabled = true;
    try {
      await api.hosts.save(payload);
      UI.closeModal('modal-host');
      await loadHosts();
      renderSidebar();
      UI.toast('ok', payload.id ? '主机已更新' : '主机已保存');
    } catch (err) {
      UI.toast('error', err.message);
    } finally {
      btn.disabled = false;
    }
  }

  // ---------------------------------------------------------------- 标签与连接
  function activeTab() {
    return state.tabs.find((t) => t.id === state.activeTabId) || null;
  }

  function tabBySession(sessionId) {
    if (!sessionId) return null;
    return state.sessionToTab.get(sessionId) || state.tabs.find((t) => t.sessionId === sessionId) || null;
  }

  function createTab(host) {
    const tab = {
      id: 'tab_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      hostId: host.id,
      name: host.name || host.host,
      host: host.host,
      port: host.port || 22,
      username: host.username || '',
      status: 'connecting',
      sessionId: null,
      view: null,
      pane: null,
      el: null,
      reconnectAttempts: 0,
      manualClose: false,
    };
    if (host.local) {
      tab.local = true;
      tab.shell = host.shell === 'cmd' ? 'cmd' : 'powershell';
    }
    state.tabs.push(tab);

    const el = document.createElement('div');
    el.className = 'tab';
    el.dataset.id = tab.id;
    el.innerHTML =
      '<input type="checkbox" class="tab-pick" title="加入广播" />' +
      '<span class="status-dot connecting"></span>' +
      '<span class="tab-name">' + esc(tab.name) + '</span>' +
      '<button class="tab-close" title="关闭">' + icon('x', 11) + '</button>';
    $('tabs').insertBefore(el, $('tab-new'));
    tab.el = el;

    const pane = document.createElement('div');
    pane.className = 'term-pane';
    $('terminal-area').appendChild(pane);
    tab.pane = pane;

    el.addEventListener('click', (e) => {
      if (e.target.closest('.tab-close')) {
        closeTab(tab.id);
        return;
      }
      if (e.target.closest('.tab-pick')) {
        // 勾选广播目标，不切换当前标签
        e.stopPropagation();
        toggleBroadcastTarget(tab.id, e.target.checked);
        return;
      }
      selectTab(tab.id);
    });
    el.addEventListener('auxclick', (e) => {
      if (e.button === 1) closeTab(tab.id);
    });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      UI.contextMenu(e.clientX, e.clientY, [
        { label: '重连', icon: 'refresh', action: () => reconnectTab(tab) },
        { label: '复制主机地址', icon: 'copy', action: () => UI.copyText(tab.username + '@' + tab.host + ':' + tab.port) },
        { sep: true },
        { label: '关闭标签', icon: 'x', action: () => closeTab(tab.id) },
        { label: '关闭其他标签', icon: 'columns', action: () => closeOtherTabs(tab.id) },
      ]);
    });

    selectTab(tab.id);
    saveTabState();
    return tab;
  }

  function updateTab(tab) {
    if (!tab.el) return;
    const dot = tab.el.querySelector('.status-dot');
    if (dot) {
      dot.className = 'status-dot';
      if (tab.status === 'connected') dot.classList.add('on');
      else if (tab.status === 'connecting') dot.classList.add('connecting');
      else if (tab.status === 'error') dot.classList.add('error');
    }
    const name = tab.el.querySelector('.tab-name');
    if (name) name.textContent = tab.name;
    tab.el.classList.toggle('error', tab.status === 'error');
    updateEmptyState();
  }

  function updateEmptyState() {
    $('empty-state').classList.toggle('hidden', state.tabs.length > 0);
  }

  function selectTab(tabId) {
    state.activeTabId = tabId;
    state.tabs.forEach((t) => {
      if (t.el) t.el.classList.toggle('active', t.id === tabId);
      if (t.pane) t.pane.classList.toggle('active', t.id === tabId);
    });
    const tab = activeTab();
    if (tab && tab.view) {
      setTimeout(() => {
        try {
          tab.view.fit();
          tab.view.focus();
        } catch {}
      }, 40);
    }
    if (state.panels) state.panels.setActiveTab(tab);
    if (tab && tab.status === 'connected') setStatus('connected', '已连接');
    else if (tab && tab.status === 'connecting') setStatus('connecting', '连接中');
    else if (tab && tab.status === 'error') setStatus('error', '连接失败');
    else setStatus('idle', state.tabs.length ? '就绪' : '就绪');
    refreshStatusbar();
    notifyActiveSession(tab);
    // 布局随主机：切到有保存布局的主机时自动恢复分屏
    if (tab && state.split.mode === 1) {
      const saved = ((state.settings || {}).ui || {}).splitByHost || {};
      if (saved[tab.hostId] && Number(saved[tab.hostId].mode) > 1) restoreSplitForHost(tab.hostId);
    } else if (state.split.mode > 1) {
      applySplitLayout();
    }
    saveTabState();
  }

  /** 把当前标签的会话同步给主进程，迷你窗口据此内嵌终端 */
  function notifyActiveSession(tab) {
    if (!api.session) return;
    if (tab && tab.sessionId) {
      api.session
        .set({ sessionId: tab.sessionId, hostId: tab.hostId, name: tab.name })
        .catch(() => {});
    } else {
      api.session.clear().catch(() => {});
    }
  }

  // ---------------------------------------------------------------- 多会话广播
  let broadcastPending = false;
  let broadcastQueue = [];

  function broadcastTargets() {
    if (!state.broadcast.on) return [];
    return state.tabs.filter((t) => !t.local && state.broadcast.ids.has(t.id) && t.status === 'connected' && t.sessionId);
  }

  function updateBroadcastUI() {
    const btn = $('btn-broadcast');
    const targets = broadcastTargets();
    if (btn) {
      btn.classList.toggle('on', state.broadcast.on);
      btn.textContent = state.broadcast.on ? '广播 ' + targets.length : '广播';
      btn.dataset.tip = state.broadcast.on ? '输入将同步发送到勾选的终端' : '多会话广播输入';
    }
    $('tabs').classList.toggle('broadcast', state.broadcast.on);
    state.tabs.forEach((t) => {
      if (!t.el) return;
      t.el.classList.toggle('picked', state.broadcast.ids.has(t.id));
      const pick = t.el.querySelector('.tab-pick');
      if (pick) pick.checked = state.broadcast.ids.has(t.id);
    });
  }

  function toggleBroadcastTarget(tabId, checked) {
    if (checked) state.broadcast.ids.add(tabId);
    else state.broadcast.ids.delete(tabId);
    updateBroadcastUI();
  }

  async function setBroadcast(on) {
    if (on) {
      const connected = state.tabs.filter((t) => t.status === 'connected');
      if (connected.length < 2) {
        UI.toast('warn', '至少需要两个已连接的终端才能广播');
        return;
      }
      const ok = await UI.confirmDialog({
        title: '开启多会话广播',
        message: '开启后，在任一已勾选的终端里输入的内容会同时发送到全部勾选的终端。执行命令前会再次确认。',
        okText: '开启',
      });
      if (!ok) return;
      state.broadcast.on = true;
      if (!state.broadcast.ids.size) {
        connected.forEach((t) => state.broadcast.ids.add(t.id));
      }
    } else {
      state.broadcast.on = false;
      state.broadcast.ids.clear();
    }
    updateBroadcastUI();
  }

  // ---------------------------------------------------------------- 本地终端 / 高危拦截 / 历史补全
  const TAB_STATE_KEY = 'wenchen.tabs.v1';
  const DANGEROUS_RULES = [
    { re: /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|\/\*|~|\$HOME)(\s|$)/, label: '递归删除根目录或家目录' },
    { re: /\bmkfs(\.[a-z0-9]+)?\b/i, label: '格式化文件系统' },
    { re: /\bdd\b[^\n]*\bof=\/dev\/(sd|nvme|hd|vd)/i, label: '直接写入裸磁盘设备' },
    { re: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, label: 'fork 炸弹' },
    { re: /\b(shutdown|reboot|poweroff|halt)\b/, label: '关机或重启服务器' },
    { re: /(^|\s)init\s+[06](\s|$)/, label: '切换运行级别到关机/重启' },
    { re: /\bchmod\s+-R\s+777\s+\/(\s|$)/, label: '根目录权限全开' },
    { re: /\b(chown|chmod)\s+-R\b[^\n]*\s\/(\s|$)/, label: '递归修改根目录属主/权限' },
    { re: />\s*\/dev\/(sd|nvme|hd|vd)\w*/, label: '重定向写入裸设备' },
    { re: /\buserdel\b[^\n]*-r\b/, label: '删除用户并清空家目录' },
    { re: /\biptables\s+-F\b/, label: '清空防火墙规则' },
    { re: /\b(curl|wget)\b[^\n]*\|\s*(ba|z)?sh\b/, label: '下载后直接执行远程脚本' },
    { re: /\bDROP\s+(DATABASE|TABLE)\b/i, label: '删除数据库或数据表' },
    { re: /\btruncate\s+-s\s*0\b/, label: '清空文件内容' },
  ];

  function matchDangerous(line, customPatterns) {
    const text = String(line || '').trim();
    if (!text) return '';
    for (const rule of DANGEROUS_RULES) {
      if (rule.re.test(text)) return rule.label;
    }
    const extra = String(customPatterns || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const pattern of extra) {
      try {
        if (new RegExp(pattern, 'i').test(text)) return '自定义规则 ' + pattern;
      } catch {}
    }
    return '';
  }

  /** 高危命令拦截：返回 false 表示本次回车先不发送，由这里确认后再补发 */
  function guardDangerous(tab, line) {
    const sec = (state.settings && state.settings.security) || {};
    if (sec.blockDangerous === false) return true;
    const hit = matchDangerous(line, sec.customPatterns);
    if (!hit) return true;
    UI.confirmDialog({
      title: '高危命令确认',
      message: '检测到高危操作：' + hit + '\n\n' + line + '\n\n确定要在当前会话执行吗？',
      okText: '仍然执行',
      danger: true,
    })
      .then((ok) => {
        api.audit.add(ok ? 'danger_command_run' : 'danger_command_block', line.slice(0, 200)).catch(() => {});
        const send = tab.local ? (d) => api.local.write(tab.sessionId, d) : (d) => api.ssh.write(tab.sessionId, d);
        if (ok) send('\r').catch(() => {});
        else {
          send('\u0015').catch(() => {}); // Ctrl+U 清行
          UI.toast('warn', '已取消执行高危命令');
        }
      })
      .catch(() => {});
    return false;
  }

  async function askAiAbout(text) {
    const prompt =
      '请解释下面这段终端输出：它在说明什么？如果有报错，请指出原因并给出修复建议。\n\n```\n' +
      String(text || '').slice(0, 4000) +
      '\n```';
    try {
      await api.ai.openWithPrompt(prompt);
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  function localEcho(tab, data) {
    const view = tab.view;
    if (!view) return;
    for (const ch of String(data || '')) {
      if (ch === '\r' || ch === '\n') view.write('\r\n');
      else if (ch === '\u007f' || ch === '\b') view.write('\b \b');
      else if (ch === '\u0003') view.write('^C\r\n');
      else if (ch >= ' ') view.write(ch);
    }
  }

  /** Tab 补全：本机历史 + 片段里的命令前缀匹配 */
  function completeFor(tab, input) {
    const prefix = String(input || '');
    if (prefix.trim().length < 2) return '';
    const list = (tab.completionCmds || []).filter((c) => c !== prefix && c.startsWith(prefix));
    if (!list.length) return '';
    if (tab.completePrefix !== prefix) {
      tab.completePrefix = prefix;
      tab.completeIdx = 0;
    } else {
      tab.completeIdx = (tab.completeIdx + 1) % list.length;
    }
    return list[tab.completeIdx];
  }

  async function primeCompletion(tab) {
    try {
      const [history, snippets] = await Promise.all([api.history.list(), api.snippets.list()]);
      const cmds = new Set();
      for (const item of history || []) if (item && item.command) cmds.add(item.command);
      for (const item of snippets || []) if (item && item.command) cmds.add(item.command);
      tab.completionCmds = Array.from(cmds).slice(0, 300);
    } catch {
      tab.completionCmds = [];
    }
  }

  function saveTabState() {
    try {
      const snapshot = {
        active: state.tabs.findIndex((t) => t.id === state.activeTabId),
        tabs: state.tabs.slice(0, 8).map((t) => (t.local ? { local: true, shell: t.shell } : { hostId: t.hostId })),
      };
      localStorage.setItem(TAB_STATE_KEY, JSON.stringify(snapshot));
    } catch {}
  }

  async function restoreTabs() {
    if (state.tabsRestored) return;
    state.tabsRestored = true;
    if (!state.settings || (state.settings.ui || {}).restoreTabs === false) return;
    let snapshot = null;
    try {
      snapshot = JSON.parse(localStorage.getItem(TAB_STATE_KEY) || 'null');
    } catch {}
    if (!snapshot || !Array.isArray(snapshot.tabs) || !snapshot.tabs.length) return;
    const jobs = snapshot.tabs
      .map((item) => {
        if (item && item.local) return { local: true, shell: item.shell === 'cmd' ? 'cmd' : 'powershell' };
        const host = item && state.hosts.find((h) => h.id === item.hostId);
        return host ? { hostId: host.id } : null;
      })
      .filter(Boolean)
      .slice(0, 6);
    if (!jobs.length) return;
    for (const job of jobs) {
      if (job.local) await openLocalTab(job.shell);
      else await connectHost(job.hostId);
      await new Promise((r) => setTimeout(r, 150));
    }
    const idx = Number(snapshot.active);
    if (Number.isInteger(idx) && idx >= 0 && state.tabs[idx]) selectTab(state.tabs[idx].id);
    if (state.tabs.length) UI.toast('ok', '已恢复上次的 ' + state.tabs.length + ' 个会话');
  }

  async function openLocalTab(shell) {
    const kind = shell === 'cmd' ? 'cmd' : 'powershell';
    const tab = createTab({
      id: 'local_' + kind,
      name: kind === 'cmd' ? '本地 CMD' : '本地 PowerShell',
      host: 'localhost',
      port: 0,
      username: '',
      local: true,
      shell: kind,
    });
    tab.status = 'connecting';
    updateTab(tab);
    tab.pane.innerHTML = '<div class="panel-empty" style="padding-top:60px">正在启动本地 ' + (kind === 'cmd' ? 'CMD' : 'PowerShell') + '…</div>';
    try {
      const res = await api.local.spawn(kind);
      if (!state.tabs.includes(tab)) {
        api.local.close(res.sessionId).catch(() => {});
        return;
      }
      tab.sessionId = res.sessionId;
      tab.status = 'connected';
      state.sessionToTab.set(res.sessionId, tab);
      tab.pane.innerHTML = '';
      const view = window.TerminalView.createTerminalView({
        container: tab.pane,
        settings: state.settings,
        sessionId: res.sessionId,
        write: (d) => api.local.write(tab.sessionId, d).catch(() => {}),
        onPalette: () => openPalette(),
        onInput: (d) => handleTerminalInput(tab, d),
        onCommand: (command) => api.history.add({ command, hostId: null, hostName: tab.name }).catch(() => {}),
      });
      tab.view = view;
      primeCompletion(tab);
      if (view) {
        view.write('\u001b[90m本地 ' + (kind === 'cmd' ? 'CMD' : 'PowerShell') + '（非 PTY 会话：Ctrl+C 可能无法中断命令）\u001b[0m\r\n');
        setTimeout(() => {
          try {
            view.fit();
            view.focus();
          } catch {}
        }, 60);
      }
      updateTab(tab);
      setStatus('connected', '本地终端');
      saveTabState();
    } catch (err) {
      tab.status = 'error';
      updateTab(tab);
      tab.pane.innerHTML = '<div class="panel-empty" style="padding-top:60px">本地终端启动失败<br/><span style="color:var(--danger)">' + esc(err.message) + '</span></div>';
      UI.toast('error', err.message);
    }
  }

  // ---------------------------------------------------------------- 片段工具栏
  async function renderSnippetBar() {
    const bar = $('snippet-bar');
    if (!bar) return;
    const enabled = !state.settings || (state.settings.terminal || {}).snippetBar !== false;
    if (!enabled) {
      bar.classList.add('hidden');
      return;
    }
    let list = [];
    try {
      list = (await api.snippets.list()) || [];
    } catch {}
    if (!list.length) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML =
      '<span class="sb-label">片段</span>' +
      list
        .slice(0, 14)
        .map(
          (s) =>
            '<button type="button" class="sb-chip" data-snippet="' +
            esc(s.id) +
            '" title="' +
            esc(s.command || '') +
            '">' +
            esc(s.name || s.command || '未命名') +
            '</button>'
        )
        .join('');
    bar.querySelectorAll('[data-snippet]').forEach((el) => {
      el.addEventListener('click', () => {
        const item = list.find((s) => s.id === el.dataset.snippet);
        if (item) runSnippet(item);
      });
    });
  }

  // ---------------------------------------------------------------- 快速连接
  function quickMatches(query) {
    const q = String(query || '').trim().toLowerCase();
    const hosts = state.hosts || [];
    if (!q) return hosts.slice(0, 8);
    const scored = [];
    for (const host of hosts) {
      const name = String(host.name || '').toLowerCase();
      const addr = String(host.host || '').toLowerCase();
      const user = String(host.username || '').toLowerCase();
      const tags = (host.tags || []).join(' ').toLowerCase();
      let score = -1;
      if (name.startsWith(q)) score = 100;
      else if (name.includes(q)) score = 80;
      else if (addr.startsWith(q)) score = 70;
      else if (addr.includes(q)) score = 50;
      else if (user.includes(q)) score = 30;
      else if (tags.includes(q)) score = 20;
      if (score > 0) scored.push({ host, score });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, 8).map((x) => x.host);
  }

  function openQuickConnect() {
    const box = $('quick-connect');
    if (!box) return;
    box.classList.remove('hidden');
    const input = $('qc-input');
    input.value = '';
    renderQuick();
    setTimeout(() => input.focus(), 30);
  }

  function closeQuickConnect() {
    const box = $('quick-connect');
    if (box) box.classList.add('hidden');
  }

  function renderQuick() {
    const list = $('qc-list');
    const input = $('qc-input');
    if (!list || !input) return;
    const matches = quickMatches(input.value);
    const raw = input.value.trim();
    list.innerHTML =
      matches
        .map(
          (h, i) =>
            '<button type="button" class="qc-item' +
            (i === 0 ? ' active' : '') +
            '" data-qc="' +
            esc(h.id) +
            '"><span class="qc-name">' +
            esc(h.name || h.host) +
            '</span><span class="qc-addr">' +
            esc((h.username || '') + '@' + h.host + ':' + (h.port || 22)) +
            '</span></button>'
        )
        .join('') +
      (raw && /^[\w.-]+@[\w.-]+/.test(raw) && !matches.length
        ? '<button type="button" class="qc-item" data-qc-new="1"><span class="qc-name">新建主机 ' + esc(raw) + '</span><span class="qc-addr">尚未保存</span></button>'
        : '') ||
      '<div class="qc-empty">没有匹配的主机</div>';
    list.querySelectorAll('[data-qc]').forEach((el) => {
      el.addEventListener('click', () => {
        closeQuickConnect();
        connectHost(el.dataset.qc);
      });
    });
    const createBtn = list.querySelector('[data-qc-new]');
    if (createBtn) {
      createBtn.addEventListener('click', () => {
        closeQuickConnect();
        const raw2 = input.value.trim();
        const m = /^([\w.-]+)@([\w.-]+)(?::(\d+))?$/.exec(raw2);
        openHostModal(null);
        if (m) {
          if ($('hf-host')) $('hf-host').value = m[2];
          if ($('hf-user')) $('hf-user').value = m[1];
          if ($('hf-port') && m[3]) $('hf-port').value = m[3];
        }
      });
    }
  }

  function handleTerminalInput(tab, data) {
    // 本地终端：管道模式无回显，由前端补回显
    if (tab.local) {
      localEcho(tab, data);
      if (tab.sessionId) api.local.write(tab.sessionId, data).catch(() => {});
      return;
    }
    const targets = broadcastTargets();
    const inTargets = targets.some((t) => t.id === tab.id);
    if (!inTargets) {
      if (tab.sessionId) api.ssh.write(tab.sessionId, data).catch(() => {});
      return;
    }
    const writeAll = () => {
      targets.forEach((t) => api.ssh.write(t.sessionId, data).catch(() => {}));
    };
    if (/[\r\n]/.test(data)) {
      // 多行命令会按行送达，这里排队后只确认一次，避免重复弹窗或丢失续行
      broadcastQueue.push(data);
      if (broadcastPending) return;
      broadcastPending = true;
      UI.confirmDialog({
        title: '广播执行确认',
        message: '即将把输入同时发送到 ' + targets.length + ' 个终端：' + targets.map((t) => t.name).join('、'),
        okText: '发送',
        danger: true,
      })
        .then((ok) => {
          broadcastPending = false;
          const items = broadcastQueue.splice(0);
          if (ok) items.forEach((chunk) => targets.forEach((t) => api.ssh.write(t.sessionId, chunk).catch(() => {})));
        })
        .catch(() => {
          broadcastPending = false;
          broadcastQueue.length = 0;
        });
      return;
    }
    writeAll();
  }

  // ---------------------------------------------------------------- 终端分屏
  const SPLIT_SLOTS = {
    1: [{ x: 0, y: 0, w: 1, h: 1 }],
    2: [
      { x: 0, y: 0, w: 0.5, h: 1 },
      { x: 0.5, y: 0, w: 0.5, h: 1 },
    ],
    3: [
      { x: 0, y: 0, w: 0.5, h: 1 },
      { x: 0.5, y: 0, w: 0.5, h: 0.5 },
      { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
    ],
    4: [
      { x: 0, y: 0, w: 0.5, h: 0.5 },
      { x: 0.5, y: 0, w: 0.5, h: 0.5 },
      { x: 0, y: 0.5, w: 0.5, h: 0.5 },
      { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
    ],
  };

  function splitCandidates() {
    const connected = state.tabs.filter((t) => t.status === 'connected');
    const active = activeTab();
    const list = [];
    if (active && connected.includes(active)) list.push(active);
    connected.forEach((t) => {
      if (!list.includes(t)) list.push(t);
    });
    return list;
  }

  function setSplitMode(mode, ids) {
    const next = Math.max(1, Math.min(4, Number(mode) || 1));
    const candidates = splitCandidates().map((t) => t.id);
    let picked = Array.isArray(ids) ? ids.filter((id) => candidates.includes(id)) : state.split.ids.filter((id) => candidates.includes(id));
    if (picked.length < next) {
      for (const id of candidates) {
        if (picked.length >= next) break;
        if (!picked.includes(id)) picked.push(id);
      }
    }
    state.split.mode = picked.length >= 2 ? next : 1;
    state.split.ids = state.split.mode > 1 ? picked.slice(0, state.split.mode) : [];
    applySplitLayout();
    persistSplit();
  }

  function applySplitLayout() {
    const area = $('terminal-area');
    const mode = state.split.mode > 1 ? state.split.mode : 1;
    const ids = state.split.ids;
    area.classList.toggle('split', mode > 1);
    document.querySelectorAll('#split-switch button').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.split) === mode);
    });
    state.tabs.forEach((t) => {
      if (!t.pane) return;
      const index = ids.indexOf(t.id);
      const isVisible = mode > 1 && index >= 0 && t.status === 'connected';
      t.pane.classList.toggle('split-visible', isVisible);
      if (!isVisible) {
        t.pane.style.left = '';
        t.pane.style.top = '';
        t.pane.style.width = '';
        t.pane.style.height = '';
        return;
      }
      const slot = SPLIT_SLOTS[mode][index];
      t.pane.style.left = 'calc(12px + (100% - 24px) * ' + slot.x + ')';
      t.pane.style.top = 'calc(10px + (100% - 10px) * ' + slot.y + ')';
      t.pane.style.width = 'calc((100% - 24px) * ' + slot.w + ' - 6px)';
      t.pane.style.height = 'calc((100% - 10px) * ' + slot.h + ' - 6px)';
      t.pane.style.right = 'auto';
      t.pane.style.bottom = 'auto';
      t.pane.draggable = true;
      t.pane.dataset.tabId = t.id;
    });
    setTimeout(() => {
      state.tabs.forEach((t) => {
        if (t.view && (mode === 1 || ids.includes(t.id))) {
          try {
            t.view.fit();
          } catch {}
        }
      });
    }, 60);
  }

  function persistSplit() {
    if (!state.settings) return;
    const layout = { ...((state.settings.ui || {}).splitByHost || {}) };
    const order = state.split.ids
      .map((id) => state.tabs.find((t) => t.id === id))
      .filter(Boolean)
      .map((t) => t.hostId)
      .filter(Boolean);
    const active = activeTab();
    if (active && active.hostId) {
      layout[active.hostId] = { mode: state.split.mode, order: order.length ? order : [active.hostId] };
      state.settings.ui = { ...(state.settings.ui || {}), splitByHost: layout };
      api.settings.set({ ui: { ...(state.settings.ui || {}) } }).catch(() => {});
    }
  }

  function restoreSplitForHost(hostId) {
    const layout = ((state.settings || {}).ui || {}).splitByHost || {};
    const saved = layout[hostId];
    if (!saved || Number(saved.mode) < 2) {
      if (state.split.mode > 1) setSplitMode(1);
      return;
    }
    const ids = [];
    for (const hid of saved.order || []) {
      const tab = state.tabs.find((t) => t.hostId === hid && t.status === 'connected');
      if (tab && !ids.includes(tab.id)) ids.push(tab.id);
    }
    const active = activeTab();
    if (active && active.status === 'connected' && !ids.includes(active.id)) ids.unshift(active.id);
    if (ids.length < 2) {
      setSplitMode(1);
      return;
    }
    setSplitMode(Number(saved.mode), ids);
  }

  function bindSplit() {
    document.querySelectorAll('#split-switch button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = Number(btn.dataset.split);
        if (mode > 1 && splitCandidates().length < 2) {
          UI.toast('warn', '至少需要两个已连接的终端才能分屏');
          return;
        }
        setSplitMode(mode === state.split.mode && mode > 1 ? 1 : mode);
      });
    });
    const area = $('terminal-area');
    let dragId = '';
    area.addEventListener('dragstart', (e) => {
      if (!e.target.closest('.term-pane.split-visible')) return;
      dragId = e.target.closest('.term-pane').dataset.tabId || '';
      e.dataTransfer.effectAllowed = 'move';
    });
    area.addEventListener('dragover', (e) => {
      if (dragId) e.preventDefault();
    });
    area.addEventListener('drop', (e) => {
      if (!dragId) return;
      e.preventDefault();
      const pane = e.target.closest('.term-pane.split-visible');
      if (!pane) return;
      const targetId = pane.dataset.tabId;
      if (!targetId || targetId === dragId) return;
      const ids = state.split.ids.slice();
      const from = ids.indexOf(dragId);
      const to = ids.indexOf(targetId);
      if (from < 0 || to < 0) return;
      ids.splice(from, 1);
      ids.splice(to, 0, dragId);
      state.split.ids = ids;
      applySplitLayout();
      persistSplit();
      dragId = '';
    });
    area.addEventListener('dragend', () => {
      dragId = '';
    });
  }

  function closeTab(tabId) {
    const index = state.tabs.findIndex((t) => t.id === tabId);
    if (index < 0) return;
    const tab = state.tabs[index];
    tab.manualClose = true;
    if (tab.sessionId) {
      if (tab.local) api.local.close(tab.sessionId).catch(() => {});
      else api.ssh.disconnect(tab.sessionId).catch(() => {});
    }
    if (tab.view) {
      try {
        tab.view.dispose();
      } catch {}
    }
    if (tab.pane) tab.pane.remove();
    if (tab.el) tab.el.remove();
    if (tab.sessionId) {
      state.sessionToTab.delete(tab.sessionId);
      if (state.panels) state.panels.clearSession(tab.sessionId);
    }
    state.tabs.splice(index, 1);
    state.broadcast.ids.delete(tabId);
    state.split.ids = state.split.ids.filter((id) => id !== tabId);
    if (state.split.mode > 1 && state.split.ids.length < 2) state.split.mode = 1;
    applySplitLayout();
    updateBroadcastUI();
    if (state.activeTabId === tabId) {
      const next = state.tabs[Math.max(0, index - 1)] || state.tabs[0];
      state.activeTabId = next ? next.id : null;
      if (next) selectTab(next.id);
    }
    updateEmptyState();
    if (!state.tabs.length) {
      setStatus('idle', '就绪');
      if (state.panels) state.panels.setActiveTab(null);
      notifyActiveSession(null);
    }
    refreshSidebarRow(tab.hostId);
    refreshStatusbar();
  }

  function closeOtherTabs(tabId) {
    state.tabs.filter((t) => t.id !== tabId).forEach((t) => closeTab(t.id));
  }

  function cycleTab(direction) {
    if (state.tabs.length < 2) return;
    const index = state.tabs.findIndex((t) => t.id === state.activeTabId);
    const next = (index + direction + state.tabs.length) % state.tabs.length;
    selectTab(state.tabs[next].id);
  }

  async function connectHost(hostId, options) {
    const opts = options || {};
    if (!state.vault || state.vault.locked) {
      showLockScreen();
      UI.toast('warn', '请先解锁保险库');
      return { sessionId: '', error: '保险库已锁定' };
    }
    const host = state.hosts.find((h) => h.id === hostId);
    if (!host) return { sessionId: '', error: '主机不存在' };
    const existing = state.tabs.find((t) => t.hostId === hostId);
    if (existing && !opts.forceNew) {
      selectTab(existing.id);
      if (existing.status === 'connected') return { sessionId: existing.sessionId || '', hostName: existing.name };
      reconnectTab(existing);
      return { sessionId: '', hostName: existing.name };
    }
    const tab = createTab(host);
    bumpRecent(host.id);
    renderSidebar();
    await openSession(tab);
    return { sessionId: tab.sessionId || '', hostName: tab.name };
  }

  async function openSession(tab) {
    tab.status = 'connecting';
    tab.reconnectAttempts = tab.reconnectAttempts || 0;
    updateTab(tab);
    if (tab.id === state.activeTabId) setStatus('connecting', '正在连接 ' + tab.host);
    if (tab.pane && !tab.view) {
      tab.pane.innerHTML = '<div class="panel-empty" style="padding-top:60px">正在建立 SSH 连接…<br/><span style="color:var(--text-4)">' + esc(tab.username + '@' + tab.host + ':' + tab.port) + '</span></div>';
    }
    try {
      const result = await api.ssh.connect({ hostId: tab.hostId, cols: 120, rows: 32 });
      if (!state.tabs.includes(tab)) {
        api.ssh.disconnect(result.sessionId).catch(() => {});
        return;
      }
      tab.sessionId = result.sessionId;
      tab.status = 'connected';
      tab.reconnectAttempts = 0;
      state.sessionToTab.set(result.sessionId, tab);
      if (tab.pane) tab.pane.innerHTML = '';
      const view = window.TerminalView.createTerminalView({
        container: tab.pane,
        settings: state.settings,
        sessionId: result.sessionId,
        onPalette: () => openPalette(),
        onInput: (data) => handleTerminalInput(tab, data),
        onComplete: (input) => completeFor(tab, input),
        onGuard: (line) => guardDangerous(tab, line),
        onSelectionAi: (text) => askAiAbout(text, tab),
        onCommand: (command) => {
          api.history.add({ command, hostId: tab.hostId, hostName: tab.name }).catch(() => {});
          if (tab.completionCmds) {
            tab.completionCmds.unshift(command);
            if (tab.completionCmds.length > 300) tab.completionCmds.length = 300;
          }
        },
        onToggleRecording: (enabled) => {
          api.ssh
            .record(result.sessionId, enabled)
            .then((res) => {
              const active = Boolean(res && res.recording);
              if (view) view.setRecording(active);
              UI.toast('ok', active ? '已开始录制会话' : '已停止录制');
            })
            .catch((err) => UI.toast('error', err.message));
        },
      });
      tab.view = view;
      if (view) {
        setTimeout(() => {
          try {
            view.fit();
            view.focus();
          } catch {}
        }, 60);
        try {
          const buffered = await api.ssh.attach(result.sessionId);
          if (buffered && buffered.data) view.write(buffered.data);
        } catch {}
      }
      updateTab(tab);
      if (tab.id === state.activeTabId) setStatus('connected', '已连接');
      refreshSidebarRow(tab.hostId);
      refreshStatusbar();
      if (state.panels) state.panels.setActiveTab(tab);
      if (tab.id === state.activeTabId) notifyActiveSession(tab);
    } catch (err) {
      tab.status = 'error';
      updateTab(tab);
      if (tab.pane) {
        const keyChanged = /指纹已变更/.test(err.message || '');
        tab.pane.innerHTML =
          '<div class="panel-empty" style="padding-top:60px">连接失败<br/><span style="color:var(--danger);word-break:break-all;max-width:460px;display:inline-block;white-space:pre-wrap;text-align:left">' +
          esc(err.message) +
          '</span><br/><button class="btn sm" style="margin-top:14px" data-retry>重试</button>' +
          (keyChanged
            ? '<button class="btn sm danger" style="margin-top:14px;margin-left:8px" data-trust-key>信任新指纹并重连</button>'
            : '') +
          '</div>';
        const retry = tab.pane.querySelector('[data-retry]');
        if (retry) retry.addEventListener('click', () => reconnectTab(tab));
        const trust = tab.pane.querySelector('[data-trust-key]');
        if (trust) {
          trust.addEventListener('click', async () => {
            const key = tab.host + ':' + (tab.port || 22);
            try {
              await api.ssh.forgetHostKey(key);
              UI.toast('ok', '已清除旧指纹，重新连接…');
              reconnectTab(tab);
            } catch (e2) {
              UI.toast('error', e2.message);
            }
          });
        }
      }
      if (tab.id === state.activeTabId) setStatus('error', '连接失败');
      refreshSidebarRow(tab.hostId);
      UI.toast('error', '连接失败：' + err.message);
    }
  }

  function reconnectTab(tab) {
    if (!tab) return;
    if (tab.local) {
      const shell = tab.shell;
      closeTab(tab.id);
      openLocalTab(shell);
      return;
    }
    if (tab.sessionId) api.ssh.disconnect(tab.sessionId).catch(() => {});
    if (tab.sessionToTab && tab.sessionId) state.sessionToTab.delete(tab.sessionId);
    if (tab.view) {
      try {
        tab.view.dispose();
      } catch {}
      tab.view = null;
    }
    tab.sessionId = null;
    tab.pane.innerHTML = '';
    openSession(tab);
  }

  function maybeReconnect(tab) {
    if (!state.settings || !state.settings.ssh || !state.settings.ssh.autoReconnect) return;
    if (tab.manualClose || !state.tabs.includes(tab)) return;
    const max = Number(state.settings.ssh.reconnectAttempts) || 3;
    if (tab.reconnectAttempts >= max) {
      if (tab.id === state.activeTabId) setStatus('error', '连接已断开');
      UI.toast('warn', '自动重连已达上限');
      return;
    }
    tab.reconnectAttempts += 1;
    const delay = 1200 * tab.reconnectAttempts;
    if (tab.id === state.activeTabId) setStatus('connecting', '断开，重连中…');
    UI.toast('warn', '连接断开，' + Math.round(delay / 1000) + ' 秒后重连（' + tab.reconnectAttempts + '/' + max + '）');
    setTimeout(() => {
      if (!state.tabs.includes(tab) || tab.manualClose) return;
      reconnectTab(tab);
    }, delay);
  }

  function sendToTerminal(text) {
    const tab = activeTab();
    if (!tab || !tab.sessionId) {
      UI.toast('warn', '请先连接一台主机');
      return;
    }
    if (tab.local) {
      localEcho(tab, text);
      api.local.write(tab.sessionId, text).catch((err) => UI.toast('error', err.message));
      return;
    }
    api.ssh.write(tab.sessionId, text).catch((err) => UI.toast('error', err.message));
  }

  // ---------------------------------------------------------------- 命令面板
  let paletteSnippets = [];

  function paletteActions() {
    return [
      { id: 'new-host', title: '新建主机', sub: '创建一条 SSH 连接', icon: 'plus', kbd: 'Ctrl T', run: () => openHostModal(null) },
      { id: 'new-group', title: '新建分组', sub: '整理左侧主机列表', icon: 'folder', run: createGroup },
      { id: 'import-ssh', title: '导入 SSH 配置', sub: '从 ~/.ssh/config 批量导入', icon: 'upload', run: importSshConfig },
      { id: 'bulk', title: '批量执行命令', sub: '在多台主机并发执行', icon: 'zap', run: openBulkModal },
      { id: 'tunnel-new', title: '新建端口转发', sub: '本地 / 远程 / 动态（SOCKS5）', icon: 'zap', run: openTunnelPanel },
      {
        id: 'settings-appearance',
        title: '设置 · 外观',
        sub: '深浅主题与界面字体',
        icon: 'settings',
        run: () => api.app.openSettings('appearance'),
      },
      {
        id: 'settings-terminal',
        title: '设置 · 终端',
        sub: '主题、字体、字号与光标',
        icon: 'settings',
        run: () => api.app.openSettings('terminal'),
      },
      {
        id: 'settings-connection',
        title: '设置 · 连接与告警',
        sub: '超时、保活、资源阈值告警',
        icon: 'settings',
        run: () => api.app.openSettings('connection'),
      },
      {
        id: 'settings-shortcuts',
        title: '设置 · 快捷键',
        sub: '全局快捷键与面板快捷键',
        icon: 'settings',
        run: () => api.app.openSettings('shortcuts'),
      },
      { id: 'cloud', title: '云端同步', sub: '任一账号 + 端到端加密', icon: 'cloud', run: openCloudModal },
      { id: 'update', title: '检查更新', sub: '与 GitHub Releases 比较', icon: 'refresh', run: () => openUpdateModal(true) },
      { id: 'lock', title: '锁定保险库', sub: '立即锁定本地凭据', icon: 'lock', run: lockVault },
      { id: 'disconnect-all', title: '断开全部连接', sub: '关闭所有 SSH 会话', icon: 'power', run: disconnectAll },
    ];
  }

  /** 打开右侧面板的端口转发页并聚焦端口输入框 */
  function openTunnelPanel() {
    const tab = activeTab();
    if (!tab || tab.status !== 'connected') {
      UI.toast('warn', '请先连接一台主机再创建端口转发');
      return;
    }
    const panel = $('right-panel');
    if (panel) panel.classList.add('open');
    if (state.panels) state.panels.show('tunnels');
    setTimeout(() => {
      const input = $('tunnel-lport');
      if (input) input.focus();
    }, 120);
  }

  function runSnippetFromPalette(snippet) {
    return runSnippet(snippet);
  }

  // ---------------------------------------------------------------- 片段变量
  function snippetVarNames(command) {
    const names = [];
    const re = /{{\s*([\w.-]+)\s*}}/g;
    let match;
    while ((match = re.exec(String(command || '')))) {
      if (!names.includes(match[1])) names.push(match[1]);
    }
    return names;
  }

  function promptSnippetVars(names, builtins) {
    return new Promise((resolve) => {
      const fields = $('sv-fields');
      $('sv-title').textContent = '填写片段变量';
      $('sv-hint').textContent = '{{host}} / {{user}} / {{port}} 已自动取当前主机，其余变量请在执行前填写。';
      fields.innerHTML = names
        .map(
          (name, index) =>
            '<div class="field" style="margin-bottom:10px"><label for="sv-var-' + index + '">' + esc(name) + '</label>' +
            '<input class="input mono" id="sv-var-' + index + '" data-var="' + esc(name) + '" placeholder="' +
            esc(builtins[name] || '') + '" spellcheck="false" /></div>'
        )
        .join('');
      UI.openModal('modal-snippet-vars');
      setTimeout(() => {
        const first = fields.querySelector('input');
        if (first) first.focus();
      }, 60);
      const done = (ok) => {
        $('sv-run').removeEventListener('click', onRun);
        $('sv-cancel').removeEventListener('click', onCancel);
        UI.closeModal('modal-snippet-vars');
        if (!ok) {
          resolve(null);
          return;
        }
        const values = {};
        fields.querySelectorAll('input[data-var]').forEach((input) => {
          values[input.dataset.var] = input.value;
        });
        resolve(values);
      };
      const onRun = () => done(true);
      const onCancel = () => done(false);
      $('sv-run').addEventListener('click', onRun);
      $('sv-cancel').addEventListener('click', onCancel);
    });
  }

  async function runSnippet(snippet) {
    const tab = activeTab();
    if (!tab || tab.status !== 'connected' || !tab.sessionId) {
      UI.toast('warn', '请先连接一台主机，片段会发送到当前终端');
      return;
    }
    const command = String((snippet && snippet.command) || '');
    if (!command.trim()) return;
    const builtins = { host: tab.host, user: tab.username, port: String(tab.port), name: tab.name };
    const names = snippetVarNames(command);
    const custom = names.filter((name) => !(name in builtins));
    const values = { ...builtins };
    if (custom.length) {
      const filled = await promptSnippetVars(custom, values);
      if (!filled) return;
      Object.assign(values, filled);
    }
    const resolved = command.replace(/{{\s*([\w.-]+)\s*}}/g, (_, name) => (values[name] != null ? values[name] : ''));
    sendToTerminal(resolved + '\r');
  }

  async function openPalette() {
    $('palette-input').value = '';
    state.palette.index = 0;
    renderPalette('');
    UI.openModal('modal-palette');
    setTimeout(() => $('palette-input').focus(), 60);
    try {
      paletteSnippets = (await api.snippets.list()) || [];
    } catch {
      paletteSnippets = [];
    }
    const modal = $('modal-palette');
    if (modal && modal.classList.contains('show')) renderPalette($('palette-input').value);
  }

  function renderPalette(query) {
    const q = String(query || '').trim().toLowerCase();
    const items = [];
    // 已连接会话：直接切到对应标签
    state.tabs
      .filter((t) => t.status === 'connected' && (!q || ((t.name || '') + ' ' + t.host).toLowerCase().includes(q)))
      .slice(0, 6)
      .forEach((t) => {
        items.push({
          id: 'session:' + t.id,
          title: '切换到 · ' + (t.name || t.host),
          sub: (t.username || '') + '@' + t.host + ':' + t.port,
          icon: 'terminal',
          kbd: '会话',
          run: () => selectTab(t.id),
        });
      });
    // 最近连接优先展示
    const recent = state.recentIds
      .map((id) => state.hosts.find((h) => h.id === id))
      .filter(Boolean)
      .filter((h) => !q || [h.name, h.host, h.username].join(' ').toLowerCase().includes(q))
      .slice(0, 5);
    recent.forEach((h) => {
      items.push({
        id: 'recent:' + h.id,
        title: h.name || h.host,
        sub: '最近连接 · ' + (h.username || 'root') + '@' + h.host + ':' + h.port,
        icon: 'server',
        kbd: '最近',
        run: () => connectHost(h.id),
      });
    });

    const hosts = state.hosts
      .filter((h) => !recent.includes(h))
      .filter((h) => {
        if (!q) return true;
        return [h.name, h.host, h.username, (h.tags || []).join(' ')].join(' ').toLowerCase().includes(q);
      })
      .slice(0, 12);
    hosts.forEach((h) => {
      items.push({
        id: 'host:' + h.id,
        title: h.name || h.host,
        sub: (h.username || '') + '@' + h.host + ':' + h.port,
        icon: 'server',
        kbd: h.favorite ? '收藏' : '',
        run: () => connectHost(h.id),
      });
    });

    // 快捷片段：发给当前终端
    paletteSnippets
      .filter((s) => !q || ((s.name || '') + ' ' + (s.command || '')).toLowerCase().includes(q))
      .slice(0, 8)
      .forEach((s) => {
        items.push({
          id: 'snippet:' + s.id,
          title: '执行片段 · ' + (s.name || '未命名'),
          sub: String(s.command || '').slice(0, 70),
          icon: 'code',
          kbd: '片段',
          run: () => runSnippetFromPalette(s),
        });
      });

    paletteActions()
      .filter((a) => !q || (a.title + ' ' + (a.sub || '')).toLowerCase().includes(q))
      .forEach((a) => items.push(a));

    state.palette.items = items;
    if (state.palette.index >= items.length) state.palette.index = Math.max(0, items.length - 1);
    const box = $('palette-list');
    if (!items.length) {
      box.innerHTML = '<div class="panel-empty" style="padding:26px 12px">没有匹配的主机或操作</div>';
      return;
    }
    box.innerHTML = items
      .map(
        (item, index) =>
          '<button class="palette-item ' + (index === state.palette.index ? 'active' : '') + '" data-index="' + index + '">' +
          '<span class="p-icon">' + icon(item.icon, 14) + '</span>' +
          '<span class="p-main"><span class="p-title">' + esc(item.title) + '</span><span class="p-sub">' + esc(item.sub || '') + '</span></span>' +
          (item.kbd ? '<span class="p-kbd">' + esc(item.kbd) + '</span>' : '') +
          '</button>'
      )
      .join('');
    const active = box.querySelector('.palette-item.active');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
  }

  function bindPalette() {
    $('palette-input').addEventListener('input', (e) => {
      state.palette.index = 0;
      renderPalette(e.target.value);
    });
    $('palette-input').addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.palette.index = Math.min(state.palette.index + 1, state.palette.items.length - 1);
        renderPalette($('palette-input').value);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.palette.index = Math.max(0, state.palette.index - 1);
        renderPalette($('palette-input').value);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        runPaletteItem(state.palette.index);
      }
    });
    $('palette-list').addEventListener('click', (e) => {
      const item = e.target.closest('.palette-item');
      if (item) runPaletteItem(Number(item.dataset.index));
    });
  }

  function runPaletteItem(index) {
    const item = state.palette.items[index];
    if (!item) return;
    UI.closeModal('modal-palette');
    setTimeout(() => {
      try {
        item.run();
      } catch (err) {
        UI.toast('error', err.message);
      }
    }, 30);
  }

  // ---------------------------------------------------------------- 云端
  function bindCloud() {
    $('cloud-login-btn').addEventListener('click', openLoginPage);
    $('cloud-push').addEventListener('click', cloudPush);
    $('cloud-pull-merge').addEventListener('click', () => cloudPull('merge'));
    $('cloud-pull-replace').addEventListener('click', () => cloudPull('replace'));
    $('cloud-logout').addEventListener('click', cloudLogout);
  }

  function openCloudModal() {
    UI.openModal('modal-cloud');
    refreshCloud().then(renderCloud);
    renderCloud();
  }

  function renderCloud() {
    const cloud = state.cloud;
    const loggedIn = Boolean(cloud && cloud.loggedIn);
    $('cloud-login-view').classList.toggle('hidden', loggedIn);
    $('cloud-sync-view').classList.toggle('hidden', !loggedIn);

    const account = currentAccount();
    const user = (account && account.user) || (cloud && cloud.user) || null;
    const provider = state.xgorb && state.xgorb.loggedIn ? 'X-GORB Account' : '文谶账号';
    $('cloud-card-title').textContent = loggedIn
      ? (user && (user.name || user.email)) || '已登录账号'
      : '未登录账号';
    let sub = '登录文谶账号或 X-GORB Account 后可加密备份';
    if (loggedIn) sub = '已通过 ' + provider + ' 登录 · 云端版本 v' + ((cloud && cloud.version) || 0);
    $('cloud-card-sub').textContent = sub;

    const stateEl = $('cloud-card-state');
    stateEl.textContent = loggedIn ? '已就绪' : '未登录';
    stateEl.classList.toggle('ok', loggedIn);

    updateCloudQuota();
  }

  function formatBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return Math.round(v / 1024) + ' KB';
    return (v / 1024 / 1024).toFixed(2) + ' MB';
  }

  /** 云端空间配额占用（配额 1 MB），主窗口云同步弹窗展示 */
  async function updateCloudQuota() {
    const el = $('cloud-quota');
    if (!el) return;
    const cloud = state.cloud;
    if (!cloud || !cloud.loggedIn) {
      el.textContent = '云端占用 —（登录后显示 · 配额 1 MB）';
      el.classList.remove('full');
      return;
    }
    try {
      const q = await api.cloud.quota();
      const full = q.used >= q.quota;
      const near = !full && q.used >= q.quota * 0.9;
      el.textContent =
        '云端占用 ' + formatBytes(q.used) + ' / ' + formatBytes(q.quota) +
        (full ? ' · 配额已满，云端同步已停止' : near ? ' · 接近配额上限' : '');
      el.classList.toggle('full', full || near);
    } catch (err) {
      el.textContent = '云端占用读取失败：' + err.message;
      el.classList.remove('full');
    }
  }

  async function openLoginPage() {
    try {
      await api.app.openLogin();
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function cloudPush() {
    if (!state.cloud || !state.cloud.loggedIn) return;
    const btn = $('cloud-push');
    btn.disabled = true;
    try {
      const result = await api.cloud.push();
      await refreshCloud();
      renderCloud();
      UI.toast('ok', '已加密上传（版本 v' + ((result && result.version) || (state.cloud && state.cloud.version) || 1) + '）');
    } catch (err) {
      UI.toast('error', err.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function cloudPull(mode) {
    if (!state.cloud || !state.cloud.loggedIn) return;
    const ok = await UI.confirmDialog({
      title: mode === 'replace' ? '覆盖本地' : '拉取并合并',
      message:
        mode === 'replace'
          ? '云端备份将完全覆盖本地主机、分组、片段与隧道配置。此操作不可撤销。'
          : '将云端主机与本地数据按 ID 合并，较新的修改优先。',
      okText: mode === 'replace' ? '覆盖本地' : '合并',
      danger: mode === 'replace',
    });
    if (!ok) return;
    try {
      const result = await api.cloud.pull(mode);
      await loadHosts();
      renderSidebar();
      await refreshCloud();
      renderCloud();
      UI.toast('ok', '已拉取云端数据' + (result && result.counts ? '（' + result.counts.hosts + ' 台主机）' : ''));
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function cloudLogout() {
    const provider = state.xgorb && state.xgorb.loggedIn ? 'xgorb' : 'wenchen';
    const label = provider === 'xgorb' ? 'X-GORB Account' : '文谶账号';
    const ok = await UI.confirmDialog({
      title: '退出' + label,
      message: '退出后云端同步将不可用，本地保险库数据不受影响。',
      okText: '退出',
      danger: true,
    });
    if (!ok) return;
    try {
      if (provider === 'xgorb') {
        state.xgorb = await api.xgorb.logout();
        state.oauth = { loggedIn: false, user: null, avatar: '' };
      } else {
        state.oauth = await api.oauth.logout();
        state.xgorb = { loggedIn: false, user: null, avatar: '' };
      }
      state.cloud = null;
      renderAvatar();
      updateSecurityCard();
      await refreshCloud();
      renderCloud();
      UI.toast('ok', '已退出' + label);
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  // ---------------------------------------------------------------- 更新
  /** 轻量 Markdown 渲染：标题 / 列表 / 粗体 / 代码 / 链接 / 分隔线（全部先转义） */
  function renderMarkdown(text) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let list = null;
    let inCode = false;
    let codeLines = [];
    let para = [];

    const inline = (raw) => {
      let s = esc(raw);
      s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
      return s;
    };
    const flushPara = () => {
      if (!para.length) return;
      out.push('<p>' + inline(para.join(' ')) + '</p>');
      para = [];
    };
    const closeList = () => {
      if (!list) return;
      out.push('</' + list + '>');
      list = null;
    };
    const openList = (tag) => {
      if (list === tag) return;
      closeList();
      out.push('<' + tag + '>');
      list = tag;
    };

    for (const line of lines) {
      if (/^\s*```/.test(line)) {
        if (inCode) {
          out.push('<pre><code>' + esc(codeLines.join('\n')) + '</code></pre>');
          codeLines = [];
          inCode = false;
        } else {
          flushPara();
          closeList();
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        codeLines.push(line);
        continue;
      }
      if (!line.trim()) {
        flushPara();
        closeList();
        continue;
      }
      if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
        flushPara();
        closeList();
        out.push('<hr/>');
        continue;
      }
      const heading = line.match(/^\s*(#{1,6})\s+(.*)$/);
      if (heading) {
        flushPara();
        closeList();
        const level = Math.min(6, heading[1].length + 2);
        out.push('<h' + level + '>' + inline(heading[2]) + '</h' + level + '>');
        continue;
      }
      const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
      if (bullet) {
        flushPara();
        openList('ul');
        out.push('<li>' + inline(bullet[1]) + '</li>');
        continue;
      }
      const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (ordered) {
        flushPara();
        openList('ol');
        out.push('<li>' + inline(ordered[1]) + '</li>');
        continue;
      }
      if (/^\s*>\s?/.test(line)) {
        flushPara();
        closeList();
        out.push('<blockquote>' + inline(line.replace(/^\s*>\s?/, '')) + '</blockquote>');
        continue;
      }
      closeList();
      para.push(line.trim());
    }
    if (inCode && codeLines.length) out.push('<pre><code>' + esc(codeLines.join('\n')) + '</code></pre>');
    flushPara();
    closeList();
    return out.join('');
  }

  function formatSize(bytes) {
    const num = Number(bytes) || 0;
    if (num <= 0) return '0 B';
    if (num < 1024) return num + ' B';
    if (num < 1024 * 1024) return (num / 1024).toFixed(1) + ' KB';
    return (num / 1024 / 1024).toFixed(1) + ' MB';
  }

  function onUpdateProgress(p) {
    if (!p) return;
    const box = $('update-progress');
    if (!box) return;
    const total = Number(p.total) || 0;
    const received = Number(p.received) || 0;
    const done = Boolean(p.done);
    const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : done ? 100 : 0;
    box.classList.remove('hidden');
    const fill = $('update-progress-fill');
    if (fill) fill.style.width = percent + '%';
    const label = $('update-progress-text');
    if (label) {
      if (done) label.textContent = '已完成 · ' + formatSize(total || received);
      else if (total > 0) label.textContent = percent + '% · ' + formatSize(received) + ' / ' + formatSize(total);
      else label.textContent = formatSize(received);
    }
  }

  function bindUpdate() {
    $('update-recheck').addEventListener('click', () => checkUpdate(true));
    // 有补丁包时「下载更新」优先走增量（zip），否则走完整安装包（exe）
    $('update-open').addEventListener('click', () => {
      const r = state.updateResult;
      if (r && r.patchAsset && !state.updateFullMode) downloadPatchUpdate();
      else downloadUpdate();
    });
    $('update-full').addEventListener('click', () => {
      state.updateFullMode = true;
      $('update-full').classList.add('hidden');
      $('update-open').classList.add('hidden');
      downloadUpdate();
    });
    $('update-install').addEventListener('click', async () => {
      if (!state.updateFile) return;
      const ok = await UI.confirmDialog({
        title: '安装更新',
        message: '应用将退出，随后自动完成安装并重新打开。是否继续？',
        okText: '安装并退出',
      });
      if (!ok) return;
      const btn = $('update-install');
      if (btn.disabled) return;
      btn.disabled = true; // 防止重复点击导致重复启动安装程序
      try {
        await api.update.install(state.updateFile);
        UI.toast('info', '正在退出并安装，完成后会自动重新打开');
      } catch (err) {
        UI.toast('error', err.message);
        btn.disabled = false;
        // 准备失败时给出手动打开安装包位置的入口
        if (err && (err.path || /安装程序/.test(err.message || '')) && state.updateFile) {
          $('update-message').textContent = '自动启动失败，可打开文件夹手动运行安装包。';
          if (!$('update-show-installer')) {
            const link = document.createElement('button');
            link.id = 'update-show-installer';
            link.className = 'btn sm';
            link.textContent = '打开安装包位置';
            link.style.marginTop = '8px';
            link.addEventListener('click', () => api.app.showItemInFolder(state.updateFile).catch(() => {}));
            $('update-message').insertAdjacentElement('afterend', link);
          }
        }
      }
    });
    if (api.update.onProgress) api.update.onProgress((p) => onUpdateProgress(p));
  }

  /**
   * 增量更新：下载 zip 补丁，下载完成即自动重启应用完成覆盖，不再需要手动点重启。
   * 应用退出后由辅助脚本解压覆盖并重新拉起；重启后主进程会广播 update:patched / update:patchFailed。
   */
  async function downloadPatchUpdate() {
    const result = state.updateResult;
    if (!result || !result.patchAsset) {
      downloadUpdate();
      return;
    }
    if (state.updateDownloading) return;
    const btn = $('update-open');
    const recheck = $('update-recheck');
    state.updateDownloading = true;
    btn.disabled = true;
    recheck.disabled = true;
    onUpdateProgress({ received: 0, total: Number(result.patchAsset.size) || 0 });
    try {
      $('update-message').style.color = '';
      $('update-message').textContent = '正在下载补丁…';
      const downloaded = await api.update.downloadPatch(result.patchAsset, result.latest);
      state.updatePatchFile = downloaded && downloaded.path ? downloaded.path : '';
      onUpdateProgress({ received: Number(result.patchAsset.size) || 1, total: Number(result.patchAsset.size) || 1, done: true });
      if (downloaded && downloaded.scheduled) {
        // 主进程已排好"退出后覆盖并重启"，这里只负责把界面状态说清楚
        $('update-message').textContent = '补丁已下载完成，正在重启应用完成更新…';
        btn.classList.add('hidden');
        $('update-full').classList.add('hidden');
        UI.toast('ok', '补丁已下载完成，正在重启应用完成更新');
      } else if (downloaded && downloaded.dev) {
        $('update-message').textContent = '开发模式不支持补丁更新，请改用完整安装包。';
        $('update-full').classList.remove('hidden');
      } else {
        $('update-message').textContent = '补丁已下载，但未能自动应用，请改用完整安装包。';
        $('update-full').classList.remove('hidden');
      }
    } catch (err) {
      $('update-message').textContent = '补丁下载失败：' + err.message;
      $('update-message').style.color = 'var(--danger)';
      $('update-progress').classList.add('hidden');
      $('update-full').classList.remove('hidden');
    } finally {
      state.updateDownloading = false;
      btn.disabled = false;
      recheck.disabled = false;
    }
  }

  async function downloadUpdate() {
    const result = state.updateResult;
    if (!result || !result.asset) {
      UI.toast('warn', '该发行版没有可用的安装包');
      return;
    }
    if (state.updateDownloading) return;
    const btn = $('update-open');
    const recheck = $('update-recheck');
    state.updateDownloading = true;
    btn.disabled = true;
    recheck.disabled = true;
    onUpdateProgress({ received: 0, total: Number(result.asset.size) || 0 });
    try {
      $('update-message').style.color = '';
      $('update-message').textContent = '正在下载安装包…';
      const downloaded = await api.update.download(result.asset);
      state.updateFile = downloaded.path;
      onUpdateProgress({ received: Number(result.asset.size) || 1, total: Number(result.asset.size) || 1, done: true });
      $('update-message').textContent =
        '安装包已下载到 ' + downloaded.path + '。点击「安装并退出」完成安装，也可以稍后手动运行该文件。';
      $('update-open').classList.add('hidden');
      $('update-install').classList.remove('hidden');
      UI.toast('ok', '更新已下载完成，点击「安装并退出」即可完成安装');
    } catch (err) {
      $('update-message').textContent = '下载失败：' + err.message;
      $('update-message').style.color = 'var(--danger)';
      $('update-progress').classList.add('hidden');
    } finally {
      state.updateDownloading = false;
      btn.disabled = false;
      recheck.disabled = false;
    }
  }

  function openUpdateModal(runCheck) {
    $('update-current').textContent = state.info ? 'v' + state.info.version : '—';
    $('update-latest').textContent = '—';
    $('update-message').textContent = '正在检查…';
    $('update-message').style.color = '';
    $('update-notes').classList.add('hidden');
    $('update-notes').innerHTML = '';
    $('update-open').classList.add('hidden');
    $('update-open').disabled = false;
    $('update-full').classList.add('hidden');
    state.updateFullMode = false;
    state.updatePatchFile = '';
    state.patchFailed = false; // 手动打开弹窗视为新的检查会话，恢复补丁入口
    $('update-recheck').disabled = false;
    $('update-install').classList.add('hidden');
    $('update-progress').classList.add('hidden');
    const fill = $('update-progress-fill');
    if (fill) fill.style.width = '0%';
    const label = $('update-progress-text');
    if (label) label.textContent = '0%';
    state.updateFile = '';
    state.updateDownloading = false;
    UI.openModal('modal-update');
    if (runCheck !== false) checkUpdate(true);
  }

  async function checkUpdate(manual) {
    try {
      const result = await api.update.check();
      onUpdateResult(result, manual);
    } catch (err) {
      if (manual) {
        $('update-message').textContent = '检查失败：' + err.message;
        $('update-message').style.color = 'var(--danger)';
      }
    }
  }

  /** 同一检查结果在数秒内只提示一次（IPC 返回与主进程广播会各触发一次渲染） */
  function canToastUpdate(result) {
    const key = [result.status, result.current || '', result.latest || '', result.message || ''].join('|');
    const now = Date.now();
    if (state.updateToastKey === key && now - state.updateToastAt < 5000) return false;
    state.updateToastKey = key;
    state.updateToastAt = now;
    return true;
  }

  function onUpdateResult(result, manual) {
    if (!result) return;
    state.updateResult = result;
    state.updateFile = '';
    $('update-install').classList.add('hidden');
    $('update-progress').classList.add('hidden');
    $('update-full').classList.add('hidden');
    state.updateFullMode = false;
    state.updatePatchFile = '';
    $('update-current').textContent = result.current ? 'v' + result.current : state.info ? 'v' + state.info.version : '—';
    $('update-latest').textContent = result.latest ? 'v' + result.latest : '—';
    const message = $('update-message');
    message.style.color = '';
    const dot = $('update-dot');

    if (result.status === 'available') {
      const cached = Boolean(result.localPath);
      const hasPatch = Boolean(result.patchAsset) && !state.patchFailed; // 补丁应用失败后不再引导下补丁
      message.textContent = cached
        ? '最新版本 v' + result.latest + ' 的安装包已下载完成，点击「安装并退出」即可完成安装。'
        : '发现新版本 v' + result.latest + '，当前 v' + result.current + '。';
      const notes = $('update-notes');
      notes.innerHTML = renderMarkdown(result.notes || '该版本未提供发行说明。');
      notes.classList.remove('hidden');
      if (cached) state.updateFile = result.localPath;
      // 有补丁包时默认提供增量下载，另附完整安装包入口
      $('update-open').textContent = hasPatch ? '下载补丁更新' : '下载更新';
      $('update-open').classList.toggle('hidden', !result.url || cached);
      $('update-full').classList.toggle('hidden', !hasPatch || cached);
      $('update-install').classList.toggle('hidden', !cached);
      const dismissed = state.settings && state.settings.update && state.settings.update.dismissedVersion;
      if (dot) dot.classList.toggle('hidden', !manual && dismissed === result.latest);
      if (!manual && canToastUpdate(result)) {
        UI.toast('info', '发现新版本 v' + result.latest + '，可在「检查更新」中查看');
      }
    } else if (result.status === 'latest') {
      message.textContent = '已是最新版本（v' + result.current + '）。';
      $('update-notes').classList.add('hidden');
      $('update-open').classList.add('hidden');
      $('update-install').classList.add('hidden');
      if (dot) dot.classList.add('hidden');
      if (manual && canToastUpdate(result)) UI.toast('ok', '当前已是最新版本');
    } else if (result.status === 'unconfigured') {
      message.textContent = '尚未配置更新仓库，请在设置 → 更新 中重试。';
      $('update-notes').classList.add('hidden');
      $('update-open').classList.add('hidden');
      $('update-install').classList.add('hidden');
      if (dot) dot.classList.add('hidden');
    } else {
      message.textContent = result.message || '检查更新失败';
      message.style.color = 'var(--danger)';
      $('update-notes').classList.add('hidden');
      $('update-open').classList.add('hidden');
      $('update-install').classList.add('hidden');
    }
  }

  // ---------------------------------------------------------------- 批量执行
  function bindBulk() {
    $('bulk-select-all').addEventListener('click', () => {
      state.bulkSelected = new Set(state.hosts.map((h) => h.id));
      renderBulkHosts();
    });
    $('bulk-select-none').addEventListener('click', () => {
      state.bulkSelected.clear();
      renderBulkHosts();
    });
    $('bulk-hosts').addEventListener('change', (e) => {
      const input = e.target.closest('input[type="checkbox"]');
      if (!input) return;
      if (input.checked) state.bulkSelected.add(input.value);
      else state.bulkSelected.delete(input.value);
    });
    $('bulk-run').addEventListener('click', runBulk);
  }

  function openBulkModal() {
    if (!state.bulkSelected.size) state.bulkSelected = new Set(state.hosts.map((h) => h.id));
    $('bulk-results').classList.add('hidden');
    $('bulk-results').innerHTML = '';
    renderBulkHosts();
    UI.openModal('modal-bulk');
  }

  function renderBulkHosts() {
    const box = $('bulk-hosts');
    if (!state.hosts.length) {
      box.innerHTML = '<div class="panel-empty">还没有主机。</div>';
      return;
    }
    box.innerHTML = state.hosts
      .map(
        (h) =>
          '<label class="bulk-host-row">' +
          '<input type="checkbox" value="' + esc(h.id) + '" ' + (state.bulkSelected.has(h.id) ? 'checked' : '') + ' />' +
          '<span class="bh-name">' + esc(h.name || h.host) + '</span>' +
          '<span class="bh-addr" style="margin-left:auto;color:var(--text-4)">' + esc(h.username || '') + '@' + esc(h.host) + '</span>' +
          '</label>'
      )
      .join('');
  }

  async function runBulk() {
    if (state.bulkRunning) return;
    const command = $('bulk-command').value.trim();
    if (!command) {
      UI.toast('warn', '请输入要执行的命令');
      return;
    }
    if (!state.bulkSelected.size) {
      UI.toast('warn', '请选择至少一台主机');
      return;
    }
    state.bulkRunning = true;
    const btn = $('bulk-run');
    btn.disabled = true;
    btn.textContent = '执行中…';
    const results = $('bulk-results');
    results.innerHTML = '';
    results.classList.remove('hidden');
    state.bulkResults = new Map();
    try {
      const list = await api.ssh.bulkExec(Array.from(state.bulkSelected), command);
      results.innerHTML = (list || []).map(bulkResultHtml).join('');
    } catch (err) {
      results.innerHTML = '<div class="bulk-result"><pre>' + esc(err.message) + '</pre></div>';
    } finally {
      state.bulkRunning = false;
      btn.disabled = false;
      btn.textContent = '开始执行';
    }
  }

  function bulkResultHtml(item) {
    const code = item.ok ? 'exit 0' : item.code != null ? 'exit ' + item.code : '失败';
    const body = item.error ? item.error : item.stdout || item.stderr || '(无输出)';
    return (
      '<div class="bulk-result ' + (item.ok ? 'ok' : 'bad') + '">' +
      '<div class="br-head"><span class="br-name">' + esc(item.name || item.host || item.hostId) + '</span>' +
      '<span class="br-code">' + esc(code) + ' · ' + (item.duration || 0) + 'ms</span></div>' +
      '<pre>' + esc(body) + '</pre>' +
      '</div>'
    );
  }

  function onBulkProgress(payload) {
    if (!payload) return;
    const results = $('bulk-results');
    if (!results) return;
    if (payload.item) {
      results.classList.remove('hidden');
      results.insertAdjacentHTML('beforeend', bulkResultHtml(payload.item));
    }
    const btn = $('bulk-run');
    if (btn && state.bulkRunning && payload.total) btn.textContent = '执行中 ' + payload.done + '/' + payload.total;
  }

  // ---------------------------------------------------------------- 锁屏
  function bindLock() {
    $('lock-unlock').addEventListener('click', unlockVault);
    $('lock-password').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') unlockVault();
    });
  }

  function showLockScreen(desc, fatal) {
    const screen = $('lock-screen');
    if (!screen) return;
    screen.classList.remove('hidden');
    $('lock-desc').textContent = desc || '输入主密码解锁本地加密的主机凭据。';
    $('lock-password').value = '';
    $('lock-error').textContent = '';
    $('lock-unlock').disabled = Boolean(fatal);
    if (!fatal) setTimeout(() => $('lock-password').focus(), 120);
  }

  function hideLockScreen() {
    $('lock-screen').classList.add('hidden');
  }

  async function unlockVault() {
    const password = $('lock-password').value;
    if (!password) {
      $('lock-error').textContent = '请输入主密码';
      return;
    }
    const btn = $('lock-unlock');
    btn.disabled = true;
    try {
      state.vault = await api.vault.unlock(password);
      hideLockScreen();
      await loadWorkspace();
      UI.toast('ok', '保险库已解锁');
    } catch (err) {
      $('lock-error').textContent = err.message || '主密码错误';
      $('lock-password').select();
    } finally {
      btn.disabled = false;
    }
  }

  async function lockVault() {
    try {
      state.vault = await api.vault.lock();
      showLockScreen();
      UI.toast('ok', '保险库已锁定');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function disconnectAll() {
    state.tabs.forEach((t) => {
      t.manualClose = true;
    });
    const ids = state.tabs.filter((t) => t.sessionId).map((t) => t.sessionId);
    await Promise.all(ids.map((id) => api.ssh.disconnect(id).catch(() => {})));
    state.tabs.slice().forEach((t) => closeTab(t.id));
    UI.toast('ok', '已断开全部连接');
  }

  // 自动化回归用的小接口（只读状态 + 打开面板，不改变业务逻辑）
  window.wcDebug = {
    matchDangerous: (line) => matchDangerous(line, ((state.settings || {}).security || {}).customPatterns),
    openQuickConnect,
    closeQuickConnect,
    openLocalTab,
    renderSnippetBar,
    guardDangerous,
    completeFor,
    tabs: () => state.tabs.map((t) => ({ id: t.id, name: t.name, local: !!t.local, status: t.status, sessionId: t.sessionId })),
  };

  // ---------------------------------------------------------------- 启动
  document.addEventListener('DOMContentLoaded', () => {
    init().catch((err) => {
      console.error(err);
      UI.toast('error', '初始化失败：' + err.message);
    });
  });
})();
