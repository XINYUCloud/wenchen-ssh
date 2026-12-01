'use strict';

(function () {
  const api = window.wenchen;

  const THEMES = {
    'mono-dark': {
      background: '#0d0d10',
      foreground: '#e7e7ea',
      cursor: '#ffffff',
      cursorAccent: '#0a0a0c',
      selectionBackground: 'rgba(255,255,255,0.22)',
      black: '#1b1b1f',
      red: '#ff8f8f',
      green: '#a9e6c0',
      yellow: '#ffd79a',
      blue: '#a9c7ff',
      magenta: '#e0b8ff',
      cyan: '#9fe8e8',
      white: '#e7e7ea',
      brightBlack: '#707078',
      brightRed: '#ffb3b3',
      brightGreen: '#c4f2d3',
      brightYellow: '#ffe6bd',
      brightBlue: '#c5d9ff',
      brightMagenta: '#eed3ff',
      brightCyan: '#c6f6f6',
      brightWhite: '#ffffff',
    },
    'mono-light': {
      background: '#f7f7f8',
      foreground: '#17171a',
      cursor: '#0b0b0d',
      cursorAccent: '#ffffff',
      selectionBackground: 'rgba(0,0,0,0.14)',
      black: '#24242b',
      red: '#9c2020',
      green: '#14603a',
      yellow: '#6d4c00',
      blue: '#1d4380',
      magenta: '#5f2379',
      cyan: '#145f5f',
      // 浅色背景下的 ANSI white / brightWhite 必须映射为深色，否则远程 shell 的白字会看不见
      white: '#3f3f46',
      brightBlack: '#5b5b63',
      brightRed: '#c33a3a',
      brightGreen: '#1d7d49',
      brightYellow: '#8a6700',
      brightBlue: '#2f5fa8',
      brightMagenta: '#843aa6',
      brightCyan: '#228080',
      brightWhite: '#111114',
    },
    paper: {
      background: '#f5f4ef',
      foreground: '#22221f',
      cursor: '#1a1a17',
      cursorAccent: '#f4f4f0',
      selectionBackground: 'rgba(0,0,0,0.13)',
      black: '#2a2a25',
      red: '#8c2f24',
      green: '#3c6b35',
      yellow: '#7d6218',
      blue: '#2f4f7a',
      magenta: '#6c3b6b',
      cyan: '#2c6664',
      white: '#43413a',
      brightBlack: '#6a6a63',
      brightRed: '#a84433',
      brightGreen: '#4c8142',
      brightYellow: '#967921',
      brightBlue: '#3d6497',
      brightMagenta: '#895089',
      brightCyan: '#3a7d7a',
      brightWhite: '#14130f',
    },
    nord: {
      background: '#2e3440',
      foreground: '#d8dee9',
      cursor: '#d8dee9',
      cursorAccent: '#2e3440',
      selectionBackground: 'rgba(216,222,233,0.28)',
      black: '#3b4252',
      red: '#bf616a',
      green: '#a3be8c',
      yellow: '#ebcb8b',
      blue: '#81a1c1',
      magenta: '#b48ead',
      cyan: '#88c0d0',
      white: '#e5e9f0',
      brightBlack: '#4c566a',
      brightRed: '#bf616a',
      brightGreen: '#a3be8c',
      brightYellow: '#ebcb8b',
      brightBlue: '#81a1c1',
      brightMagenta: '#b48ead',
      brightCyan: '#8fbcbb',
      brightWhite: '#eceff4',
    },
    dracula: {
      background: '#282a36',
      foreground: '#f8f8f2',
      cursor: '#f8f8f2',
      cursorAccent: '#282a36',
      selectionBackground: 'rgba(248,248,242,0.25)',
      black: '#21222c',
      red: '#ff5555',
      green: '#50fa7b',
      yellow: '#f1fa8c',
      blue: '#bd93f9',
      magenta: '#ff79c6',
      cyan: '#8be9fd',
      white: '#f8f8f2',
      brightBlack: '#6272a4',
      brightRed: '#ff6e6e',
      brightGreen: '#69ff94',
      brightYellow: '#ffffa5',
      brightBlue: '#d6acff',
      brightMagenta: '#ff92df',
      brightCyan: '#a4ffff',
      brightWhite: '#ffffff',
    },
    'one-dark': {
      background: '#282c34',
      foreground: '#abb2bf',
      cursor: '#528bff',
      cursorAccent: '#282c34',
      selectionBackground: 'rgba(171,178,191,0.28)',
      black: '#282c34',
      red: '#e06c75',
      green: '#98c379',
      yellow: '#e5c07b',
      blue: '#61afef',
      magenta: '#c678dd',
      cyan: '#56b6c2',
      white: '#abb2bf',
      brightBlack: '#5c6370',
      brightRed: '#e06c75',
      brightGreen: '#98c379',
      brightYellow: '#e5c07b',
      brightBlue: '#61afef',
      brightMagenta: '#c678dd',
      brightCyan: '#56b6c2',
      brightWhite: '#ffffff',
    },
    'solarized-light': {
      background: '#fdf6e3',
      foreground: '#657b83',
      cursor: '#657b83',
      cursorAccent: '#fdf6e3',
      selectionBackground: 'rgba(101,123,131,0.24)',
      black: '#073642',
      red: '#dc322f',
      green: '#859900',
      yellow: '#b58900',
      blue: '#268bd2',
      magenta: '#d33682',
      cyan: '#2aa198',
      white: '#eee8d5',
      brightBlack: '#586e75',
      brightRed: '#cb4b16',
      brightGreen: '#859900',
      brightYellow: '#b58900',
      brightBlue: '#268bd2',
      brightMagenta: '#d33682',
      brightCyan: '#2aa198',
      brightWhite: '#fdf6e3',
    },
  };

  function resolveThemeName(name, uiTheme) {
    const light = uiTheme === 'light';
    if (name === 'auto') return light ? 'mono-light' : 'mono-dark';
    // 夜间界面下不使用浅色终端配色，否则整个终端会"反白"，看起来像反色
    if (!light && (name === 'mono-light' || name === 'paper' || name === 'solarized-light')) return 'mono-dark';
    return THEMES[name] ? name : light ? 'mono-light' : 'mono-dark';
  }

  function resolveTheme(name, uiTheme) {
    return THEMES[resolveThemeName(name, uiTheme)];
  }

  /**
   * 创建 xterm 终端视图，挂载到 .term-pane 容器。
   * 返回控制器：write / fit / focus / dispose / 搜索 / 上下文菜单。
   */
  function createTerminalView(options) {
    const { container, settings, onCommand, onToggleRecording, onPalette, onInput, onComplete, onGuard, onSelectionAi } = options;
    const termSettings = (settings && settings.terminal) || {};
    // 输出通道：SSH 会话直接走 api.ssh，本地终端由调用方注入 write
    const writeRaw = options.write || ((d) => api.ssh.write(options.sessionId, d).catch(() => {}));
    // PTY 只把 CR 当作确认键；LF 在部分 shell（Windows OpenSSH / fish 等）不会执行命令。
    // 统一把 CRLF / LF 归一化为 CR，避免多行命令粘贴后被拼接或完全不执行。
    const send = (d) => {
      const text = String(d ?? '').replace(/\r\n?/g, '\r').replace(/\n/g, '\r');
      if (!text) return;
      if (onInput) onInput(text);
      else writeRaw(text);
    };

    if (typeof window.Terminal !== 'function') {
      container.innerHTML =
        '<div class="panel-empty" style="padding-top:80px">终端组件未安装。<br/>请在项目目录执行 <b>npm install</b> 后重新启动。</div>';
      return null;
    }

    const host = document.createElement('div');
    host.style.cssText = 'position:absolute;inset:0;';
    container.prepend(host);

    const uiTheme = (settings && settings.theme) || 'dark';
    const term = new window.Terminal({
      fontFamily: termSettings.fontFamily,
      fontSize: termSettings.fontSize || 13.5,
      lineHeight: termSettings.lineHeight || 1.22,
      letterSpacing: 0,
      cursorStyle: termSettings.cursorStyle || 'bar',
      cursorBlink: termSettings.cursorBlink !== false,
      scrollback: termSettings.scrollback || 8000,
      allowTransparency: false,
      allowProposedApi: true,
      convertEol: false,
      macOptionIsMeta: true,
      rightClickSelectsWord: false,
      // 背景不透明后 xterm 才能做对比度自适应，避免浅色背景下出现白字
      minimumContrastRatio: 4.5,
      theme: resolveTheme(termSettings.theme || 'auto', uiTheme),
    });

    const fitAddon = new window.FitAddon.FitAddon();
    term.loadAddon(fitAddon);

    let searchAddon = null;
    if (window.SearchAddon && window.SearchAddon.SearchAddon) {
      searchAddon = new window.SearchAddon.SearchAddon();
      term.loadAddon(searchAddon);
    }

    if (window.Unicode11Addon && window.Unicode11Addon.Unicode11Addon) {
      try {
        const unicode = new window.Unicode11Addon.Unicode11Addon();
        term.loadAddon(unicode);
        term.unicode.activeVersion = '11';
      } catch {}
    }

    if (window.WebLinksAddon && window.WebLinksAddon.WebLinksAddon) {
      term.loadAddon(
        new window.WebLinksAddon.WebLinksAddon((event, uri) => {
          event.preventDefault();
          api.app.openExternal(uri).catch(() => {});
        })
      );
    }

    term.open(host);

    // 查找栏
    const findBar = document.createElement('div');
    findBar.className = 'term-findbar';
    findBar.innerHTML = `
      <input type="text" placeholder="在终端中搜索…" spellcheck="false" />
      <button type="button" class="find-toggle" data-find="case" title="区分大小写">Aa</button>
      <button type="button" class="find-toggle" data-find="regex" title="正则表达式">.*</button>
      <span class="find-count"></span>
      <button type="button" data-find="prev" title="上一个">${window.icon('chevronUp', 13)}</button>
      <button type="button" data-find="next" title="下一个">${window.icon('chevronDown', 13)}</button>
      <button type="button" data-find="close" title="关闭">${window.icon('x', 13)}</button>
    `;
    container.appendChild(findBar);
    const findInput = findBar.querySelector('input');
    const findCount = findBar.querySelector('.find-count');

    let currentInput = '';
    let closed = false;
    let recording = false;
    let findCase = false;
    let findRegex = false;

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      const ctrl = event.ctrlKey || event.metaKey;
      if (ctrl && event.shiftKey && (event.key === 'C' || event.key === 'c')) {
        const sel = term.getSelection();
        if (sel) {
          api.clipboard.writeText(sel);
          return false;
        }
      }
      if (ctrl && event.shiftKey && (event.key === 'V' || event.key === 'v')) {
        pasteFromClipboard();
        return false;
      }
      if (ctrl && !event.shiftKey && (event.key === 'F' || event.key === 'f')) {
        openFind();
        return false;
      }
      // Ctrl+K 交给应用打开命令面板，避免被 shell 当成 kill-line
      if (ctrl && !event.shiftKey && !event.altKey && (event.key === 'k' || event.key === 'K')) {
        if (onPalette) onPalette();
        return false;
      }
      // Tab 命令历史补全：只有本地历史/片段能匹配时才截获，否则交回 shell 的路径补全
      if (
        event.key === 'Tab' &&
        !ctrl &&
        !event.altKey &&
        !event.shiftKey &&
        onComplete &&
        termSettings.historyComplete !== false
      ) {
        const candidate = onComplete(currentInput);
        if (candidate) {
          const delta = '\u007f'.repeat(currentInput.length) + candidate;
          send(delta);
          currentInput = candidate;
          return false;
        }
      }
      if (event.key === 'Escape' && findBar.classList.contains('show')) {
        closeFind();
        return false;
      }
      return true;
    });

    /**
     * 命令行是否仍处于续行状态（shell 尚未执行，不会给出新的提示符）。
     * 覆盖两种常见写法：行尾反斜杠续行、未闭合的引号（含 heredoc 正文）。
     * 续行中的回车不能再被当成"一条命令结束"，否则历史与高危检测都会误判。
     */
    function isShellContinuation(line) {
      const s = String(line || '');
      let slashes = 0;
      for (let i = s.length - 1; i >= 0 && s[i] === '\\'; i -= 1) slashes += 1;
      if (slashes % 2 === 1) return true;
      let single = false;
      let double = false;
      for (let i = 0; i < s.length; i += 1) {
        const ch = s[i];
        if (ch === '\\') {
          i += 1;
          continue;
        }
        if (ch === "'" && !double) single = !single;
        else if (ch === '"' && !single) double = !double;
      }
      return single || double;
    }

    /** 按行分段处理输入：键盘 onData 与剪贴板粘贴共用，保证历史/拦截/续行判断一致。 */
    function feed(data) {
      const text = String(data ?? '')
        .replace(/\r\n?/g, '\r')
        .replace(/\n/g, '\r');
      let pos = 0;
      while (pos < text.length) {
        const cr = text.indexOf('\r', pos);
        const chunk = cr === -1 ? text.slice(pos) : text.slice(pos, cr + 1);
        pos = cr === -1 ? text.length : cr + 1;
        applyChunk(chunk);
      }
    }

    function applyChunk(chunk) {
      const hasEnter = chunk.endsWith('\r');
      const body = hasEnter ? chunk.slice(0, -1) : chunk;

      // 先累积行缓冲，回车时才能拿到"正在输入的完整命令"
      for (const ch of body) {
        if (ch === '\u007f' || ch === '\b') currentInput = currentInput.slice(0, -1);
        else if (ch === '\u0003' || ch === '\u0015') currentInput = '';
        else if (ch >= ' ' && currentInput.length < 2000) currentInput += ch;
      }

      if (hasEnter) {
        const command = currentInput.trim();
        // 回车前拦截（高危命令二次确认）：onGuard 返回 false 表示应用接管，
        // 确认后会自行补发回车，取消时发 Ctrl+U 清行。续行中的回车不拦截。
        if (command && !isShellContinuation(currentInput) && onGuard && onGuard(command) === false) {
          currentInput = '';
          return;
        }
      }

      send(chunk);

      if (hasEnter) {
        if (isShellContinuation(currentInput)) {
          // 反斜杠续行 / 未闭合引号：shell 仍在等待后续输入，保留缓冲并记住换行
          currentInput += '\n';
        } else {
          const command = currentInput.trim();
          if (command && onCommand) onCommand(command);
          currentInput = '';
        }
      }
    }

    term.onData((data) => feed(data));

    term.onSelectionChange(() => {
      if (termSettings.copyOnSelect && term.getSelection()) {
        api.clipboard.writeText(term.getSelection());
      }
    });

    // 右键菜单
    host.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      const hasSelection = Boolean(term.getSelection());
      window.UI.contextMenu(event.clientX, event.clientY, [
        {
          label: '复制',
          icon: 'copy',
          action: async () => {
            if (hasSelection) await window.UI.copyText(term.getSelection());
          },
        },
        { label: '粘贴', icon: 'files', action: pasteFromClipboard },
        { label: '全选', icon: 'list', action: () => term.selectAll() },
        { sep: true },
        { label: '查找…', icon: 'search', action: openFind },
        { label: '清屏', icon: 'refresh', action: () => term.clear() },
        ...(onSelectionAi && hasSelection
          ? [{ label: 'AI 解释选中内容', icon: 'sparkle', action: () => onSelectionAi(term.getSelection()) }]
          : []),
        { sep: true },
        {
          label: recording ? '停止录制会话' : '开始录制会话',
          icon: 'activity',
          action: () => onToggleRecording && onToggleRecording(!recording),
        },
      ]);
    });

    async function pasteFromClipboard() {
      const text = api.clipboard.readText();
      if (!text) return;
      if (termSettings.confirmMultilinePaste && text.includes('\n')) {
        const ok = await window.UI.confirmDialog({
          title: '粘贴多行内容？',
          message: `即将粘贴 ${text.split('\n').length} 行内容，其中可能包含会被立即执行的命令。确认粘贴到当前终端？`,
          okText: '粘贴',
        });
        if (!ok) return;
      }
      // 与键盘输入走同一条链路：换行归一化、命令历史、高危拦截、续行判断全部生效
      feed(text);
    }

    function openFind() {
      findBar.classList.add('show');
      findInput.focus();
      findInput.select();
      if (findInput.value && searchAddon) searchNext(findInput.value, true);
    }

    function closeFind() {
      findBar.classList.remove('show');
      if (searchAddon) searchAddon.clearDecorations();
      term.focus();
    }

    function searchNext(query, incremental = false) {
      if (!searchAddon || !query) return;
      try {
        searchAddon.findNext(query, { incremental, caseSensitive: findCase, regex: findRegex });
      } catch {
        findCount.textContent = '正则无效';
      }
    }

    function searchPrev(query) {
      if (!searchAddon || !query) return;
      try {
        searchAddon.findPrevious(query, { caseSensitive: findCase, regex: findRegex });
      } catch {
        findCount.textContent = '正则无效';
      }
    }

    const caseBtn = findBar.querySelector('[data-find="case"]');
    const regexBtn = findBar.querySelector('[data-find="regex"]');
    caseBtn.addEventListener('click', () => {
      findCase = !findCase;
      caseBtn.classList.toggle('on', findCase);
      if (findInput.value) searchNext(findInput.value, true);
    });
    regexBtn.addEventListener('click', () => {
      findRegex = !findRegex;
      regexBtn.classList.toggle('on', findRegex);
      if (findInput.value) searchNext(findInput.value, true);
    });

    findInput.addEventListener('input', () => {
      if (!findInput.value) {
        findCount.textContent = '';
        if (searchAddon) searchAddon.clearDecorations();
        return;
      }
      searchNext(findInput.value, true);
      findCount.textContent = '';
    });
    findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) searchPrev(findInput.value);
        else searchNext(findInput.value, false);
      }
      if (e.key === 'Escape') closeFind();
    });
    findBar.querySelector('[data-find="next"]').addEventListener('click', () => searchNext(findInput.value, false));
    findBar.querySelector('[data-find="prev"]').addEventListener('click', () => searchPrev(findInput.value));
    findBar.querySelector('[data-find="close"]').addEventListener('click', closeFind);

    function fit() {
      if (closed) return;
      try {
        fitAddon.fit();
        const { cols, rows } = term;
        if (options.sessionId) api.ssh.resize(options.sessionId, cols, rows).catch(() => {});
      } catch {}
    }

    const ro = new ResizeObserver(() => fit());
    ro.observe(container);
    setTimeout(fit, 60);

    function write(data) {
      if (closed) return;
      term.write(data);
    }

    function dispose() {
      if (closed) return;
      closed = true;
      ro.disconnect();
      try {
        term.dispose();
      } catch {}
      host.remove();
      findBar.remove();
    }

    function setRecording(on) {
      recording = Boolean(on);
      container.classList.toggle('recording', recording);
    }

    function updateSettings(next) {
      const t = (next && next.terminal) || termSettings;
      term.options.fontSize = t.fontSize || 13.5;
      term.options.fontFamily = t.fontFamily;
      term.options.lineHeight = t.lineHeight || 1.22;
      term.options.cursorStyle = t.cursorStyle || 'bar';
      term.options.cursorBlink = t.cursorBlink !== false;
      const nextUiTheme = (next && next.theme) || uiTheme;
      term.options.theme = resolveTheme(t.theme || 'auto', nextUiTheme === 'light' ? 'light' : 'dark');
      fit();
    }

    return { term, fit, focus: () => term.focus(), write, dispose, openFind, closeFind, setRecording, updateSettings };
  }

  window.TerminalView = { createTerminalView, THEMES, resolveTheme };
})();
