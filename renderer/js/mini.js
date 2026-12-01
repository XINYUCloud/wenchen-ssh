'use strict';

(function () {
  const api = window.wenchen;
  const $ = (id) => document.getElementById(id);
  const APP_NAME = '文谶SSH工作台';

  const state = {
    hosts: [],
    filter: '',
    status: {},
    flash: '',
    flashTimer: 0,
    pinned: true,
    settings: null,
    session: null,
    sessions: {},
    view: 'list',
    connectHostId: null,
    openGen: 0,
    renderedSessionId: null,
    term: null,
    termReady: true,
    pending: [],
    paletteOpen: false,
    paletteIndex: 0,
    paletteItems: [],
  };

  function esc(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[ch]);
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
  }

  /** 界面全局字体（终端除外） */
  function applyUiFont(font) {
    const root = document.documentElement;
    const clean = String(font || '').replace(/["\\]/g, '').trim();
    if (clean) root.style.setProperty('--font-ui', '"' + clean + '", "Segoe UI", "Microsoft YaHei", sans-serif');
    else root.style.removeProperty('--font-ui');
  }

  function dotClass(hostId) {
    const status = state.status[hostId];
    if (status === 'connected') return 'mini-dot on';
    if (status === 'connecting') return 'mini-dot connecting';
    if (status === 'error') return 'mini-dot error';
    return 'mini-dot';
  }

  function flash(text) {
    state.flash = text;
    clearTimeout(state.flashTimer);
    state.flashTimer = setTimeout(() => {
      state.flash = '';
      render();
    }, 3200);
    render();
  }

  function hostName(hostId) {
    const host = state.hosts.find((h) => h.id === hostId);
    return (host && host.name) || '主机';
  }

  function render() {
    const list = $('mini-list');
    const keyword = state.filter.trim().toLowerCase();
    const hosts = state.hosts.filter((h) => {
      if (!keyword) return true;
      return [h.name, h.host, h.username, (h.tags || []).join(' ')]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(keyword));
    });

    const label = state.session
      ? '已连接 · ' + (state.session.name || '终端')
      : state.connectHostId
        ? '正在连接 · ' + hostName(state.connectHostId)
        : hosts.length + ' 台主机';
    $('mini-count').textContent = state.flash || label;

    if (!hosts.length) {
      list.innerHTML =
        '<div class="mini-empty">' +
        (state.hosts.length ? '没有匹配的主机' : '还没有主机<br/>在设置或主窗口里新建一个连接') +
        '</div>';
      return;
    }

    list.innerHTML = hosts
      .map(
        (h) =>
          '<button class="mini-item" type="button" data-id="' + esc(h.id) + '">' +
          '<span class="' + dotClass(h.id) + '"></span>' +
          '<span class="mini-meta">' +
          '<span class="mini-name">' + esc(h.name || h.host) + '</span>' +
          '<span class="mini-addr">' + esc((h.username || 'root') + '@' + (h.host || '') + ':' + (h.port || 22)) + '</span>' +
          '</span>' +
          '</button>'
      )
      .join('');

    list.querySelectorAll('[data-id]').forEach((el) => {
      el.addEventListener('click', () => connect(el.dataset.id));
    });
  }

  async function connect(hostId) {
    const status = state.status[hostId];
    if (status === 'connecting') {
      // 连接中再次点击：回到终端页继续等待
      showConnecting(hostId);
      return;
    }
    if (status === 'connected') {
      // 已连接：回到该主机的终端，而不是重新连接或跳去主窗口
      const known = state.sessions[hostId];
      if (known && known.sessionId) {
        openTerminal({ ...known, name: known.name || hostName(hostId) });
        return;
      }
      const live = await api.session.byHost(hostId).catch(() => null);
      if (live && live.sessionId) {
        state.sessions[hostId] = { ...live, name: hostName(hostId) };
        openTerminal(state.sessions[hostId]);
        return;
      }
      api.app.showMain().catch(() => {});
      return;
    }
    // 未连接：先进入终端页并提示正在建立连接，成功后原地显示终端
    state.status[hostId] = 'connecting';
    showConnecting(hostId);
    try {
      await api.app.connectFromMini(hostId);
    } catch (err) {
      state.status[hostId] = 'error';
      showList();
      flash(err && err.message ? err.message : '连接失败');
    }
  }

  // ---------------------------------------------------------------- 视图
  function enterTermView(title) {
    state.view = 'term';
    $('mini-shell').classList.add('in-term');
    $('mini-term').classList.remove('hidden');
    $('mini-back').classList.remove('hidden');
    $('mini-title').textContent = title || APP_NAME;
    render();
  }

  /** 连接中：立即切到终端页并显示提示，而不是留在列表里干等 */
  function showConnecting(hostId) {
    state.connectHostId = hostId;
    state.session = null;
    state.openGen += 1;
    state.renderedSessionId = null;
    state.termReady = true;
    state.pending = [];
    enterTermView('正在连接 · ' + hostName(hostId));
    const term = ensureTerm();
    if (!term) return;
    applyTermSettings();
    try {
      term.reset();
      term.write('\x1b[90m 正在建立连接…\x1b[0m\r\n');
    } catch {}
    setTimeout(() => {
      try {
        state.fitTerm();
        term.focus();
      } catch {}
    }, 30);
  }

  /** 退回主机列表；同时让进行中的终端渲染失效 */
  function showList() {
    state.openGen += 1;
    state.view = 'list';
    state.session = null;
    state.connectHostId = null;
    state.renderedSessionId = null;
    state.termReady = true;
    state.pending = [];
    $('mini-shell').classList.remove('in-term');
    $('mini-term').classList.add('hidden');
    $('mini-back').classList.add('hidden');
    $('mini-title').textContent = APP_NAME;
    if (state.term) {
      try {
        state.term.reset();
      } catch {}
    }
    api.app.refitMain().catch(() => {});
    render();
  }

  // ---------------------------------------------------------------- 终端
  /** 与主窗口终端共用同一份外观配置：主题配色、字体、字号、行高、光标 */
  function termAppearance() {
    const settings = state.settings || {};
    const terminal = settings.terminal || {};
    const theme =
      window.TerminalView && window.TerminalView.resolveTheme
        ? window.TerminalView.resolveTheme(terminal.theme || 'auto', settings.theme)
        : undefined;
    return {
      theme,
      fontFamily: terminal.fontFamily || '"JetBrains Mono", "Cascadia Code", Consolas, "Microsoft YaHei", monospace',
      fontSize: Number(terminal.fontSize) || 12,
      lineHeight: Number(terminal.lineHeight) || 1.2,
      cursorStyle: terminal.cursorStyle || 'bar',
      cursorBlink: terminal.cursorBlink !== false,
    };
  }

  function ensureTerm() {
    if (state.term) return state.term;
    const box = $('mini-term');
    if (!box || typeof window.Terminal !== 'function') return null;
    const look = termAppearance();

    const term = new window.Terminal({
      fontFamily: look.fontFamily,
      fontSize: look.fontSize,
      lineHeight: look.lineHeight,
      cursorStyle: look.cursorStyle,
      cursorBlink: look.cursorBlink,
      scrollback: 2000,
      allowTransparency: false,
      allowProposedApi: true,
      macOptionIsMeta: true,
      minimumContrastRatio: 4.5,
      theme: look.theme,
    });

    const fitAddon = new window.FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    term.open(box);

    term.onData((data) => {
      if (!state.session) return;
      api.ssh.write(state.session.sessionId, data).catch(() => {});
    });

    const fit = () => {
      if (!box.clientHeight) return;
      try {
        fitAddon.fit();
        if (state.session) api.ssh.resize(state.session.sessionId, term.cols, term.rows).catch(() => {});
      } catch {}
    };

    const ro = new ResizeObserver(() => fit());
    ro.observe(box);

    state.term = term;
    state.fitTerm = fit;
    return term;
  }

  /** 设置变更时把终端主题与字体同步到当前实例（字号变化后重新适配列宽） */
  function applyTermSettings() {
    if (!state.term) return;
    const look = termAppearance();
    const opts = state.term.options;
    if (look.theme) opts.theme = look.theme;
    opts.fontFamily = look.fontFamily;
    opts.fontSize = look.fontSize;
    opts.lineHeight = look.lineHeight;
    opts.cursorStyle = look.cursorStyle;
    opts.cursorBlink = look.cursorBlink;
    try {
      if (state.fitTerm) state.fitTerm();
    } catch {}
  }

  async function openTerminal(session) {
    if (!session || !session.sessionId) return;
    const target = { ...session };
    const same = Boolean(state.session && state.session.sessionId === target.sessionId);
    state.session = target;
    state.connectHostId = null;
    enterTermView(target.name || hostName(target.hostId));

    const term = ensureTerm();
    if (!term) return;
    applyTermSettings();

    // 同一会话且内容已渲染：只做尺寸适配与聚焦（缓冲为空时仍然重绘，避免残留空白）
    const hasContent = (() => {
      try {
        const buffer = term.buffer && term.buffer.active;
        return !buffer || buffer.length > 1;
      } catch {
        return true;
      }
    })();
    if (same && state.renderedSessionId === target.sessionId && state.termReady && hasContent) {
      try {
        state.fitTerm();
        term.focus();
      } catch {}
      return;
    }

    // 每次重新进入都按会话 ID 完整重绘，避免中途放弃后残留空白终端
    const my = (state.openGen += 1);
    state.renderedSessionId = target.sessionId;
    state.termReady = false;
    state.pending = [];
    try {
      term.reset();
    } catch {}

    let tail = { data: '', seq: 0 };
    try {
      tail = (await api.session.tail(target.sessionId)) || tail;
    } catch {}
    if (my !== state.openGen) return; // 已被更新的视图请求接管

    if (tail.data) term.write(tail.data);
    state.termReady = true;
    const rest = state.pending;
    state.pending = [];
    for (const chunk of rest) {
      if (!tail.seq || chunk.seq > tail.seq) term.write(chunk.data);
    }
    setTimeout(() => {
      try {
        state.fitTerm();
        term.focus();
      } catch {}
    }, 40);
  }

  // ---------------------------------------------------------------- 迷你命令面板
  function miniPaletteEntries(query) {
    const q = String(query || '').trim().toLowerCase();
    const items = [];
    state.hosts
      .filter((h) => !q || [h.name, h.host, h.username].join(' ').toLowerCase().includes(q))
      .slice(0, 8)
      .forEach((h) => {
        items.push({
          title: h.name || h.host,
          sub: (h.username || 'root') + '@' + h.host + ':' + (h.port || 22),
          run: () => {
            closeMiniPalette();
            connect(h.id);
          },
        });
      });
    const actions = [
      {
        title: '打开主窗口',
        sub: 'Ctrl+Alt+M',
        run: () => {
          closeMiniPalette();
          api.app.showMain().catch(() => {});
        },
      },
      {
        title: '打开设置',
        sub: '外观 / 终端 / 连接',
        run: () => {
          closeMiniPalette();
          api.app.openSettings('appearance').catch(() => {});
        },
      },
    ];
    actions
      .filter((a) => !q || (a.title + ' ' + a.sub).toLowerCase().includes(q))
      .forEach((a) => items.push(a));
    return items;
  }

  function renderMiniPalette() {
    const box = $('mini-palette-list');
    if (!box) return;
    const input = $('mini-palette-input');
    state.paletteItems = miniPaletteEntries(input ? input.value : '');
    if (state.paletteIndex >= state.paletteItems.length) {
      state.paletteIndex = Math.max(0, state.paletteItems.length - 1);
    }
    if (!state.paletteItems.length) {
      box.innerHTML = '<div class="mini-palette-empty">没有匹配的主机或操作</div>';
      return;
    }
    box.innerHTML = state.paletteItems
      .map(
        (item, index) =>
          '<button class="mini-palette-item ' + (index === state.paletteIndex ? 'active' : '') + '" data-index="' + index + '">' +
          '<span class="mini-palette-title">' + esc(item.title) + '</span>' +
          '<span class="mini-palette-sub">' + esc(item.sub || '') + '</span>' +
          '</button>'
      )
      .join('');
    const active = box.querySelector('.mini-palette-item.active');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
  }

  function openMiniPalette() {
    state.paletteOpen = true;
    state.paletteIndex = 0;
    $('mini-palette').classList.remove('hidden');
    const input = $('mini-palette-input');
    if (input) input.value = '';
    renderMiniPalette();
    if (input) input.focus();
  }

  function closeMiniPalette() {
    state.paletteOpen = false;
    $('mini-palette').classList.add('hidden');
    if (state.term && state.view === 'term') {
      try {
        state.term.focus();
      } catch {}
    }
  }

  function runMiniPaletteItem(index) {
    const item = state.paletteItems[index];
    if (!item) return;
    try {
      item.run();
    } catch {}
  }

  function bindMiniPalette() {
    const input = $('mini-palette-input');
    if (input) {
      input.addEventListener('input', () => {
        state.paletteIndex = 0;
        renderMiniPalette();
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          state.paletteIndex = Math.min(state.paletteIndex + 1, state.paletteItems.length - 1);
          renderMiniPalette();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          state.paletteIndex = Math.max(0, state.paletteIndex - 1);
          renderMiniPalette();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          runMiniPaletteItem(state.paletteIndex);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeMiniPalette();
        }
      });
    }
    const list = $('mini-palette-list');
    if (list) {
      list.addEventListener('click', (e) => {
        const item = e.target.closest('.mini-palette-item');
        if (item) runMiniPaletteItem(Number(item.dataset.index));
      });
    }
  }

  function syncPin() {
    const btn = $('mini-pin');
    if (!btn) return;
    btn.classList.toggle('on', state.pinned);
    btn.dataset.tip = state.pinned ? '取消置顶' : '置顶窗口';
  }

  async function loadHosts() {
    try {
      const data = await api.hosts.list();
      state.hosts = data.hosts || [];
    } catch {
      state.hosts = [];
    }
    render();
  }

  async function init() {
    try {
      state.settings = await api.settings.get();
      applyTheme(state.settings.theme);
      applyUiFont(((state.settings.ui || {}).fontFamily) || '');
    } catch {}

    try {
      state.pinned = Boolean(await api.app.miniTop());
    } catch {}

    $('mini-pin').addEventListener('click', async () => {
      const next = !state.pinned;
      try {
        state.pinned = Boolean(await api.app.setMiniTop(next));
      } catch {
        state.pinned = next;
      }
      syncPin();
    });
    syncPin();

    const aiBtn = $('mini-ai');
    if (aiBtn) {
      aiBtn.addEventListener('click', async () => {
        try {
          await api.app.openAi();
        } catch (err) {
          if (/设置/.test(err.message || '')) {
            api.app.openSettings('ai').catch(() => {});
          }
        }
      });
    }

    $('mini-hide').addEventListener('click', () => api.app.hideMini());
    $('mini-main').addEventListener('click', () => api.app.showMain().catch(() => {}));
    $('mini-settings').addEventListener('click', () => api.app.openSettings('appearance').catch(() => {}));
    $('mini-back').addEventListener('click', () => showList());

    $('mini-search').addEventListener('input', (e) => {
      state.filter = e.target.value;
      render();
    });

    bindMiniPalette();

    document.addEventListener('keydown', (e) => {
      const ctrl = e.ctrlKey || e.metaKey;
      // 轻量命令面板：从任意视图都能唤起
      if (ctrl && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (state.paletteOpen) closeMiniPalette();
        else openMiniPalette();
        return;
      }
      if (e.key === 'Escape') {
        if (state.paletteOpen) {
          e.preventDefault();
          closeMiniPalette();
          return;
        }
        // 终端/连接中的 Esc 交给远端程序，仅列表态用 Esc 收起窗口
        if (state.view === 'list') api.app.hideMini();
      }
    });

    api.hosts.onChanged(() => loadHosts());
    api.settings.onChanged((next) => {
      if (next) state.settings = next;
      applyTheme(next && next.theme);
      applyUiFont((next && next.ui && next.ui.fontFamily) || '');
      applyTermSettings();
    });

    api.ssh.onData((payload) => {
      if (!state.session || !payload || payload.sessionId !== state.session.sessionId) return;
      if (!state.termReady) {
        state.pending.push(payload);
        return;
      }
      if (state.term) state.term.write(payload.data);
    });

    api.app.onMiniStatus((payload) => {
      if (!payload || !payload.hostId) return;
      state.status[payload.hostId] = payload.status;
      const pendingHost = state.connectHostId === payload.hostId;
      if (payload.status === 'connected') {
        const known = {
          sessionId: payload.sessionId || (state.sessions[payload.hostId] || {}).sessionId,
          hostId: payload.hostId,
          name: hostName(payload.hostId),
        };
        if (known.sessionId) state.sessions[payload.hostId] = known;
        if (known.sessionId && (pendingHost || (state.view === 'term' && !state.session))) {
          openTerminal(known);
        } else if (!pendingHost) {
          flash('已连接 ' + hostName(payload.hostId));
        } else {
          render();
        }
      } else if (payload.status === 'error') {
        delete state.sessions[payload.hostId];
        if (pendingHost || (state.session && state.session.hostId === payload.hostId)) {
          showList();
        }
        flash(payload.message || '连接失败');
      } else if (payload.status === 'closed') {
        delete state.sessions[payload.hostId];
        if (pendingHost || (state.session && state.session.hostId === payload.hostId)) {
          showList();
        }
        flash(hostName(payload.hostId) + ' 已断开');
      } else render();
    });

    if (api.session) {
      api.session.onActive((session) => {
        if (!session || !session.sessionId) {
          state.sessions = {};
          if (state.session) showList();
          return;
        }
        const key = session.hostId || (state.session && state.session.hostId);
        const merged = {
          sessionId: session.sessionId,
          hostId: session.hostId || key || null,
          name: session.name || '',
        };
        if (key) state.sessions[key] = merged;
        if (state.session && state.session.sessionId === session.sessionId) {
          state.session = { ...state.session, ...merged };
          $('mini-title').textContent = state.session.name || APP_NAME;
          render();
          // 会话内容尚未渲染（例如上次进入被打断）时重新拉取一次
          if (state.renderedSessionId !== session.sessionId || !state.termReady) {
            openTerminal(state.session);
          }
          return;
        }
        // 已经在终端页时跟随主窗口切换会话；停留在主机列表时不打断用户
        if (state.view === 'term') openTerminal(merged);
      });
    }

    await loadHosts();

    if (api.session) {
      try {
        const active = await api.session.active();
        if (active && active.sessionId) openTerminal(active);
      } catch {}
    }
  }

  init();
})();
