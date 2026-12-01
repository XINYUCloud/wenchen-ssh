'use strict';

(function () {
  const api = window.wenchen;
  const UI = window.UI;
  const $ = (id) => document.getElementById(id);
  const esc = UI.escapeHtml;

  const TYPE_LABEL = { baota: '宝塔面板', onepanel: '1Panel' };
  const TYPE_PORT = { baota: 8888, onepanel: 10889 };

  const state = {
    panels: [],
    selectedId: null,
    status: {}, // panelId -> idle | busy | connected | error
    detail: null, // { info, overview }
    tab: 'overview',
    form: { type: 'baota', id: null },
    pollTimer: 0,
    pollFails: 0,
    pollSeq: 0,
  };

  // ---------------------------------------------------------------- 基础
  async function applyTheme() {
    try {
      const settings = await api.settings.get();
      document.documentElement.dataset.theme = settings.theme === 'light' ? 'light' : 'dark';
      applyUiFont(((settings.ui || {}).fontFamily) || '');
    } catch {}
  }

  /** 界面全局字体（终端除外） */
  function applyUiFont(font) {
    const root = document.documentElement;
    const clean = String(font || '').replace(/["\\]/g, '').trim();
    if (clean) root.style.setProperty('--font-ui', '"' + clean + '", "Segoe UI", "Microsoft YaHei", sans-serif');
    else root.style.removeProperty('--font-ui');
  }

  function panelById(id) {
    return state.panels.find((p) => p.id === id) || null;
  }

  function statusOf(id) {
    return state.status[id] || 'idle';
  }

  function hostLine(p) {
    return (p.tls ? 'https://' : 'http://') + p.host + ':' + p.port + (p.basePath ? '/' + p.basePath : '');
  }

  function formatSizeMem(total, used) {
    const t = Number(total) || 0;
    const u = Number(used) || 0;
    // 宝塔以 MB 返回；1Panel 常见为字节，按数量级区分
    const isBytes = t >= 1e8;
    const div = isBytes ? 1024 * 1024 * 1024 : 1024;
    const tv = t / div;
    const uv = u / div;
    return { totalText: formatNum(tv) + ' GB', usedText: formatNum(uv) + ' GB', percent: tv > 0 ? Math.min(100, Math.round((uv / tv) * 100)) : 0 };
  }

  function formatNum(n) {
    const v = Number(n) || 0;
    return v >= 100 ? String(Math.round(v)) : v.toFixed(1);
  }

  // ---------------------------------------------------------------- 列表
  async function loadPanels() {
    try {
      state.panels = (await api.panel.list()) || [];
    } catch (err) {
      // 拉取失败（如保险库锁定）时保留已有列表，避免界面被清空
      if (!state.panels.length) UI.toast('error', err.message);
    }
    if (state.selectedId && !panelById(state.selectedId)) state.selectedId = null;
    renderList();
    renderDetail();
  }

  function renderList() {
    const list = $('pn-list');
    if (!state.panels.length) {
      list.innerHTML = '<div class="pn-empty-row">还没有面板连接</div>';
      updateDetail();
      return;
    }
    list.innerHTML = state.panels
      .map((p) => {
        const st = statusOf(p.id);
        const cls = st === 'connected' ? 'connected' : st === 'busy' ? 'busy' : st === 'error' ? 'error' : '';
        return (
          '<button class="pn-item ' + cls + (state.selectedId === p.id ? ' active' : '') + '" type="button" data-id="' + esc(p.id) + '">' +
          '<span class="pn-item-dot"></span>' +
          '<span class="pn-item-meta">' +
          '<span class="pn-item-name">' + esc(p.name) + '</span>' +
          '<span class="pn-item-addr">' + esc(p.host + ':' + p.port) + '</span>' +
          '</span>' +
          '<span class="pn-item-tag">' + esc(TYPE_LABEL[p.type] || p.type) + '</span>' +
          '</button>'
        );
      })
      .join('');
    list.querySelectorAll('[data-id]').forEach((el) => {
      el.addEventListener('click', () => selectPanel(el.dataset.id));
    });
    updateDetail();
  }

  /** 无选中面板时隐藏详情区，右侧显示「从左侧选择」提示 */
  function updateDetail() {
    $('pn-detail').classList.toggle('hidden', !state.selectedId);
    const hint = $('pn-select-hint');
    if (hint) hint.classList.toggle('hidden', Boolean(state.selectedId));
  }

  // ---------------------------------------------------------------- 连接
  async function selectPanel(id) {
    const panel = panelById(id);
    if (!panel) return;
    state.selectedId = id;
    state.tab = 'overview';
    state.detail = null;
    renderList();
    renderDetail();

    state.status[id] = 'busy';
    renderList();
    renderDetail();
    try {
      const res = await api.panel.connect(id);
      if (state.selectedId !== id) return;
      state.status[id] = 'connected';
      state.detail = res;
      renderList();
      renderDetail();
    } catch (err) {
      if (state.selectedId !== id) return;
      state.status[id] = 'error';
      renderList();
      renderDetail(err.message);
    }
  }

  function currentPanel() {
    return panelById(state.selectedId);
  }

  function renderDetail(errorMessage) {
    syncPoll();
    const panel = currentPanel();
    if (!panel) return;
    const st = statusOf(panel.id);
    $('pn-title').textContent = panel.name;
    $('pn-sub').textContent = (TYPE_LABEL[panel.type] || panel.type) + ' · ' + hostLine(panel) + (panel.note ? ' · ' + panel.note : '');
    const dot = $('pn-status-dot');
    dot.className = 'pn-dot' + (st === 'connected' ? ' on' : st === 'busy' ? ' busy' : st === 'error' ? ' error' : '');
    $('pn-tab-containers').classList.toggle('hidden', panel.type !== 'onepanel');
    // 宝塔支持在子窗口内创建网站
    $('pn-new-site').classList.toggle('hidden', panel.type !== 'baota' || st !== 'connected');
    document.querySelectorAll('.pn-tab').forEach((el) => el.classList.toggle('active', el.dataset.action === state.tab));

    const view = $('pn-view');
    if (st === 'busy') {
      view.innerHTML = '<div class="pn-loading">正在建立连接…</div>';
      return;
    }
    if (st === 'error') {
      view.innerHTML =
        '<div class="pn-error-box">' +
        esc(errorMessage || '连接失败，请检查地址、端口与接口密钥') +
        '<br/><button class="btn sm" id="pn-retry">重试连接</button>' +
        '</div>';
      const retry = $('pn-retry');
      if (retry) retry.addEventListener('click', () => selectPanel(panel.id));
      return;
    }
    if (st !== 'connected' || !state.detail) {
      view.innerHTML = '<div class="pn-loading">正在建立连接…</div>';
      return;
    }
    if (state.tab === 'overview') renderOverview(view, state.detail.overview);
    else loadTab(state.tab, view);
  }

  // ---------------------------------------------------------------- 概览
  /** 概览每 2 秒自动拉取最新数据；仅在选中、概览页、已连接且窗口可见时运行 */
  function syncPoll() {
    const need =
      Boolean(state.selectedId) &&
      state.tab === 'overview' &&
      statusOf(state.selectedId) === 'connected' &&
      !document.hidden;
    if (need && !state.pollTimer) {
      state.pollTimer = setInterval(pollOverview, 2000);
      pollOverview();
    } else if (!need && state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = 0;
      state.pollSeq += 1; // 使在途请求作废
    }
  }

  async function pollOverview() {
    const id = state.selectedId;
    if (!id || state.tab !== 'overview' || statusOf(id) !== 'connected' || document.hidden) return;
    const seq = ++state.pollSeq;
    try {
      const ov = await api.panel.call(id, 'overview');
      if (seq !== state.pollSeq || state.selectedId !== id || state.tab !== 'overview') return;
      state.pollFails = 0;
      if (state.detail) state.detail.overview = ov;
      renderOverview($('pn-view'), ov);
    } catch (err) {
      if (seq !== state.pollSeq) return;
      // 连续失败视为连接已失效：停在错误态，避免无限静默
      if (++state.pollFails >= 3) {
        state.status[id] = 'error';
        syncPoll();
        renderList();
        renderDetail(err.message);
      }
    }
  }

  function renderOverview(view, ov) {
    const data = ov || {};
    const cards = [];
    if (data.os || data.panelVersion) {
      cards.push(
        card('系统', esc(data.os || '—'), (data.panelVersion ? '面板版本 ' + esc(data.panelVersion) : '') + (data.uptime ? ' · 运行 ' + esc(data.uptime) : ''))
      );
    }
    if (data.cpu) {
      const cores = data.cpu.cores ? data.cpu.cores + ' 核' : '';
      cards.push(
        card(
          'CPU',
          formatNum(data.cpu.usage) + '%',
          (cores ? cores + (data.cpu.name ? ' · ' + esc(data.cpu.name) : '') : '') ,
          meter(data.cpu.usage)
        )
      );
    }
    if (data.mem && data.mem.total) {
      const m = formatSizeMem(data.mem.total, data.mem.used);
      cards.push(card('内存', m.usedText + ' / ' + m.totalText, m.percent + '% 已使用', meter(m.percent)));
    }
    if (data.load) {
      cards.push(card('负载', String(data.load.one ?? '—'), '1 / 5 / 15 分钟：' + [data.load.one, data.load.five, data.load.fifteen].map((x) => String(x)).join(' / ')));
    }
    if (data.net) {
      cards.push(card('实时流量', '↓ ' + formatNum(data.net.down) + ' KB · ↑ ' + formatNum(data.net.up) + ' KB', '当前收发速率'));
    }

    let html = '';
    if (cards.length) html += '<div class="pn-cards">' + cards.join('') + '</div>';
    if (Array.isArray(data.disks) && data.disks.length) {
      html +=
        '<div class="pn-section-title">磁盘分区</div>' +
        '<table class="pn-table"><thead><tr><th>挂载点</th><th>总量</th><th>已用</th><th>可用</th><th>使用率</th></tr></thead><tbody>' +
        data.disks
          .map(
            (d) =>
              '<tr><td class="col-name">' + esc(d.path) + '</td><td>' + esc(d.total) + '</td><td>' + esc(d.used) + '</td><td>' +
              esc(calcFree(d.total, d.used)) + '</td><td>' + esc(d.percent) + '</td></tr>'
          )
          .join('') +
        '</tbody></table>';
    }
    if (Array.isArray(data.errors) && data.errors.length) {
      html += '<div class="pn-section-title">部分数据获取失败</div><div class="pn-error-box" style="text-align:left;padding:0">' + data.errors.map(esc).join('<br/>') + '</div>';
    }
    if (!html) html = '<div class="pn-empty-row">暂无系统数据</div>';
    view.innerHTML = html;
  }

  function card(label, value, sub, meterHtml) {
    return (
      '<div class="pn-card"><div class="pn-card-label">' + esc(label) + '</div>' +
      '<div class="pn-card-value">' + value + '</div>' +
      (sub ? '<div class="pn-card-sub">' + sub + '</div>' : '') +
      (meterHtml || '') +
      '</div>'
    );
  }

  function meter(percent) {
    const p = Math.max(0, Math.min(100, Number(percent) || 0));
    return '<div class="pn-meter"><span style="width:' + p + '%"></span></div>';
  }

  function calcFree(total, used) {
    const parse = (s) => {
      const m = /^([\d.]+)\s*([KMGT]?)(?:i?B)?$/i.exec(String(s).trim());
      if (!m) return null;
      const n = parseFloat(m[1]);
      const unit = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2].toUpperCase()] || 1;
      return n * unit;
    };
    const t = parse(total);
    const u = parse(used);
    if (t == null || u == null) return '—';
    const free = Math.max(0, t - u);
    const gb = free / 1024 ** 3;
    return (gb >= 100 ? Math.round(gb) : gb.toFixed(1)) + ' GB';
  }

  // ---------------------------------------------------------------- 数据页
  async function loadTab(action, view) {
    const panel = currentPanel();
    if (!panel) return;
    view.innerHTML = '<div class="pn-loading">加载中…</div>';
    try {
      const rows = await api.panel.call(panel.id, action);
      if (state.selectedId !== panel.id || state.tab !== action) return;
      if (action === 'overview') renderOverview(view, rows);
      else if (action === 'sites') renderSites(view, rows);
      else if (action === 'databases') renderDatabases(view, rows);
      else if (action === 'containers') renderContainers(view, rows);
    } catch (err) {
      if (state.selectedId !== panel.id) return;
      view.innerHTML =
        '<div class="pn-error-box">' + esc(err.message) + '<br/><button class="btn sm" data-retry>重试</button></div>';
      const retry = view.querySelector('[data-retry]');
      if (retry) retry.addEventListener('click', () => loadTab(action, view));
    }
  }

  function renderSites(view, rows) {
    if (!Array.isArray(rows) || !rows.length) {
      view.innerHTML = '<div class="pn-empty-row">暂无站点</div>';
      return;
    }
    const panel = currentPanel();
    const canBackup = panel && panel.type === 'baota';
    view.innerHTML =
      '<table class="pn-table"><thead><tr><th>站点</th><th>状态</th><th>根目录</th><th>备注</th><th>操作</th></tr></thead><tbody>' +
      rows
        .map((r) => {
          const running = r.status === 'running';
          const id = esc(String(r.id == null ? '' : r.id));
          const name = esc(r.name || '');
          return (
            '<tr><td class="col-name" title="' + name + '">' + (name || '—') + '</td>' +
            '<td><span class="pn-badge ' + (running ? 'ok' : 'off') + '">' + (running ? '运行中' : esc(r.status === 'stopped' ? '已停止' : r.status || '未知')) + '</span></td>' +
            '<td title="' + esc(r.path) + '">' + esc(r.path || '—') + '</td>' +
            '<td>' + esc(r.remark || '—') + '</td>' +
            '<td><span class="pn-op">' +
            (running
              ? '<button data-op="site.stop" data-id="' + id + '" data-name="' + name + '">停止</button>'
              : '<button data-op="site.start" data-id="' + id + '" data-name="' + name + '">启动</button>') +
            (canBackup ? '<button data-op="site.backup" data-id="' + id + '" data-name="' + name + '">备份</button>' : '') +
            '<button class="danger" data-op="site.delete" data-id="' + id + '" data-name="' + name + '">删除</button>' +
            '</span></td></tr>'
          );
        })
        .join('') +
      '</tbody></table>';
  }

  function renderDatabases(view, rows) {
    if (!Array.isArray(rows) || !rows.length) {
      view.innerHTML = '<div class="pn-empty-row">暂无数据库</div>';
      return;
    }
    view.innerHTML =
      '<table class="pn-table"><thead><tr><th>数据库</th><th>用户名</th><th>大小</th><th>备注</th></tr></thead><tbody>' +
      rows
        .map(
          (r) =>
            '<tr><td class="col-name">' + esc(r.name || '—') + '</td><td>' + esc(r.username || '—') + '</td>' +
            '<td>' + esc(r.size || '—') + '</td><td>' + esc(r.remark || '—') + '</td></tr>'
        )
        .join('') +
      '</tbody></table>';
  }

  function renderContainers(view, rows) {
    if (!Array.isArray(rows) || !rows.length) {
      view.innerHTML = '<div class="pn-empty-row">暂无容器</div>';
      return;
    }
    view.innerHTML =
      '<table class="pn-table"><thead><tr><th>容器</th><th>镜像</th><th>状态</th><th>操作</th></tr></thead><tbody>' +
      rows
        .map((r) => {
          const up = /^(running|up)/i.test(r.state || '');
          const cname = esc(r.name || '');
          return (
            '<tr><td class="col-name" title="' + cname + '">' + (cname || '—') + '</td>' +
            '<td title="' + esc(r.image) + '">' + esc(r.image || '—') + '</td>' +
            '<td><span class="pn-badge ' + (up ? 'ok' : 'off') + '">' + esc(r.state || '未知') + '</span></td>' +
            '<td><span class="pn-op">' +
            (up
              ? '<button data-op="container.stop" data-name="' + cname + '">停止</button><button data-op="container.restart" data-name="' + cname + '">重启</button>'
              : '<button data-op="container.start" data-name="' + cname + '">启动</button>') +
            '<button class="danger" data-op="container.remove" data-name="' + cname + '">删除</button>' +
            '</span></td></tr>'
          );
        })
        .join('') +
      '</tbody></table>';
  }

  // ---------------------------------------------------------------- 行内操作
  const OP_LABEL = {
    'site.start': '启动网站',
    'site.stop': '停止网站',
    'site.delete': '删除网站',
    'site.backup': '备份网站',
    'container.start': '启动容器',
    'container.stop': '停止容器',
    'container.restart': '重启容器',
    'container.remove': '删除容器',
  };

  /** 执行表格行内操作（含删除确认与完成后刷新当前页签） */
  async function runOp(btn) {
    const panel = currentPanel();
    if (!panel) return;
    const op = btn.dataset.op;
    const id = btn.dataset.id;
    const name = btn.dataset.name || '';
    if (!op) return;

    if (op === 'site.delete' || op === 'container.remove') {
      const kind = op === 'site.delete' ? '网站' : '容器';
      const ok = await UI.confirmDialog({
        title: '删除' + kind,
        message:
          '确定在「' + panel.name + '」上删除' + kind + '「' + name + '」？该操作在面板侧生效且不可撤销。',
        okText: '删除',
        danger: true,
      });
      if (!ok) return;
    }

    btn.disabled = true;
    const action = op.startsWith('container.') ? 'container.op' : op;
    const params = op.startsWith('container.')
      ? { names: [name], operation: op.slice('container.'.length) }
      : { id: id === '' ? null : Number(id), name };
    try {
      await api.panel.call(panel.id, action, params);
      UI.toast('ok', '已执行：' + (OP_LABEL[op] || op));
      if (state.tab === 'sites' || state.tab === 'containers') loadTab(state.tab, $('pn-view'));
      else renderDetail();
    } catch (err) {
      btn.disabled = false;
      UI.toast('error', err.message);
    }
  }

  // ---------------------------------------------------------------- 新建网站（宝塔）
  async function openSiteForm() {
    const panel = currentPanel();
    if (!panel) return;
    $('sf-sub').textContent = '将在「' + panel.name + '」上创建站点';
    $('sf-domain').value = '';
    $('sf-port').value = '80';
    $('sf-path').value = '';
    $('sf-ps').value = '';
    $('sf-result').textContent = '';
    $('sf-result').className = 'pf-test-result';
    UI.openModal('modal-site-form');
    try {
      const versions = (await api.panel.call(panel.id, 'php.versions')) || [];
      const select = $('sf-version');
      select.innerHTML = versions.length
        ? versions.map((v) => '<option value="' + esc(String(v.version)) + '">' + esc(v.name || v.version) + '</option>').join('')
        : '<option value="81">PHP-81</option>';
      // 静态站点（00）不适合默认，优先选中最高的 PHP 版本
      if (select.options.length > 1) select.selectedIndex = 1;
    } catch {
      $('sf-version').innerHTML = '<option value="81">PHP-81</option>';
    }
  }

  async function createSite() {
    const panel = currentPanel();
    if (!panel) return;
    const domain = $('sf-domain').value.trim();
    if (!domain) {
      $('sf-result').className = 'pf-test-result err';
      $('sf-result').textContent = '请填写域名';
      return;
    }
    const btn = $('sf-create');
    btn.disabled = true;
    $('sf-result').className = 'pf-test-result';
    $('sf-result').textContent = '正在创建…';
    try {
      await api.panel.call(panel.id, 'site.create', {
        domain,
        port: Number($('sf-port').value) || 80,
        path: $('sf-path').value.trim(),
        version: $('sf-version').value,
        ps: $('sf-ps').value.trim(),
      });
      UI.closeModal('modal-site-form');
      UI.toast('ok', '网站 ' + domain + ' 已创建');
      state.tab = 'sites';
      renderDetail();
    } catch (err) {
      $('sf-result').className = 'pf-test-result err';
      $('sf-result').textContent = '创建失败：' + err.message;
    } finally {
      btn.disabled = false;
    }
  }

  // ---------------------------------------------------------------- 表单
  function openForm(panel) {
    state.form = { type: panel ? panel.type : 'baota', id: panel ? panel.id : null };
    $('pf-title').textContent = panel ? '编辑面板' : '添加面板';
    $('pf-name').value = panel ? panel.name || '' : '';
    $('pf-host').value = panel ? panel.host || '' : '';
    $('pf-port').value = panel ? panel.port : '';
    $('pf-tls').checked = panel ? Boolean(panel.tls) : false;
    $('pf-key').value = '';
    $('pf-key').placeholder = panel
      ? '留空表示不修改已保存的密钥'
      : state.form.type === 'baota'
        ? '宝塔：面板设置 → API 接口'
        : '1Panel：用户菜单 → API 接口';
    $('pf-key-hint').textContent = panel && panel.hasApiKey ? '已保存接口密钥' : '';
    $('pf-note').value = panel ? panel.note || '' : '';
    $('pf-test-result').textContent = '';
    $('pf-test-result').className = 'pf-test-result';
    syncFormType();
    UI.openModal('modal-panel-form');
  }

  function syncFormType() {
    document.querySelectorAll('.pf-type').forEach((el) => el.classList.toggle('active', el.dataset.type === state.form.type));
    const portInput = $('pf-port');
    portInput.placeholder = String(TYPE_PORT[state.form.type] || 8888);
    if (!state.form.id && (!portInput.value || String(TYPE_PORT[state.form.type]) === portInput.value)) {
      portInput.value = '';
    }
    if (!state.form.id && !$('pf-key').value) {
      $('pf-key').placeholder =
        state.form.type === 'baota' ? '宝塔：面板设置 → API 接口' : '1Panel：用户菜单 → API 接口';
    }
  }

  function readFormPayload() {
    const host = $('pf-host').value.trim();
    if (!host) throw new Error('请填写面板地址');
    const port = Number($('pf-port').value) || TYPE_PORT[state.form.type];
    return {
      id: state.form.id || undefined,
      type: state.form.type,
      name: $('pf-name').value.trim(),
      host,
      port,
      tls: $('pf-tls').checked,
      basePath: '',
      apiKey: $('pf-key').value.trim(),
      note: $('pf-note').value.trim(),
    };
  }

  async function testForm() {
    const btn = $('pf-test');
    const result = $('pf-test-result');
    let payload;
    try {
      payload = readFormPayload();
    } catch (err) {
      result.className = 'pf-test-result err';
      result.textContent = err.message;
      return;
    }
    if (!payload.apiKey && state.form.id) {
      // 编辑态留空：用已保存的密钥测试
      const saved = panelById(state.form.id);
      if (saved && saved.hasApiKey) {
        result.className = 'pf-test-result';
        result.textContent = '请先填写新的接口密钥，或直接保存（保存时留空保持原密钥不变）';
        return;
      }
    }
    btn.disabled = true;
    result.className = 'pf-test-result';
    result.textContent = '正在测试连接…';
    try {
      const info = await api.panel.test(payload);
      result.className = 'pf-test-result ok';
      result.textContent =
        '连接成功：' + (info.typeLabel || '') + (info.panelVersion ? ' v' + info.panelVersion : '') + (info.system ? ' · ' + info.system : '');
    } catch (err) {
      result.className = 'pf-test-result err';
      result.textContent = '连接失败：' + err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function saveForm() {
    const btn = $('pf-save');
    let payload;
    try {
      payload = readFormPayload();
    } catch (err) {
      UI.toast('warn', err.message);
      return;
    }
    if (!payload.apiKey && !state.form.id) {
      UI.toast('warn', state.form.type === 'baota' ? '请填写宝塔接口密钥' : '请填写 1Panel API Key');
      return;
    }
    btn.disabled = true;
    try {
      const saved = await api.panel.save(payload);
      UI.closeModal('modal-panel-form');
      await loadPanels();
      // 保存后立即选中并连接，让子窗口直接显示该面板
      state.detail = null;
      await selectPanel(saved.id);
      UI.toast('ok', payload.id ? '面板已更新' : '面板已保存');
    } catch (err) {
      UI.toast('error', err.message);
    } finally {
      btn.disabled = false;
    }
  }

  /** 从云端拉取面板连接并覆盖本地（仅面板类别，其他数据不受影响） */
  async function syncFromCloud() {
    if (!api.cloud || !api.cloud.pull) {
      UI.toast('warn', '当前版本不支持云端同步');
      return;
    }
    const ok = await UI.confirmDialog({
      title: '云端同步面板',
      message: '将拉取云端备份中的面板连接并覆盖本地面板列表（主机等其他数据不受影响）。',
      okText: '同步并覆盖',
      danger: true,
    });
    if (!ok) return;
    const btn = $('pn-cloud-sync');
    btn.disabled = true;
    try {
      const result = await api.cloud.pull('replace', ['panels']);
      const count = result && result.counts ? Number(result.counts.panels) || 0 : 0;
      UI.toast('ok', '已同步云端面板（' + count + ' 个）并覆盖本地');
      await loadPanels();
    } catch (err) {
      UI.toast('error', err.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function deletePanel() {
    const panel = currentPanel();
    if (!panel) return;
    const ok = await UI.confirmDialog({
      title: '删除面板连接',
      message: '确定删除「' + panel.name + '」？加密保存的连接密钥将一并移除。',
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.panel.remove(panel.id);
      delete state.status[panel.id];
      state.selectedId = null;
      state.detail = null;
      await loadPanels();
      UI.toast('ok', '面板连接已删除');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  // ---------------------------------------------------------------- 绑定
  function bind() {
    $('pn-add').addEventListener('click', () => openForm(null));
    $('pn-cloud-sync').addEventListener('click', syncFromCloud);
    $('pn-refresh').addEventListener('click', () => {
      if (state.selectedId) selectPanel(state.selectedId);
    });
    $('pn-edit').addEventListener('click', () => {
      const panel = currentPanel();
      if (panel) openForm(panel);
    });
    $('pn-delete').addEventListener('click', deletePanel);
    $('pn-new-site').addEventListener('click', openSiteForm);
    $('sf-create').addEventListener('click', createSite);

    // 表格行内操作统一委托（启动/停止/重启/备份/删除）
    $('pn-view').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-op]');
      if (btn && !btn.disabled) runOp(btn);
    });

    // 窗口重新可见时立即刷新概览并恢复轮询
    document.addEventListener('visibilitychange', () => {
      syncPoll();
      if (!document.hidden && state.tab === 'overview') pollOverview();
    });

    document.querySelectorAll('.pn-tab').forEach((el) => {
      el.addEventListener('click', () => {
        if (el.classList.contains('hidden')) return;
        state.tab = el.dataset.action;
        renderDetail();
      });
    });

    document.querySelectorAll('.pf-type').forEach((el) => {
      el.addEventListener('click', () => {
        state.form.type = el.dataset.type;
        syncFormType();
      });
    });
    $('pf-test').addEventListener('click', testForm);
    $('pf-save').addEventListener('click', saveForm);

    document.addEventListener('click', (e) => {
      const closer = e.target.closest('[data-close]');
      if (closer) UI.closeModal(closer.dataset.close);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') UI.closeAllModals();
    });

    $('pn-min').addEventListener('click', () => api.app.minimizeSelf());
    $('pn-close').addEventListener('click', () => api.app.closeSelf());
  }

  async function init() {
    await applyTheme();
    bind();
    // 设置变更（主题 / 界面字体）时即时跟随
    if (api.settings.onChanged) {
      api.settings.onChanged((next) => {
        if (!next) return;
        state.settings = next;
        document.documentElement.dataset.theme = next.theme === 'light' ? 'light' : 'dark';
        applyUiFont(((next.ui || {}).fontFamily) || '');
        applyTermTheme();
      });
    }
    // 云端拉取 / 覆盖 / 本地增删面板后自动刷新列表
    if (api.vault.onChanged) api.vault.onChanged(() => loadPanels());
    await loadPanels();
  }

  init();
})();
