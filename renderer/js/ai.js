'use strict';

(function () {
  const api = window.wenchen;
  const UI = window.UI;
  const $ = (id) => document.getElementById(id);
  const esc = (v) => UI.escapeHtml(v);

  const STORE_KEY = 'wenchen.ai.chat.v1';
  const APPROVAL_LABEL = { manual: '手动审批', assistant: '助手审批', none: '无需审批' };
  const TOOL_LABEL = {
    list_hosts: '查询已保存主机',
    list_sessions: '查询已连接会话',
    ask_user: '向你确认',
    cloud_status: '查看云端状态',
    list_panels: '查询面板列表',
    panel_query: '查询面板信息',
    list_ftp_servers: '查询 FTP 连接',
    ftp_list: 'FTP 列目录',
    // connect_host / cloud_push / cloud_pull / run_command 不在此表：
    // 它们会发 tool-running（命令行或审批卡片），tool-start 再加一行就会重复、
    // 而且那行会永远停在「执行中」
  };

  const state = {
    config: null,
    wire: [], // 发给主进程的上下文（OpenAI 消息格式）
    view: [], // 界面展示项
    busy: false,
    pinned: true,
    stream: null, // { item, buf, shown, timer }
    reason: null, // 正在输出的思考块
    gen: 0, // 对话代次：清空时自增，用于作废在途请求
    mute: false, // 生成中清空后静默丢弃后续事件
    answerDone: false, // 本轮已收尾：迟到的流式事件一律丢弃
    models: null,
    modelLoading: false,
  };

  // ---------------------------------------------------------------- 外观
  async function applyTheme() {
    try {
      const settings = await api.settings.get();
      document.documentElement.dataset.theme = settings.theme === 'light' ? 'light' : 'dark';
      applyUiFont(((settings.ui || {}).fontFamily) || '');
    } catch {}
  }

  function applyUiFont(font) {
    const root = document.documentElement;
    const clean = String(font || '').replace(/["\\]/g, '').trim();
    if (clean) root.style.setProperty('--font-ui', '"' + clean + '", "Segoe UI", "Microsoft YaHei", sans-serif');
    else root.style.removeProperty('--font-ui');
  }

  // ---------------------------------------------------------------- 简易 Markdown
  function inlineMd(text) {
    return esc(text)
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/^\s*[-*]\s+/gm, '• ');
  }

  /** 支持流式过程中的「未闭合代码块」：奇数段时最后一段按代码块渲染 */
  function md(text) {
    const raw = String(text == null ? '' : text);
    const parts = raw.split('```');
    const unclosed = parts.length % 2 === 0;
    let out = '';
    parts.forEach((chunk, index) => {
      const isFence = index % 2 === 1 || (unclosed && index === parts.length - 1);
      if (isFence) {
        const body = chunk.replace(/^[a-zA-Z0-9_+#.-]*\r?\n/, '').replace(/\s+$/, '');
        out += '<pre><code>' + esc(body) + '</code></pre>';
      } else {
        // 代码块前后的多余空行收掉，避免气泡里出现大片留白
        out += inlineMd(chunk.replace(/\n+$/, ''));
      }
    });
    return out;
  }

  // ---------------------------------------------------------------- 渲染
  function render() {
    const box = $('ai-chat');
    if (!box) return;
    if (!state.view.length) {
      box.innerHTML =
        '<div class="ai-empty"><b>有什么可以帮你？</b><br>比如：看看本机磁盘占用、列出我的服务器、<br>在服务器上查一下 Nginx 状态、同步一下云端备份。</div>';
      return;
    }
    box.innerHTML = state.view.map(renderItem).join('');
    scrollBottom();
  }

  function renderItem(item) {
    if (item.kind === 'user') {
      return '<div class="ai-msg user"><div class="ai-bubble">' + esc(item.text) + '</div></div>';
    }
    if (item.kind === 'bot') {
      return (
        '<div class="ai-msg bot" data-stream="' + (item.streaming ? '1' : '0') + '">' +
        '<div class="ai-bubble' + (item.streaming ? ' streaming' : '') + '">' + md(item.text) + '</div>' +
        '</div>'
      );
    }
    if (item.kind === 'compare') {
      return (
        '<div class="ai-compare-grid">' +
        (item.results || [])
          .map(
            (r) =>
              '<div class="ai-compare-col"><div class="ai-compare-head">' +
              esc(r.model) +
              (r.ms ? ' · ' + (r.ms / 1000).toFixed(1) + 's' : '') +
              '</div><div class="ai-compare-body">' +
              (r.error ? '<em class="ai-compare-err">' + esc(r.error) + '</em>' : md(r.text || '')) +
              '</div></div>'
          )
          .join('') +
        '</div>'
      );
    }
    if (item.kind === 'reasoning') {
      // 「正在思考…」只在本轮真的还在跑时显示；结束后一律显示思考用时，
      // 避免事件迟到/漏收导致状态永远停在「正在思考…」
      const active = Boolean(item.open) && state.busy;
      const ms = item.ms || (item.startAt ? Date.now() - item.startAt : 0);
      const label = active ? '正在思考…' : ms < 100 ? '已思考不到 0.1 秒' : '已思考 ' + (ms / 1000).toFixed(1) + ' 秒';
      const rid = ensureRid(item);
      return (
        '<div class="ai-reason' + (item.open ? ' open' : '') + '" data-reason="' + rid + '">' +
        '<button class="ai-reason-head" type="button" data-reason-toggle="' + rid + '">' +
        '<svg class="ai-reason-chev" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>' +
        '<span>思考过程</span><em>' + esc(label) + '</em>' +
        '</button>' +
        '<div class="ai-reason-body">' + esc(item.text || '').replace(/\n/g, '<br>') + '</div>' +
        '</div>'
      );
    }
    if (item.kind === 'note') {
      return '<div class="ai-tool' + (item.error ? ' fail' : '') + '"><span class="ai-tool-note">' + esc(item.text) + '</span></div>';
    }
    if (item.kind === 'thinking') {
      return '<div class="ai-tool"><span class="ai-thinking">正在思考<i></i><i></i><i></i></span></div>';
    }
    if (item.kind === 'tool') {
      const cls = item.state === 'ok' ? ' ok' : item.state === 'fail' ? ' fail' : '';
      return (
        '<div class="ai-tool' + cls + '">' +
        '<span class="ai-tool-name">' + esc(item.label ? item.label + ' · ' : '') + esc(item.text) + '</span>' +
        (item.note ? '<span class="ai-tool-note">' + esc(item.note) + '</span>' : '') +
        '</div>'
      );
    }
    if (item.kind === 'choice') {
      const answered = item.state !== 'pending';
      return (
        '<div class="ai-choice' + (answered ? ' done' : '') + '" data-choice="' + esc(item.id) + '">' +
        '<div class="ai-choice-head">' +
        '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4a8 8 0 0 1 8 8c0 4-3 6-5 6h-2"/><path d="M12 20h.01"/><path d="M12 15a3 3 0 1 1 3-3"/></svg>' +
        '<span>' + esc(answered ? '已选择' : '需要你确认') + '</span>' +
        '</div>' +
        '<div class="ai-choice-q">' + esc(item.question) + '</div>' +
        (answered
          ? '<div class="ai-choice-picked">' + esc(item.value || '（未选择）') + '</div>'
          : '<div class="ai-choice-opts">' +
            (item.options || [])
              .map(
                (opt, i) =>
                  '<button class="ai-choice-opt" type="button" data-choice-opt="' + i + '">' +
                  '<span class="ai-choice-opt-label">' + esc(opt.label) + '</span>' +
                  (opt.description ? '<em>' + esc(opt.description) + '</em>' : '') +
                  '</button>'
              )
              .join('') +
            '</div>' +
            (item.allowFreeText === false
              ? ''
              : '<div class="ai-choice-free">' +
                '<input class="ai-choice-input" data-choice-input="' + esc(item.id) + '" placeholder="或者直接输入…" spellcheck="false" />' +
                '<button class="btn sm" data-choice-send="' + esc(item.id) + '">发送</button>' +
                '</div>')) +
        '</div>'
      );
    }
    if (item.kind === 'approval') {
      const done = item.state !== 'pending';
      // 已决的审批折叠成一行执行记录（点开看用途/完整命令），
      // 不再与下面的工具行把同一条命令重复展示两遍——聊天不再被刷屏
      if (done) {
        const headShort =
          item.state === 'allowed' ? '允许执行' : item.state === 'denied' ? '拒绝执行' : '超时取消';
        const icon =
          item.state === 'allowed'
            ? '<svg class="ai-approval-ico ok" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7"/></svg>'
            : '<svg class="ai-approval-ico fail" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
        const execText =
          item.exec === 'run' ? '执行中' : item.exec === 'ok' ? '已完成' : item.exec === 'fail' ? item.execNote || '执行失败' : item.execNote || '';
        const execCls = item.exec === 'run' ? ' run' : item.exec === 'ok' ? ' ok' : item.exec === 'fail' ? ' fail' : '';
        return (
          '<div class="ai-approval done' + (item.expanded ? ' expanded' : '') + '" data-apr="' + esc(item.id) + '">' +
          '<button class="ai-approval-line" type="button" data-apr-toggle="' + esc(item.id) + '" title="点击展开详情">' +
          icon +
          '<span class="ai-approval-state">' + esc(headShort) + '</span>' +
          (item.label ? '<span class="ai-approval-lbl">' + esc(item.label) + '</span>' : '') +
          '<span class="ai-approval-cmd1">' + esc(item.command) + '</span>' +
          (execText ? '<span class="ai-approval-exec' + execCls + '">' + esc(execText) + '</span>' : '') +
          '</button>' +
          (item.expanded
            ? '<div class="ai-approval-detail">' +
              '<div class="ai-approval-cmd">' + esc(item.command) + '</div>' +
              (item.explanation ? '<div class="ai-approval-why"><em>用途：</em>' + esc(item.explanation) + '</div>' : '') +
              '</div>'
            : '') +
          '</div>'
        );
      }
      return (
        '<div class="ai-approval" data-apr="' + esc(item.id) + '">' +
        '<div class="ai-approval-head">' +
        '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4l8 14H4z"/><path d="M12 10v4M12 16.5h.01"/></svg>' +
        '<span>需要你确认后才会执行</span>' +
        '<span class="ai-tool-note">' + esc(item.label || '') + '</span>' +
        '</div>' +
        '<div class="ai-approval-cmd">' + esc(item.command) + '</div>' +
        (item.explanation ? '<div class="ai-approval-why"><em>用途：</em>' + esc(item.explanation) + '</div>' : '') +
        '<div class="ai-approval-ops">' +
        '<button class="btn" data-apr-deny="' + esc(item.id) + '">拒绝</button>' +
        '<button class="btn primary" data-apr-allow="' + esc(item.id) + '">允许执行</button>' +
        '</div>' +
        '</div>'
      );
    }
    return '';
  }

  let stickBottom = true;
  function scrollBottom(force) {
    const box = $('ai-chat');
    if (!box) return;
    if (force || stickBottom) box.scrollTop = box.scrollHeight;
  }

  // ---------------------------------------------------------------- 流式渲染
  /** 归一化文本：用于判断两段回答是否「同一段」 */
  function normText(text) {
    return String(text == null ? '' : text)
      .replace(/\r\n/g, '\n')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** 本轮（最后一条用户消息之后）最后一个回答气泡 */
  function lastBotOfTurn() {
    let start = 0;
    for (let i = state.view.length - 1; i >= 0; i -= 1) {
      if (state.view[i].kind === 'user') {
        start = i + 1;
        break;
      }
    }
    for (let i = state.view.length - 1; i >= start; i -= 1) {
      if (state.view[i].kind === 'bot') return state.view[i];
    }
    return null;
  }

  /**
   * 收下一条「最终回答」。
   * 同一轮里若已经存在内容完全相同的回答气泡，就更新它而不是再追加一个——
   * 模型在工具调用前后把同一段总结说了两遍、或 step-done 与 invoke 返回重复落到界面时，
   * 都会命中这里，避免出现两个一模一样的回复。
   */
  function acceptAnswer(text) {
    const clean = String(text == null ? '' : text).trim();
    if (!clean) return null;
    const target = lastBotOfTurn();
    if (target && !target.streaming && normText(target.text) === normText(clean)) {
      target.text = clean;
      return target;
    }
    const item = { kind: 'bot', text: clean };
    state.view.push(item);
    return item;
  }

  /**  finalized 气泡若与上一个相邻回答同文，则去掉较早的那个 */
  function dropDuplicateBefore(item) {
    const idx = state.view.indexOf(item);
    if (idx <= 0) return;
    const prev = state.view[idx - 1];
    if (prev && prev.kind === 'bot' && !prev.streaming && normText(prev.text) === normText(item.text)) {
      state.view.splice(idx - 1, 1);
    }
  }

  function ensureStream() {
    if (state.stream) return state.stream;
    const item = { kind: 'bot', text: '', streaming: true };
    state.view.push(item);
    const stream = { item, buf: '', shown: 0, timer: null };
    state.stream = stream;
    stream.timer = setInterval(tickStream, 24);
    render();
    return stream;
  }

  function dropThinking() {
    if (state.view.some((v) => v.kind === 'thinking')) {
      state.view = state.view.filter((v) => v.kind !== 'thinking');
    }
  }

  function pushDelta(text) {
    dropThinking();
    collapseReasoning();
    const stream = ensureStream();
    stream.buf += String(text || '');
    tickStream();
  }

  /** 仿打字机：每帧吐出一点，长回答自动加速追赶 */
  function tickStream() {
    const stream = state.stream;
    if (!stream) return;
    const pending = stream.buf.length - stream.shown;
    if (pending <= 0) return;
    const step = Math.max(1, Math.ceil(pending / 10));
    stream.shown = Math.min(stream.buf.length, stream.shown + step);
    paintStream();
  }

  /** 重绘正在输出的气泡：最后几个字符带高斯模糊，随后变清晰 */
  function paintStream() {
    const stream = state.stream;
    if (!stream) return;
    const holder = document.querySelector('[data-stream="1"] .ai-bubble');
    if (!holder) {
      render();
      return;
    }
    const visible = stream.buf.slice(0, stream.shown);
    const FRESH = 14;
    const head = visible.length > FRESH ? visible.slice(0, visible.length - FRESH) : '';
    const tail = visible.length > FRESH ? visible.slice(-FRESH) : visible;
    holder.innerHTML = md(head) + (tail ? '<span class="ai-fresh">' + esc(tail) + '</span>' : '');
    stream.item.text = visible;
    scrollBottom();
  }

  function finishStream(finalText) {
    const stream = state.stream;
    if (!stream) {
      // 没有流式气泡（事件迟到或网关没回流）：把最终文本落成气泡，同样做去重
      if (typeof finalText === 'string' && finalText.trim()) {
        const item = acceptAnswer(finalText);
        if (item) {
          dropDuplicateBefore(item);
          render();
          scrollBottom(true);
          persist();
        }
      }
      return;
    }
    clearInterval(stream.timer);
    if (typeof finalText === 'string' && finalText) stream.buf = finalText;
    stream.item.text = stream.buf;
    stream.item.streaming = false;
    state.stream = null;
    if (!stream.buf.trim()) {
      state.view = state.view.filter((v) => v !== stream.item);
    } else {
      // 和上一条完全一样就并成一条，别把同一段话显示两遍
      const twin = lastBotOfTurn();
      if (twin && twin !== stream.item && !twin.streaming && normText(twin.text) === normText(stream.item.text)) {
        state.view = state.view.filter((v) => v !== twin);
      }
      dropDuplicateBefore(stream.item);
    }
    render();
    scrollBottom(true);
    persist();
  }

  // ---------------------------------------------------------------- 思考过程
  /** 每块思考都有自己的 id：实时更新时必须只改「当前这块」，
      早先按 [data-reason="1"] 取第一个节点，结果后续思考的正文全被写进了历史块，
      当前块看起来一直空着（折叠再展开触发整体重绘才显示），也就是「不实时」的根因 */
  let reasonSeq = 0;
  function ensureRid(item) {
    if (!item.rid) item.rid = 'r' + (reasonSeq += 1);
    return item.rid;
  }

  function pushReasoning(text) {
    dropThinking();
    const chunk = String(text || '');
    if (!state.reason) {
      const item = { kind: 'reasoning', text: chunk, open: true, startAt: Date.now(), ms: 0 };
      ensureRid(item);
      state.view.push(item);
      state.reason = item;
      render();
      scrollBottom();
      return;
    }
    state.reason.text += chunk;
    // 局部更新当前这一块，避免整屏重排（同时保证首帧就能看到文字）
    const el = document.querySelector('[data-reason="' + ensureRid(state.reason) + '"] .ai-reason-body');
    if (el) {
      el.textContent = state.reason.text;
      el.scrollTop = el.scrollHeight;
      scrollBottom();
    } else {
      render();
    }
  }

  function collapseReasoning() {
    const item = state.reason;
    if (!item) return;
    item.open = false;
    item.ms = Date.now() - item.startAt;
    state.reason = null;
    render();
  }

  function flushReasoning() {
    if (state.reason) collapseReasoning();
  }

  // ---------------------------------------------------------------- 工具与审批
  function pushTool(text, label, status = 'run', note = '') {
    state.view.push({ kind: 'tool', text, label, state: status, note });
  }

  function lastRunningTool() {
    for (let i = state.view.length - 1; i >= 0; i -= 1) {
      if (state.view[i].kind === 'tool' && state.view[i].state === 'run') return state.view[i];
    }
    return null;
  }

  /** 找本轮里和这条命令对应的审批卡片（命令已获准时把执行状态挂到卡片上，不再另起工具行） */
  function findApprovalFor(command) {
    const key = normText(command);
    if (!key) return null;
    for (let i = state.view.length - 1; i >= 0; i -= 1) {
      const v = state.view[i];
      if (v.kind === 'user') break;
      // 不限制 state：pending（还没点）或 allowed（已点）都算同一条命令的卡片，
      // 避免出现「卡片 + 同命令工具行」并存的情况
      if (v.kind === 'approval' && normText(v.command) === key) return v;
    }
    return null;
  }

  /** 当前「执行中」的审批卡片（工具串行执行，最多一张） */
  function lastRunningApproval() {
    for (let i = state.view.length - 1; i >= 0; i -= 1) {
      const v = state.view[i];
      if (v.kind === 'user') break;
      if (v.kind === 'approval' && v.state === 'allowed' && v.exec === 'run') return v;
    }
    return null;
  }

  function onAiEvent(evt) {
    if (!evt || !evt.type) return;
    // 生成过程中被「清空对话」：静默丢弃后续事件，并把挂起的审批/选择自动回绝，避免主进程空等
    if (state.mute) {
      if (evt.type === 'approval-request') api.ai.approve(evt.id, false).catch(() => {});
      if (evt.type === 'choice-request') api.ai.choose(evt.id, '（对话已清空）').catch(() => {});
      return;
    }
    // 本轮已经收尾（invoke 先于事件返回）：迟到的流式分片会让回答重复出现，直接丢弃
    if (
      state.answerDone &&
      (evt.type === 'delta' || evt.type === 'reasoning' || evt.type === 'step-start' || evt.type === 'step-done')
    ) {
      return;
    }
    if (evt.type === 'reasoning') {
      pushReasoning(evt.text);
      return;
    }
    if (evt.type === 'delta') {
      pushDelta(evt.text);
      return;
    }
    if (evt.type === 'step-done') {
      flushReasoning();
      finishStream(evt.text);
      return;
    }
    if (evt.type === 'tool-start') {
      const text = TOOL_LABEL[evt.name];
      if (text) {
        dropThinking();
        pushTool(text);
        render();
      }
    } else if (evt.type === 'tool-running') {
      // 不再把「无需审批，已直接执行」之类的审批尾巴挂在工具行末尾；
      // 命令类工具若有审批卡片，执行状态直接挂到卡片上（避免同一条命令显示两遍）
      const card = findApprovalFor(evt.command);
      if (card) {
        card.exec = 'run';
        render();
      } else {
        pushTool(evt.command || '', evt.label || '', 'run', '');
        render();
        scrollBottom();
      }
    } else if (evt.type === 'tool-done') {
      const card = lastRunningApproval() || findApprovalFor(evt.command);
      if (card) {
        card.exec = evt.ok ? 'ok' : 'fail';
        if (evt.denied) {
          card.exec = '';
          card.execNote = '';
        }
        render();
        return;
      }
      const item = lastRunningTool();
      if (item) {
        item.state = evt.ok ? 'ok' : 'fail';
        if (evt.denied) item.note = '已取消';
      } else if (!evt.denied) {
        // 被拒绝的命令不再补一条「已取消」工具行：审批卡片上已经写着拒绝执行
        pushTool(evt.command || TOOL_LABEL[evt.name] || '工具调用', '', evt.ok ? 'ok' : 'fail');
      }
      render();
    } else if (evt.type === 'approval-checking') {
      state.view.push({ kind: 'note', text: '助手正在评估这条命令的风险…' });
      render();
    } else if (evt.type === 'approval-checked') {
      state.view.push({ kind: 'note', text: '需人工确认：' + (evt.reason || '风险不确定') });
      render();
    } else if (evt.type === 'choice-request') {
      dropThinking();
      flushReasoning();
      state.view.push({
        kind: 'choice',
        id: evt.id,
        question: evt.question,
        options: Array.isArray(evt.options) ? evt.options : [],
        allowFreeText: evt.allowFreeText !== false,
        state: 'pending',
        value: '',
      });
      render();
      scrollBottom(true);
    } else if (evt.type === 'choice-result') {
      const item = state.view.find((v) => v.kind === 'choice' && v.id === evt.id);
      if (item && item.state === 'pending') {
        item.state = evt.timeout ? 'timeout' : 'answered';
        item.value = evt.value || '';
      }
      render();
    } else if (evt.type === 'approval-request') {
      dropThinking();
      flushReasoning();
      state.view.push({
        kind: 'approval',
        id: evt.id,
        command: evt.command,
        explanation: evt.explanation,
        label: evt.label,
        state: 'pending',
      });
      render();
      scrollBottom(true);
    } else if (evt.type === 'approval-result') {
      const item = state.view.find((v) => v.kind === 'approval' && v.id === evt.id);
      if (item && item.state === 'pending') item.state = evt.allow ? 'allowed' : evt.timeout ? 'timeout' : 'denied';
      render();
    } else if (evt.type === 'heartbeat') {
      // 后台保活：工具/命令执行再久，也告诉你任务还活着、卡在哪一步
      if (state.busy) {
        const phase = evt.phase === 'model' ? '（正在等待模型回复）' : evt.phase === 'tool' ? '（正在执行工具/命令）' : '';
        $('ai-status').textContent = '仍在处理… 已 ' + (evt.elapsed || 0) + ' 秒' + phase;
      }
    } else if (evt.type === 'step-retry') {
      // 模型响应被截断/停滞，主进程正在重来一次：丢掉半截气泡，等完整回复
      if (state.stream) {
        clearInterval(state.stream.timer);
        state.view = state.view.filter((v) => v !== state.stream.item);
        state.stream = null;
      }
      render();
    } else if (evt.type === 'done') {
      // 后台任务收尾（含窗口重载后的补发）：确保回答最终落到界面上
      dropThinking();
      flushReasoning();
      if (state.stream) finishStream(state.stream.buf);
      if (evt.ok && evt.reply) {
        const last = lastBotOfTurn();
        if (!last) acceptAnswer(evt.reply);
        else if (normText(evt.reply).startsWith(normText(last.text)) && normText(last.text) !== normText(evt.reply)) {
          last.text = evt.reply;
        }
        if (Array.isArray(evt.messages) && evt.messages.length) state.wire = evt.messages;
      } else if (!evt.ok && evt.error) {
        // 失败要让人看见：无论此刻是否还在忙碌（窗口重载/超时收尾都会走这里）
        const note = '出错了：' + evt.error;
        if (!state.view.some((v) => v.kind === 'note' && v.error && normText(v.text) === normText(note))) {
          state.view.push({ kind: 'note', text: note, error: true });
        }
      }
      setBusy(false);
      render();
      persist();
    }
  }

  async function chooseAnswer(item, value) {
    if (!item || item.state !== 'pending') return;
    item.state = 'answered';
    item.value = value;
    render();
    try {
      await api.ai.choose(item.id, value);
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function decide(id, allow) {
    const item = state.view.find((v) => v.kind === 'approval' && v.id === id);
    if (item) {
      item.state = allow ? 'allowed' : 'denied';
      render();
    }
    try {
      await api.ai.approve(id, allow);
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  // ---------------------------------------------------------------- 发送
  function setBusy(busy) {
    state.busy = busy;
    $('ai-send').disabled = busy;
    $('ai-input').disabled = busy;
    $('ai-status').textContent = busy ? '正在处理…' : '';
  }

  async function send() {
    const input = $('ai-input');
    const text = input.value.trim();
    if (!text || state.busy) return;
    if (!state.config || !state.config.ready) {
      showGate(true);
      return;
    }
    input.value = '';
    autoGrow();
    stickBottom = true;
    state.answerDone = false;
    state.view.push({ kind: 'user', text });
    state.view.push({ kind: 'thinking' });
    render();
    persist();
    setBusy(true);
    state.wire.push({ role: 'user', content: text });
    const gen = state.gen;
    try {
      const res = await api.ai.chat({ messages: state.wire.slice(0, -1), text });
      // 期间对话被清空：本次结果作废，直接收起忙碌状态
      if (gen !== state.gen) return;
      state.answerDone = true;
      state.wire = Array.isArray(res.messages) ? res.messages : [];
      state.view = state.view.filter((v) => v.kind !== 'thinking');
      flushReasoning();
      if (state.stream) finishStream(state.stream.buf);
      // 兜底：主进程没推 step-done（例如网关不回流）时用返回值补一条；同文不重复追加
      const reply = String(res.reply || '').trim();
      if (reply) {
        const last = lastBotOfTurn();
        if (!last) {
          acceptAnswer(reply);
        } else if (normText(last.text) !== normText(reply) && normText(reply).startsWith(normText(last.text))) {
          // 流式被截断时用权威全文补齐，而不是再贴一个气泡
          last.text = reply;
        }
      }
    } catch (err) {
      if (gen !== state.gen) return;
      state.answerDone = true;
      state.view = state.view.filter((v) => v.kind !== 'thinking');
      flushReasoning();
      if (state.stream) finishStream(state.stream.buf);
      state.view.push({ kind: 'note', text: '出错了：' + err.message, error: true });
    } finally {
      state.answerDone = true;
      state.mute = false;
      flushReasoning(); // 兜底收起思考块，避免状态停在「正在思考…」
      setBusy(false);
      render();
      persist();
      input.focus();
    }
  }

  // ---------------------------------------------------------------- 模型切换
  function modelPopVisible() {
    return !$('ai-model-pop').classList.contains('hidden');
  }

  function closeModelPop() {
    $('ai-model-pop').classList.add('hidden');
  }

  function renderModelList(keyword) {
    const list = $('ai-model-list');
    const kw = String(keyword || '').trim().toLowerCase();
    const models = state.models || [];
    const rows = kw ? models.filter((m) => m.toLowerCase().includes(kw)) : models;
    if (!rows.length) {
      list.innerHTML = '<div class="ai-model-empty">' + (kw ? '没有匹配的模型' : '暂无可用模型') + '</div>';
      return;
    }
    const current = (state.config && state.config.model) || '';
    list.innerHTML = rows
      .slice(0, 300)
      .map(
        (m) =>
          '<button class="ai-model-item' + (m === current ? ' active' : '') + '" data-model="' + esc(m) + '" type="button">' +
          '<span>' + esc(m) + '</span>' +
          (m === current
            ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7"/></svg>'
            : '') +
          '</button>'
      )
      .join('');
  }

  async function loadModels() {
    if (state.modelLoading) return;
    state.modelLoading = true;
    $('ai-model-status').textContent = '正在读取模型列表…';
    $('ai-model-status').style.color = '';
    $('ai-model-list').innerHTML = '';
    try {
      const res = await api.ai.models();
      state.models = Array.isArray(res.models) ? res.models : [];
      $('ai-model-status').textContent = state.models.length + ' 个可用模型';
      renderModelList($('ai-model-search').value);
    } catch (err) {
      state.models = [];
      $('ai-model-status').textContent = '读取失败：' + err.message;
      $('ai-model-status').style.color = 'var(--danger)';
      $('ai-model-list').innerHTML = '';
    } finally {
      state.modelLoading = false;
    }
  }

  function toggleModelPop() {
    if (modelPopVisible()) {
      closeModelPop();
      return;
    }
    $('ai-model-pop').classList.remove('hidden');
    $('ai-model-search').value = '';
    if (state.models && state.models.length) {
      $('ai-model-status').textContent = state.models.length + ' 个可用模型';
      renderModelList('');
    } else {
      loadModels();
    }
    setTimeout(() => $('ai-model-search').focus(), 60);
  }

  async function pickModel(model) {
    if (!model) return;
    try {
      await api.ai.saveConfig({ model });
      await refreshConfig();
      closeModelPop();
      UI.toast('ok', '已切换到 ' + model);
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  // ---------------------------------------------------------------- 配置与状态
  function showGate(visible) {
    $('ai-gate').classList.toggle('hidden', !visible);
  }

  async function refreshConfig() {
    try {
      state.config = await api.ai.config();
    } catch (err) {
      state.config = { ready: false, message: err.message };
    }
    const cfg = state.config || {};
    $('ai-model-name').textContent = cfg.model || cfg.providerLabel || '未配置';
    $('ai-model-tag').dataset.tip = cfg.model ? '当前模型，点击切换' : '点击选择模型';
    $('ai-approval-tag').textContent = APPROVAL_LABEL[cfg.approval] || '手动审批';
    $('ai-approval-tag').classList.toggle('warn', cfg.approval === 'none');
    if (cfg.ready) {
      showGate(false);
      $('ai-input').disabled = false;
      $('ai-input').placeholder = '问点什么…（Enter 发送，Shift + Enter 换行）';
    } else {
      showGate(true);
      $('ai-gate-sub').textContent = cfg.provider
        ? '还差一步：请补全模型名称与 API Key（设置 → AI）'
        : '请先在「设置 → AI」中选择提供商并填写模型与 API Key';
      $('ai-input').disabled = true;
      $('ai-input').placeholder = 'AI 助手尚未启用';
    }
  }

  function snapshot() {
    return {
      wire: state.wire.slice(-40),
      view: state.view
        .filter((v) => v.kind !== 'thinking' && v.streaming !== true)
        .map((v) => (v.kind === 'reasoning' ? { ...v, open: false } : v))
        .slice(-80),
      model: (state.config && state.config.model) || '',
    };
  }

  function persist() {
    const data = snapshot();
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(data));
    } catch {}
    // 同时落盘到 userData：强杀进程也不丢
    api.ai.saveChat(data).catch(() => {});
  }

  async function restore() {
    let raw = null;
    try {
      raw = await api.ai.loadChat();
    } catch {}
    if (!raw || (!raw.view && !raw.wire)) {
      try {
        raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      } catch {}
    }
    try {
      if (!raw) return;
      if (Array.isArray(raw.wire)) state.wire = raw.wire;
      if (Array.isArray(raw.view)) {
        state.view = raw.view.map((v) => {
          if (v.kind === 'approval' && v.state === 'pending') return { ...v, state: 'timeout' };
          if (v.kind === 'reasoning') return { ...v, open: false, rid: ensureRid(v) };
          return v;
        });
      }
    } catch {}
  }

  function autoGrow() {
    const el = $('ai-input');
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(96, el.scrollHeight) + 'px';
  }

  // ---------------------------------------------------------------- 绑定
  function bind() {
    $('ai-close').addEventListener('click', () => api.app.closeSelf());
    $('ai-settings').addEventListener('click', () => api.app.openSettings('ai').catch(() => {}));
    $('ai-gate-go').addEventListener('click', () => api.app.openSettings('ai').catch(() => {}));
    $('ai-approval-tag').addEventListener('click', () => api.app.openSettings('ai').catch(() => {}));
    $('ai-send').addEventListener('click', send);

    $('ai-model-tag').addEventListener('click', toggleModelPop);
    $('ai-model-reload').addEventListener('click', () => loadModels());
    $('ai-model-search').addEventListener('input', (e) => renderModelList(e.target.value));
    $('ai-model-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-model]');
      if (btn) pickModel(btn.dataset.model);
    });
    document.addEventListener('click', (e) => {
      if (!modelPopVisible()) return;
      if (e.target.closest('#ai-model-pop') || e.target.closest('#ai-model-tag')) return;
      closeModelPop();
    });

    $('ai-pin').addEventListener('click', async () => {
      const next = !state.pinned;
      try {
        state.pinned = Boolean(await api.ai.setTop(next));
      } catch (err) {
        UI.toast('error', err.message);
        return;
      }
      $('ai-pin').classList.toggle('on', state.pinned);
      $('ai-pin').dataset.tip = state.pinned ? '取消置顶' : '置顶窗口';
    });

    $('ai-diagnose').addEventListener('click', () =>
      quickAsk('请检查当前连接的服务器状态：依次采集 CPU/内存/磁盘占用与最近 50 行系统日志，给出诊断结论、风险点与修复建议。')
    );
    $('ai-report').addEventListener('click', generateReport);
    $('ai-compare').addEventListener('click', openCompare);
    $('ai-export').addEventListener('click', exportLast);
    // 424px 宽的迷你窗口放不下 8 个图标按钮：非常用功能收进「更多」菜单
    $('ai-more').addEventListener('click', (e) => {
      const rect = e.currentTarget.getBoundingClientRect();
      UI.contextMenu(rect.right - 168, rect.bottom + 4, [
        { label: '一键故障诊断', icon: 'activity', action: () => $('ai-diagnose').click() },
        { label: '生成巡检周报', icon: 'log', action: () => $('ai-report').click() },
        { label: '多模型对比', icon: 'columns', action: () => $('ai-compare').click() },
        { sep: true },
        { label: '导出最近回答', icon: 'download', action: () => $('ai-export').click() },
        { label: '清空对话', icon: 'trash', danger: true, action: () => $('ai-clear').click() },
      ]);
    });
    $('ai-cmp-cancel').addEventListener('click', () => $('ai-compare-mask').classList.add('hidden'));
    $('ai-cmp-run').addEventListener('click', runCompare);

    $('ai-clear').addEventListener('click', async () => {
      if (!state.view.length) {
        UI.toast('info', '当前还没有对话记录');
        return;
      }
      let ok = false;
      try {
        ok = await UI.confirmDialog({
          title: '清空对话',
          message: '将清除当前窗口里的对话记录（不影响任何主机与设置）。',
          okText: '清空',
          danger: true,
        });
      } catch (err) {
        // 弹窗异常时退回系统确认，避免「点了没反应」
        ok = window.confirm('确定清空当前对话记录吗？（不影响任何主机与设置）');
      }
      if (!ok) return;
      if (state.stream) {
        clearInterval(state.stream.timer);
        state.stream = null;
      }
      state.reason = null;
      // 让在途请求的结果作废：清空后到达的流式事件与最终回复一律丢弃
      state.gen += 1;
      state.mute = state.busy;
      state.wire = [];
      state.view = [];
      persist();
      render();
      UI.toast('ok', '已清空对话');
    });

    const input = $('ai-input');
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        send();
      }
    });
    input.addEventListener('input', autoGrow);

    // 审批按钮 / 思考过程折叠
    $('ai-chat').addEventListener('click', (e) => {
      const toggle = e.target.closest('[data-reason-toggle]');
      if (toggle) {
        const rid = toggle.dataset.reasonToggle;
        const item = state.view.find((v) => v.kind === 'reasoning' && v.rid === rid);
        if (item) {
          item.open = !item.open;
          render();
        }
        return;
      }
      const aprToggle = e.target.closest('[data-apr-toggle]');
      if (aprToggle) {
        const item = state.view.find((v) => v.kind === 'approval' && v.id === aprToggle.dataset.aprToggle);
        if (item) {
          item.expanded = !item.expanded;
          render();
        }
        return;
      }
      const optBtn = e.target.closest('[data-choice-opt]');
      if (optBtn) {
        const card = optBtn.closest('[data-choice]');
        const item = state.view.find((v) => v.kind === 'choice' && v.id === card.dataset.choice);
        if (item && item.state === 'pending') {
          const opt = (item.options || [])[Number(optBtn.dataset.choiceOpt)] || null;
          chooseAnswer(item, opt ? opt.label : '');
        }
        return;
      }
      const sendBtn = e.target.closest('[data-choice-send]');
      if (sendBtn) {
        const id = sendBtn.dataset.choiceSend;
        const item = state.view.find((v) => v.kind === 'choice' && v.id === id);
        const input = document.querySelector('[data-choice-input="' + id + '"]');
        const text = input ? input.value.trim() : '';
        if (item && item.state === 'pending' && text) chooseAnswer(item, text);
        return;
      }
      const allow = e.target.closest('[data-apr-allow]');
      if (allow) {
        decide(allow.dataset.aprAllow, true);
        return;
      }
      const deny = e.target.closest('[data-apr-deny]');
      if (deny) decide(deny.dataset.aprDeny, false);
    });

    // 用户往上翻时不要强拉到底部
    $('ai-chat').addEventListener('scroll', () => {
      const box = $('ai-chat');
      stickBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    });

    if (api.ai.onEvent) api.ai.onEvent(onAiEvent);
  }

  /**
   * 与主进程的后台任务对账：窗口在工具/命令执行期间被重载时，
   * 要么恢复「仍在处理…」的状态等 done 事件补结果，要么把已完成的回复补回界面。
   */
  async function reconcileTask() {
    if (!api.ai.taskState) return;
    try {
      const st = await api.ai.taskState();
      if (!st || !st.status || st.status === 'idle') return;
      const lastUser = [...state.view].reverse().find((v) => v.kind === 'user');
      const mine = lastUser && st.text && normText(lastUser.text) === normText(st.text);
      if (st.status === 'running') {
        setBusy(true);
        $('ai-status').textContent = '仍在处理… 已 ' + (st.elapsed || 0) + ' 秒';
        return;
      }
      if (!mine) return;
      if (st.status === 'done' && st.reply) {
        const hasSame = state.view.some((v) => v.kind === 'bot' && normText(v.text) === normText(st.reply));
        if (!hasSame) {
          acceptAnswer(st.reply);
          if (Array.isArray(st.messages) && st.messages.length) state.wire = st.messages;
        }
      } else if (st.status === 'error' && st.error) {
        const hasErr = state.view.some((v) => v.kind === 'note' && v.error && normText(v.text) === normText('出错了：' + st.error));
        if (!hasErr) state.view.push({ kind: 'note', text: '出错了：' + st.error, error: true });
      }
      render();
      persist();
    } catch {}
  }

  // ---------------------------------------------------------------- 诊断 / 周报 / 对比 / 导出
  function quickAsk(text) {
    if (state.busy) {
      UI.toast('warn', '正在处理上一条消息，请稍候');
      return;
    }
    const input = $('ai-input');
    input.value = text;
    autoGrow();
    send();
  }

  async function generateReport() {
    let rows = [];
    try {
      const res = await api.audit.list({ limit: 200 });
      rows = (res && res.rows) || [];
    } catch {}
    const lines = rows.slice(0, 120).map((r) => {
      const time = String(r.ts || '').slice(0, 19).replace('T', ' ');
      return [time, r.kind || '', r.action || '', r.name || '', r.host || '', String(r.detail || '').slice(0, 70)].join(' | ');
    });
    quickAsk(
      '根据下面的审计记录生成一份运维巡检周报：包含总体概况、连接最频繁的主机、命令与操作类型分布、风险操作与改进建议。用 Markdown 输出，600 字以内。\n\n审计记录：\n' +
        (lines.join('\n') || '（暂无审计记录）')
    );
  }

  function modelList() {
    const list = Array.isArray(state.models) && state.models.length ? state.models.map((m) => (typeof m === 'string' ? m : m.id)) : [];
    const current = (state.config && state.config.model) || '';
    if (current && !list.includes(current)) list.unshift(current);
    return list.filter(Boolean);
  }

  function openCompare() {
    const list = modelList();
    if (!list.length) {
      UI.toast('warn', '请先配置 AI 模型');
      return;
    }
    const a = $('ai-cmp-a');
    const b = $('ai-cmp-b');
    const options = list.map((m) => '<option value="' + esc(m) + '">' + esc(m) + '</option>').join('');
    a.innerHTML = options;
    b.innerHTML = options;
    a.value = list[0];
    b.value = list[1] || list[0];
    $('ai-compare-mask').classList.remove('hidden');
  }

  async function runCompare() {
    const mask = $('ai-compare-mask');
    const a = $('ai-cmp-a').value;
    const b = $('ai-cmp-b').value;
    const input = $('ai-input');
    const text = input.value.trim() || (state.view.filter((v) => v.kind === 'user').slice(-1)[0] || {}).text || '';
    if (!text) {
      UI.toast('warn', '请先在输入框写下要对比的问题');
      return;
    }
    if (a === b) {
      UI.toast('warn', '请选择两个不同的模型');
      return;
    }
    mask.classList.add('hidden');
    state.view.push({ kind: 'user', text: '（多模型对比）' + text });
    render();
    scrollBottom(true);
    try {
      const res = await api.ai.compare({ text, models: [a, b] });
      state.view.push({ kind: 'compare', results: res.results || [] });
    } catch (err) {
      state.view.push({ kind: 'note', text: '对比失败：' + err.message, error: true });
    }
    render();
    scrollBottom(true);
    persist();
  }

  async function exportLast() {
    const bots = state.view.filter((v) => v.kind === 'bot' && (v.text || '').trim());
    const last = bots[bots.length - 1];
    if (!last) {
      UI.toast('warn', '暂时没有可导出的回答');
      return;
    }
    const body = md(last.text)
      .replace(/<pre><code[^>]*>/g, '<pre>')
      .replace(/<\/code><\/pre>/g, '</pre>');
    const html =
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>文谶 SSH 巡检报告</title>' +
      '<style>body{font-family:"Microsoft YaHei",system-ui,sans-serif;max-width:820px;margin:36px auto;padding:0 20px;line-height:1.8;color:#222}' +
      'h1,h2,h3{line-height:1.4}pre{background:#f5f5f7;padding:12px;border-radius:8px;overflow:auto}code{background:#f0f0f2;padding:1px 4px;border-radius:4px}' +
      '.meta{color:#777;font-size:12px;margin-bottom:22px}</style></head><body>' +
      '<div class="meta">由文谶 SSH 工作台 · AI 助手生成 · ' +
      new Date().toLocaleString('zh-CN') +
      '</div>' +
      body +
      '</body></html>';
    try {
      const res = await api.fs.saveText('wenchen-report.html', html);
      if (res && !res.canceled) UI.toast('ok', '已导出到 ' + res.path);
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function init() {
    await applyTheme();
    await restore();
    bind();
    render();
    await refreshConfig();
    // 从主窗口带内容打开：直接填入并发送（终端选中内容解释、故障诊断等）
    try {
      const pending = await api.ai.pendingPrompt();
      if (pending && state.config && state.config.ready && !state.busy) {
        $('ai-input').value = pending;
        autoGrow();
        await send();
      }
    } catch {}
    await reconcileTask();
    try {
      state.pinned = Boolean(await api.ai.top());
    } catch {}
    $('ai-pin').classList.toggle('on', state.pinned);
    $('ai-pin').dataset.tip = state.pinned ? '取消置顶' : '置顶窗口';

    if (api.settings.onChanged) {
      api.settings.onChanged(async (next) => {
        if (!next) return;
        document.documentElement.dataset.theme = next.theme === 'light' ? 'light' : 'dark';
        applyUiFont(((next.ui || {}).fontFamily) || '');
        await refreshConfig();
      });
    }
    setTimeout(() => {
      if (state.config && state.config.ready) $('ai-input').focus();
    }, 150);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
