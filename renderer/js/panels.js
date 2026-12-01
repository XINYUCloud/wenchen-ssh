'use strict';

(function () {
  const api = window.wenchen;
  const UI = window.UI;

  const PANEL_TITLES = {
    monitor: '资源监控',
    sftp: 'SFTP 文件',
    tunnels: '端口转发',
    snippets: '快捷片段',
    history: '命令历史',
    logs: '审计日志',
  };

  const ACTION_LABELS = {
    ssh_connect: '建立连接',
    ssh_disconnect: '断开连接',
    tunnel_create: '创建隧道',
    bulk_exec: '批量执行',
    export_backup: '导出备份',
    renderer_error: '界面错误',
  };

  class PanelController {
    constructor(ctx) {
      this.ctx = ctx;
      this.activeTab = null;
      this.panel = 'monitor';
      this.monitorCache = new Map(); // sessionId -> {data, samples}
      this.monitorRefs = null;
      this.monitorSessionId = null;
      this.sftpState = new Map(); // sessionId -> {path, entries, loaded, loading}
      this.transfer = new Map();
      this.editor = null;
      this.snippets = [];
      this.snippetFormOpen = false;
      this.bulk = null;
    }

    init() {
      document.querySelectorAll('.panel-tab').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.show(btn.dataset.panel);
          this.ctx.savePanelState?.({ tab: btn.dataset.panel, open: true });
        });
      });
      document.getElementById('panel-close').addEventListener('click', () => {
        this.ctx.closePanel?.();
      });
      this.bindEditor();
      this.bindSftpDelegates();
      this.bindTunnelDelegates();
      this.bindSnippetDelegates();
      this.bindHistoryDelegates();
      this.show('monitor', false);
    }

    show(name, persist = true) {
      if (!PANEL_TITLES[name]) name = 'monitor';
      this.panel = name;
      document.querySelectorAll('.panel-tab').forEach((b) => b.classList.toggle('active', b.dataset.panel === name));
      document.querySelectorAll('.panel-view').forEach((v) => v.classList.toggle('active', v.id === `panel-${name}`));
      const title = document.getElementById('panel-title');
      if (title) title.textContent = PANEL_TITLES[name];
      if (name === 'sftp') this.ensureSftp();
      if (name === 'tunnels') this.refreshTunnels();
      if (name === 'snippets') this.refreshSnippets();
      if (name === 'history') this.refreshHistory();
      if (name === 'logs') this.refreshLogs();
      if (name === 'monitor') this.renderMonitor();
      if (persist) this.ctx.savePanelState?.({ tab: name, open: true });
    }

    setActiveTab(tab) {
      const changed = !this.activeTab || !tab || this.activeTab.id !== tab.id;
      this.activeTab = tab;
      this.monitorRefs = null;
      this.monitorSessionId = null;
      if (!tab || tab.status !== 'connected') {
        this.renderMonitor();
        this.renderSftp();
        this.renderTunnels();
        return;
      }
      this.renderMonitor();
      if (this.panel === 'sftp') this.ensureSftp();
      if (this.panel === 'tunnels') this.refreshTunnels();
      if (changed && this.panel === 'sftp') this.ensureSftp();
    }

    refresh() {
      this.setActiveTab(this.activeTab);
      if (this.panel === 'snippets') this.refreshSnippets();
      if (this.panel === 'history') this.refreshHistory();
      if (this.panel === 'logs') this.refreshLogs();
    }

    // ---------------- 监控 ----------------
    onMonitor(payload) {
      if (!payload || !payload.sessionId) return;
      const entry = this.monitorCache.get(payload.sessionId) || { samples: [] };
      entry.data = payload.data;
      if (typeof payload.data.cpu === 'number') {
        entry.samples.push(payload.data.cpu);
        if (entry.samples.length > 48) entry.samples.shift();
      }
      this.monitorCache.set(payload.sessionId, entry);
      if (this.activeTab && this.activeTab.sessionId === payload.sessionId) {
        this.paintMonitor(payload.data, entry.samples);
      }
    }

    clearSession(sessionId) {
      if (!sessionId) return;
      this.monitorCache.delete(sessionId);
      this.sftpState.delete(sessionId);
      this.transfer.delete(sessionId);
    }

    renderMonitor() {
      const body = document.getElementById('monitor-body');
      if (!body) return;
      const tab = this.activeTab;
      if (!tab || tab.status !== 'connected' || !tab.sessionId) {
        body.innerHTML = `<div class="panel-empty">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M3 12h4l2.5-6 4 12L16 12h5"/></svg>
          连接主机后显示 CPU、内存、磁盘与负载
        </div>`;
        this.monitorRefs = null;
        return;
      }
      if (this.monitorSessionId === tab.sessionId && this.monitorRefs) return;

      body.innerHTML = `
        <div class="metric-hero">
          <div class="ring">
            <svg width="62" height="62" viewBox="0 0 62 62">
              <circle cx="31" cy="31" r="26" fill="none" stroke="rgba(255,255,255,.08)" stroke-width="4"/>
              <circle class="ring-fg" cx="31" cy="31" r="26" fill="none" stroke="currentColor" stroke-width="4"
                stroke-linecap="round" stroke-dasharray="163.36" stroke-dashoffset="163.36"
                style="transition: stroke-dashoffset .5s var(--ease)"/>
            </svg>
            <span class="ring-label">—</span>
          </div>
          <div class="m-info">
            <div class="m-title">CPU 使用率</div>
            <div class="m-value">等待采样…</div>
            <div class="m-sub">—</div>
            <svg class="spark" viewBox="0 0 100 34" preserveAspectRatio="none">
              <path class="fill" d=""></path>
              <path class="line" d=""></path>
            </svg>
          </div>
        </div>
        <div class="metric-grid">
          <div class="metric-card">
            <div class="m-label">内存</div>
            <div class="m-num" data-m="mem">—</div>
            <div class="m-foot" data-m="mem-foot">—</div>
            <div class="mini-bar"><i style="width:0%"></i></div>
          </div>
          <div class="metric-card">
            <div class="m-label">磁盘 /</div>
            <div class="m-num" data-m="disk">—</div>
            <div class="m-foot" data-m="disk-foot">—</div>
            <div class="mini-bar"><i style="width:0%"></i></div>
          </div>
          <div class="metric-card">
            <div class="m-label">负载</div>
            <div class="m-num" data-m="load">—</div>
            <div class="m-foot">1 / 5 / 15 分钟</div>
          </div>
          <div class="metric-card">
            <div class="m-label">运行时长</div>
            <div class="m-num" data-m="uptime">—</div>
            <div class="m-foot" data-m="uptime-foot">—</div>
          </div>
        </div>
        <div class="metric-list">
          <div class="metric-line"><span>主机名</span><b data-m="host">—</b></div>
          <div class="metric-line"><span>系统</span><b data-m="os">—</b></div>
          <div class="metric-line"><span>交换分区</span><b data-m="swap">—</b></div>
          <div class="metric-line"><span>采样间隔</span><b>${(this.ctx.getSettings()?.monitor?.interval || 3000) / 1000}s</b></div>
        </div>
      `;
      const bodyEl = body;
      this.monitorRefs = {
        ring: bodyEl.querySelector('.ring-fg'),
        ringLabel: bodyEl.querySelector('.ring-label'),
        value: bodyEl.querySelector('.m-value'),
        sub: bodyEl.querySelector('.m-sub'),
        line: bodyEl.querySelector('.spark .line'),
        fill: bodyEl.querySelector('.spark .fill'),
        mem: bodyEl.querySelector('[data-m="mem"]'),
        memFoot: bodyEl.querySelector('[data-m="mem-foot"]'),
        memBar: bodyEl.querySelector('.metric-card .mini-bar i'),
        disk: bodyEl.querySelector('[data-m="disk"]'),
        diskFoot: bodyEl.querySelector('[data-m="disk-foot"]'),
        diskBar: bodyEl.querySelectorAll('.metric-card .mini-bar i')[1],
        load: bodyEl.querySelector('[data-m="load"]'),
        uptime: bodyEl.querySelector('[data-m="uptime"]'),
        uptimeFoot: bodyEl.querySelector('[data-m="uptime-foot"]'),
        host: bodyEl.querySelector('[data-m="host"]'),
        os: bodyEl.querySelector('[data-m="os"]'),
        swap: bodyEl.querySelector('[data-m="swap"]'),
      };
      this.monitorSessionId = tab.sessionId;
      const cached = this.monitorCache.get(tab.sessionId);
      if (cached && cached.data) this.paintMonitor(cached.data, cached.samples);
    }

    paintMonitor(data, samples) {
      const r = this.monitorRefs;
      if (!r || !data) return;
      const cpu = typeof data.cpu === 'number' ? data.cpu : null;
      const circumference = 163.36;
      if (cpu !== null) {
        r.ring.style.strokeDashoffset = String(circumference * (1 - cpu / 100));
        r.ringLabel.textContent = `${Math.round(cpu)}%`;
        r.value.textContent = `${cpu.toFixed(1)}%`;
      } else {
        r.value.textContent = '—';
      }
      const load = data.load || {};
      r.sub.textContent = `${data.cores || '—'} 核 · load ${Number(load.one || 0).toFixed(2)} · ${data.hostname || ''}`;
      const mem = data.mem || {};
      r.mem.textContent = `${(mem.percent || 0).toFixed(0)}%`;
      r.memFoot.textContent = `${UI.formatBytes(mem.used)} / ${UI.formatBytes(mem.total)}`;
      r.memBar.style.width = `${Math.min(100, mem.percent || 0)}%`;
      const disk = data.disk || {};
      r.disk.textContent = `${disk.percent || 0}%`;
      r.diskFoot.textContent = `${UI.formatBytes(disk.used)} / ${UI.formatBytes(disk.total)}`;
      r.diskBar.style.width = `${Math.min(100, disk.percent || 0)}%`;
      r.load.textContent = `${Number(load.one || 0).toFixed(2)}`;
      r.uptime.textContent = UI.formatDuration(data.uptime);
      r.uptimeFoot.textContent = data.uptime ? new Date(Date.now() - data.uptime).toLocaleDateString('zh-CN') : '—';
      r.host.textContent = data.hostname || '—';
      r.os.textContent = data.os || '—';
      const swap = data.swap || {};
      r.swap.textContent = swap.total ? `${UI.formatBytes(swap.used)} / ${UI.formatBytes(swap.total)}` : '未启用';

      const arr = (samples || []).slice(-48);
      if (arr.length > 1) {
        const pts = arr.map((v, i) => {
          const x = (i / (arr.length - 1)) * 100;
          const y = 32 - (Math.max(0, Math.min(100, v)) / 100) * 28;
          return `${x.toFixed(2)},${y.toFixed(2)}`;
        });
        r.line.setAttribute('d', `M${pts.join(' L')}`);
        r.fill.setAttribute('d', `M0,34 L${pts.join(' L')} L100,34 Z`);
      }
    }

    // ---------------- SFTP ----------------
    ensureSftp() {
      const tab = this.activeTab;
      if (!tab || tab.status !== 'connected' || !tab.sessionId) {
        this.renderSftp();
        return;
      }
      const st = this.sftpState.get(tab.sessionId);
      if (st && (st.loading || st.loaded)) {
        this.renderSftp();
        return;
      }
      this.sftpState.set(tab.sessionId, { path: '', entries: [], loading: true, loaded: false });
      this.renderSftp();
      api.sftp
        .home(tab.sessionId)
        .then((home) => this.sftpLoad(tab.sessionId, home || '/'))
        .catch((err) => {
          this.sftpState.set(tab.sessionId, { path: '/', entries: [], loading: false, loaded: true, error: err.message });
          this.renderSftp();
        });
    }

    async sftpLoad(sessionId, remotePath) {
      this.sftpState.set(sessionId, {
        ...(this.sftpState.get(sessionId) || {}),
        path: remotePath,
        loading: true,
        loaded: true,
      });
      if (this.activeTab && this.activeTab.sessionId === sessionId) this.renderSftp();
      try {
        const res = await api.sftp.list(sessionId, remotePath);
        this.sftpState.set(sessionId, { path: res.path, parent: res.parent, entries: res.entries, loading: false, loaded: true });
      } catch (err) {
        const prev = this.sftpState.get(sessionId) || {};
        this.sftpState.set(sessionId, { ...prev, loading: false, error: err.message });
        UI.toast('error', err.message);
      }
      if (this.activeTab && this.activeTab.sessionId === sessionId) this.renderSftp();
    }

    renderSftp() {
      const body = document.getElementById('sftp-body');
      if (!body) return;
      const tab = this.activeTab;
      if (!tab || tab.status !== 'connected' || !tab.sessionId) {
        body.innerHTML = `<div class="panel-empty">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3.5h7l4 4v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2z"/><path d="M14 3.5v4h4"/></svg>
          连接主机后浏览远程文件
        </div>`;
        return;
      }
      const st = this.sftpState.get(tab.sessionId) || { path: '', entries: [], loading: true };
      const transfer = this.transfer.get(tab.sessionId);
      const showHidden = this.ctx.getSettings()?.sftp?.showHidden !== false;
      const entries = (st.entries || []).filter((e) => showHidden || !e.name.startsWith('.'));
      const rows = entries
        .map(
          (e) => `<div class="sftp-row ${e.isDir ? 'dir' : ''}" data-name="${UI.escapeHtml(e.name)}" data-path="${UI.escapeHtml(
            e.path
          )}" data-dir="${e.isDir ? '1' : '0'}">
            <span class="f-icon">${window.icon(e.isDir ? 'folder' : 'file', 13)}</span>
            <span class="f-name" title="${UI.escapeHtml(e.name)}">${UI.escapeHtml(e.name)}${e.isLink ? ' ↗' : ''}</span>
            <span class="f-size">${e.isDir ? '' : UI.formatBytes(e.size)}</span>
            <span class="f-act">
              ${e.isDir ? '' : `<button data-fact="edit" title="编辑">${window.icon('edit', 12)}</button><button data-fact="download" title="下载">${window.icon('download', 12)}</button>`}
              <button data-fact="rename" title="重命名">${window.icon('code', 12)}</button>
              <button data-fact="delete" title="删除">${window.icon('trash', 12)}</button>
            </span>
          </div>`
        )
        .join('');
      body.innerHTML = `
        <div class="sftp-path">
          <input class="input" id="sftp-path-input" value="${UI.escapeHtml(st.path || '')}" spellcheck="false" />
          <button class="mini-btn" id="sftp-go" title="前往">${window.icon('chevronRight', 13)}</button>
        </div>
        <div class="sftp-toolbar">
          <button data-sftp="home" title="主目录">${window.icon('home', 14)}</button>
          <button data-sftp="up" title="上一级">${window.icon('arrowUp', 14)}</button>
          <button data-sftp="refresh" title="刷新">${window.icon('refresh', 14)}</button>
          <div class="spacer"></div>
          <button data-sftp="mkdir" title="新建目录">${window.icon('folder', 14)}</button>
          <button data-sftp="upload" title="上传文件">${window.icon('upload', 14)}</button>
        </div>
        <div class="sftp-list" id="sftp-list">
          ${st.loading ? '<div class="empty-hint">读取目录中…</div>' : rows || '<div class="empty-hint">空目录</div>'}
        </div>
        ${
          transfer
            ? `<div class="sftp-progress">
                <div class="row"><span class="grow">${transfer.direction === 'upload' ? '上传' : '下载'} ${UI.escapeHtml(transfer.name)}</span><span>${transfer.percent || 0}%</span></div>
                <div class="progress"><i style="width:${transfer.percent || 0}%"></i></div>
              </div>`
            : ''
        }
      `;
      const pathInput = body.querySelector('#sftp-path-input');
      body.querySelector('#sftp-go').addEventListener('click', () => {
        if (pathInput.value.trim()) this.sftpLoad(tab.sessionId, pathInput.value.trim());
      });
      pathInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          if (pathInput.value.trim()) this.sftpLoad(tab.sessionId, pathInput.value.trim());
        }
      });
    }

    bindSftpDelegates() {
      const body = document.getElementById('panel-sftp');
      body.addEventListener('click', async (e) => {
        const tab = this.activeTab;
        if (!tab || !tab.sessionId) return;
        const st = this.sftpState.get(tab.sessionId) || {};
        const actBtn = e.target.closest('[data-sftp]');
        if (actBtn) {
          const action = actBtn.dataset.sftp;
          if (action === 'home') {
            const home = await api.sftp.home(tab.sessionId).catch(() => '/');
            this.sftpLoad(tab.sessionId, home);
          } else if (action === 'up') {
            this.sftpLoad(tab.sessionId, st.parent || '/');
          } else if (action === 'refresh') {
            this.sftpLoad(tab.sessionId, st.path || '/');
          } else if (action === 'mkdir') {
            const name = await UI.promptDialog({
              title: '新建目录',
              label: '目录名称',
              placeholder: 'new-folder',
              validate: (v) => (!v.trim() ? '请输入目录名称' : null),
            });
            if (!name) return;
            const base = (st.path || '/').replace(/\/+$/, '');
            await api.sftp.mkdir(tab.sessionId, `${base}/${name.trim()}`);
            UI.toast('ok', '目录已创建');
            this.sftpLoad(tab.sessionId, st.path);
          } else if (action === 'upload') {
            const res = await api.sftp.upload(tab.sessionId, st.path);
            if (res && !res.canceled) {
              UI.toast('ok', `已上传 ${res.files.length} 个文件`);
              this.sftpLoad(tab.sessionId, st.path);
            }
          }
          return;
        }
        const row = e.target.closest('.sftp-row');
        if (!row) return;
        const path = row.dataset.path;
        const isDir = row.dataset.dir === '1';
        const fact = e.target.closest('[data-fact]')?.dataset.fact;
        if (!fact) {
          if (isDir) this.sftpLoad(tab.sessionId, path);
          return;
        }
        if (fact === 'download') {
          const res = await api.sftp.download(tab.sessionId, path);
          if (res && !res.canceled) UI.toast('ok', `已下载到 ${res.path}`);
        } else if (fact === 'edit') {
          this.openEditor(tab.sessionId, path);
        } else if (fact === 'rename') {
          const name = await UI.promptDialog({
            title: '重命名',
            label: '新名称',
            value: row.dataset.name,
            validate: (v) => (!v.trim() ? '请输入名称' : null),
          });
          if (!name) return;
          const dir = path.slice(0, path.lastIndexOf('/'));
          await api.sftp.rename(tab.sessionId, path, `${dir}/${name.trim()}`);
          UI.toast('ok', '已重命名');
          this.sftpLoad(tab.sessionId, st.path);
        } else if (fact === 'delete') {
          const ok = await UI.confirmDialog({
            title: '删除远程文件',
            message: `确认删除 ${path}？此操作不可撤销。`,
            okText: '删除',
            danger: true,
          });
          if (!ok) return;
          await api.sftp.remove(tab.sessionId, path);
          UI.toast('ok', '已删除');
          this.sftpLoad(tab.sessionId, st.path);
        }
      });

      body.addEventListener('dblclick', (e) => {
        const row = e.target.closest('.sftp-row');
        if (!row) return;
        const tab = this.activeTab;
        if (!tab || !tab.sessionId) return;
        if (row.dataset.dir === '1') {
          this.sftpLoad(tab.sessionId, row.dataset.path);
        } else if (!e.target.closest('[data-fact]')) {
          this.openEditor(tab.sessionId, row.dataset.path);
        }
      });
    }

    onTransfer(payload) {
      if (!payload || !payload.sessionId) return;
      if (payload.status === 'done') {
        this.transfer.set(payload.sessionId, payload);
        setTimeout(() => {
          const cur = this.transfer.get(payload.sessionId);
          if (cur && cur.percent >= 100) {
            this.transfer.delete(payload.sessionId);
            if (this.activeTab && this.activeTab.sessionId === payload.sessionId) this.renderSftp();
          }
        }, 1600);
      } else {
        this.transfer.set(payload.sessionId, payload);
      }
      if (this.activeTab && this.activeTab.sessionId === payload.sessionId) this.renderSftp();
    }

    // 文件编辑器
    bindEditor() {
      const content = document.getElementById('editor-content');
      const save = async () => {
        if (!this.editor) return;
        try {
          save.disabled = true;
          await api.sftp.write(this.editor.sessionId, this.editor.path, content.value);
          UI.toast('ok', '已保存到远程');
          UI.closeModal('modal-editor');
          const st = this.sftpState.get(this.editor.sessionId);
          if (st) this.sftpLoad(this.editor.sessionId, st.path);
          this.editor = null;
        } catch (err) {
          UI.toast('error', err.message);
        } finally {
          save.disabled = false;
        }
      };
      document.getElementById('editor-save').addEventListener('click', save);
      content.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          save();
        }
        if (e.key === 'Tab') {
          e.preventDefault();
          const start = content.selectionStart;
          content.setRangeText('  ', start, content.selectionEnd, 'end');
        }
      });
    }

    async openEditor(sessionId, remotePath) {
      try {
        const content = await api.sftp.read(sessionId, remotePath);
        this.editor = { sessionId, path: remotePath };
        document.getElementById('editor-title').textContent = remotePath.split('/').pop() || '远程文件';
        document.getElementById('editor-path').textContent = remotePath;
        document.getElementById('editor-size').textContent = UI.formatBytes(new Blob([content]).size);
        const ta = document.getElementById('editor-content');
        ta.value = content;
        UI.openModal('modal-editor');
        setTimeout(() => ta.focus(), 80);
      } catch (err) {
        UI.toast('error', err.message);
      }
    }

    // ---------------- 隧道 ----------------
    bindTunnelDelegates() {
      const body = document.getElementById('panel-tunnels');
      body.addEventListener('click', async (e) => {
        const closeBtn = e.target.closest('[data-tunnel-close]');
        if (closeBtn) {
          const tab = this.activeTab;
          if (!tab || !tab.sessionId) return;
          await api.tunnels.close(tab.sessionId, closeBtn.dataset.tunnelClose);
          UI.toast('ok', '隧道已关闭');
          this.refreshTunnels();
          return;
        }
        if (e.target.closest('#tunnel-create')) {
          const tab = this.activeTab;
          if (!tab || !tab.sessionId) return;
          const type = document.getElementById('tunnel-type').value;
          const spec = {
            type,
            lhost: document.getElementById('tunnel-lhost').value.trim() || '127.0.0.1',
            lport: Number(document.getElementById('tunnel-lport').value) || 0,
            rhost: document.getElementById('tunnel-rhost').value.trim() || '127.0.0.1',
            rport: Number(document.getElementById('tunnel-rport').value) || 0,
            bindHost: '127.0.0.1',
          };
          if (type === 'local' && (!spec.lport || !spec.rport)) {
            UI.toast('warn', '请填写本地端口和目标端口');
            return;
          }
          if (type === 'dynamic' && !spec.lport) {
            UI.toast('warn', '请填写本地 SOCKS5 端口');
            return;
          }
          if (type === 'remote' && (!spec.rport || !spec.lport)) {
            UI.toast('warn', '请填写远端监听端口与本地目标端口');
            return;
          }
          try {
            const created = await api.tunnels.create(tab.sessionId, spec);
            UI.toast('ok', `隧道已创建，监听端口 ${created.actualPort || created.lport}`);
            // 勾选后把规则挂到主机上，下次连接可自动重建
            const saveRule = document.getElementById('tunnel-save-rule');
            if (saveRule && saveRule.checked) {
              await api.tunnels.ruleSave({
                hostId: tab.hostId,
                ...spec,
                autoStart: Boolean(document.getElementById('tunnel-auto-start')?.checked),
              });
              UI.toast('ok', '转发规则已保存到该主机');
            }
            this.refreshTunnels();
          } catch (err) {
            UI.toast('error', err.message);
          }
        }
        const ruleRun = e.target.closest('[data-tunnel-rule-run]');
        if (ruleRun) {
          const tab = this.activeTab;
          const rule = (this.tunnelRules || []).find((r) => r.id === ruleRun.dataset.tunnelRuleRun);
          if (!tab || !tab.sessionId || !rule) return;
          try {
            await api.tunnels.create(tab.sessionId, {
              type: rule.type,
              lhost: rule.lhost,
              lport: rule.lport,
              rhost: rule.rhost,
              rport: rule.rport,
              bindHost: rule.bindHost,
            });
            UI.toast('ok', '已按保存的规则建立转发');
            this.refreshTunnels();
          } catch (err) {
            UI.toast('error', err.message);
          }
          return;
        }
        const ruleDel = e.target.closest('[data-tunnel-rule-del]');
        if (ruleDel) {
          await api.tunnels.ruleRemove(ruleDel.dataset.tunnelRuleDel);
          UI.toast('ok', '已删除保存的转发规则');
          this.refreshTunnels();
        }
      });
      body.addEventListener('change', (e) => {
        if (e.target.id === 'tunnel-type') this.updateTunnelLabels();
      });
    }

    updateTunnelLabels() {
      const type = document.getElementById('tunnel-type')?.value;
      const l1 = document.getElementById('tunnel-lhost-label');
      const l2 = document.getElementById('tunnel-lport-label');
      const l3 = document.getElementById('tunnel-rhost-label');
      const l4 = document.getElementById('tunnel-rport-label');
      if (!l1) return;
      if (type === 'remote') {
        l1.textContent = '本地目标地址';
        l2.textContent = '本地目标端口';
        l3.textContent = '远端监听地址';
        l4.textContent = '远端监听端口';
      } else if (type === 'dynamic') {
        l1.textContent = '监听地址';
        l2.textContent = 'SOCKS5 端口';
        l3.textContent = '（动态转发无需目标）';
        l4.textContent = '—';
      } else {
        l1.textContent = '本地监听地址';
        l2.textContent = '本地监听端口';
        l3.textContent = '目标地址';
        l4.textContent = '目标端口';
      }
    }

    renderTunnels(list) {
      const body = document.getElementById('tunnels-body');
      if (!body) return;
      const tab = this.activeTab;
      const connected = tab && tab.status === 'connected' && tab.sessionId;
      if (!connected) {
        body.innerHTML = `<div class="panel-empty">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="6" cy="6" r="2.4"/><circle cx="18" cy="6" r="2.4"/><circle cx="12" cy="18" r="2.4"/><path d="M8.2 7.2 10.7 16M15.8 7.2 13.3 16M8.4 6h7.2"/></svg>
          连接主机后可创建本地 / 远程 / 动态转发
        </div>`;
        return;
      }
      const tunnels = list || this.currentTunnels || [];
      const rules = this.tunnelRules || [];
      const items = tunnels
        .map(
          (t) => `<div class="tunnel-item">
            <div class="t-head">
              <span class="t-type">${t.type === 'local' ? '本地' : t.type === 'remote' ? '远程' : 'SOCKS5'}</span>
              <span class="t-route">${UI.escapeHtml(
                t.type === 'dynamic'
                  ? `socks5://${t.lhost}:${t.actualPort || t.lport}`
                  : t.type === 'local'
                    ? `${t.lhost}:${t.actualPort || t.lport} → ${t.rhost}:${t.rport}`
                    : `${t.bindHost}:${t.actualPort || t.rport} → ${t.lhost}:${t.lport}`
              )}</span>
              <button class="t-close" data-tunnel-close="${t.id}" title="关闭">${window.icon('x', 12)}</button>
            </div>
            <div class="t-route" style="color:var(--text-4)">连接数 ${t.connections || 0} · ${UI.timeAgo(new Date(t.createdAt).toISOString())}</div>
          </div>`
        )
        .join('');
      const ruleItems = rules
        .map(
          (r) => `<div class="tunnel-rule">
            <span class="t-route">${UI.escapeHtml(
              r.type === 'dynamic'
                ? `SOCKS5 ${r.lhost}:${r.lport}`
                : r.type === 'local'
                  ? `${r.lhost}:${r.lport} → ${r.rhost}:${r.rport}`
                  : `${r.bindHost}:${r.rport} → ${r.lhost}:${r.lport}`
            )}${r.autoStart ? ' · 自动开启' : ''}</span>
            <span class="li-actions">
              <button data-tunnel-rule-run="${r.id}" title="立即开启">${window.icon('play', 12)}</button>
              <button data-tunnel-rule-del="${r.id}" title="删除规则">${window.icon('trash', 12)}</button>
            </span>
          </div>`
        )
        .join('');
      body.innerHTML = `
        ${
          items ||
          `<div class="panel-empty" style="padding:18px 8px">暂无转发规则<br/><span style="font-size:10.5px">创建后可在本机通过监听端口访问远程服务</span></div>`
        }
        ${
          rules
            ? `<div class="tunnel-rules-title">已保存的规则（连接后自动重建）</div><div class="tunnel-rules">${ruleItems}</div>`
            : ''
        }
        <div class="tunnel-form">
          <div class="field">
            <select class="select" id="tunnel-type">
              <option value="local">本地转发（Local）</option>
              <option value="dynamic">动态 SOCKS5（Dynamic）</option>
              <option value="remote">远程转发（Remote）</option>
            </select>
          </div>
          <div class="tf-row">
            <div class="field" style="flex:1">
              <label id="tunnel-lhost-label">本地监听地址</label>
              <input class="input" id="tunnel-lhost" value="127.0.0.1" spellcheck="false" />
            </div>
            <div class="field" style="width:92px">
              <label id="tunnel-lport-label">本地监听端口</label>
              <input class="input" id="tunnel-lport" type="number" min="1" max="65535" placeholder="8080" />
            </div>
          </div>
          <div class="tf-row">
            <div class="field" style="flex:1">
              <label id="tunnel-rhost-label">目标地址</label>
              <input class="input" id="tunnel-rhost" value="127.0.0.1" spellcheck="false" />
            </div>
            <div class="field" style="width:92px">
              <label id="tunnel-rport-label">目标端口</label>
              <input class="input" id="tunnel-rport" type="number" min="1" max="65535" placeholder="80" />
            </div>
          </div>
          <label class="tunnel-save-row"><input type="checkbox" id="tunnel-save-rule" /> 保存到该主机</label>
          <label class="tunnel-save-row"><input type="checkbox" id="tunnel-auto-start" /> 连接后自动开启</label>
          <button class="btn sm primary" id="tunnel-create">创建转发</button>
        </div>
      `;
      this.updateTunnelLabels();
    }

    async refreshTunnels() {
      const tab = this.activeTab;
      if (!tab || !tab.sessionId || tab.status !== 'connected') {
        this.renderTunnels([]);
        return;
      }
      const [list, rules] = await Promise.all([
        api.tunnels.list(tab.sessionId).catch(() => []),
        tab.hostId ? api.tunnels.rules(tab.hostId).catch(() => []) : Promise.resolve([]),
      ]);
      this.currentTunnels = list;
      this.tunnelRules = rules || [];
      this.renderTunnels(list);
    }

    // ---------------- 快捷片段 ----------------
    bindSnippetDelegates() {
      const body = document.getElementById('panel-snippets');
      body.addEventListener('click', async (e) => {
        if (e.target.closest('#snippet-new')) {
          this.snippetFormOpen = true;
          this.renderSnippets();
          return;
        }
        if (e.target.closest('#snippet-cancel')) {
          this.snippetFormOpen = false;
          this.renderSnippets();
          return;
        }
        if (e.target.closest('#snippet-save')) {
          const name = document.getElementById('snippet-name').value.trim();
          const command = document.getElementById('snippet-command').value;
          if (!command.trim()) {
            UI.toast('warn', '片段命令不能为空');
            return;
          }
          await api.snippets.save({ name: name || '未命名片段', command });
          this.snippetFormOpen = false;
          UI.toast('ok', '片段已保存');
          this.refreshSnippets();
          return;
        }
        const item = e.target.closest('.list-item');
        if (!item) return;
        const id = item.dataset.id;
        if (e.target.closest('[data-snip="delete"]')) {
          await api.snippets.remove(id);
          UI.toast('ok', '片段已删除');
          this.refreshSnippets();
          return;
        }
        if (e.target.closest('[data-snip="run"]')) {
          const snip = this.snippets.find((s) => s.id === id);
          if (snip) {
            if (this.ctx.runSnippet) this.ctx.runSnippet(snip);
            else this.ctx.sendToTerminal(`${snip.command}\r`);
          }
          return;
        }
        if (e.target.closest('[data-snip="insert"]')) {
          const snip = this.snippets.find((s) => s.id === id);
          if (snip) this.ctx.sendToTerminal(snip.command);
        }
      });
    }

    async refreshSnippets() {
      this.snippets = await api.snippets.list().catch(() => []);
      this.renderSnippets();
    }

    renderSnippets() {
      const body = document.getElementById('snippets-body');
      if (!body) return;
      const items = this.snippets
        .map(
          (s) => `<div class="list-item" data-id="${s.id}">
            <div class="li-title">
              <span class="grow" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${UI.escapeHtml(s.name)}</span>
              <span class="li-actions">
                <button data-snip="insert" title="插入命令">${window.icon('edit', 12)}</button>
                <button data-snip="run" title="执行">${window.icon('play', 12)}</button>
                <button data-snip="delete" title="删除">${window.icon('trash', 12)}</button>
              </span>
            </div>
            <div class="li-sub" title="${UI.escapeHtml(s.command)}">${UI.escapeHtml(s.command)}</div>
          </div>`
        )
        .join('');
      body.innerHTML = `
        <div class="row" style="margin-bottom:7px">
          <span class="field-label" style="flex:1">常用命令片段</span>
          <button class="btn sm ghost" id="snippet-new">${window.icon('plus', 12)} 新建</button>
        </div>
        ${items || '<div class="panel-empty" style="padding:20px 8px">暂无片段<br/><span style="font-size:10.5px">保存常用命令，一键发送到终端</span></div>'}
        ${
          this.snippetFormOpen
            ? `<div class="snippet-form">
                <input class="input" id="snippet-name" placeholder="片段名称" maxlength="60" />
                <textarea class="textarea" id="snippet-command" placeholder="sudo systemctl restart nginx" spellcheck="false"></textarea>
                <div class="row" style="justify-content:flex-end;gap:6px">
                  <button class="btn sm ghost" id="snippet-cancel">取消</button>
                  <button class="btn sm primary" id="snippet-save">保存片段</button>
                </div>
              </div>`
            : ''
        }
      `;
    }

    // ---------------- 历史 ----------------
    bindHistoryDelegates() {
      const body = document.getElementById('panel-history');
      body.addEventListener('click', async (e) => {
        if (e.target.closest('#history-clear')) {
          const ok = await UI.confirmDialog({
            title: '清空命令历史',
            message: '将删除本地保存的全部命令历史记录，云同步后也会同步删除。',
            okText: '清空',
            danger: true,
          });
          if (!ok) return;
          await api.history.clear();
          this.refreshHistory();
          return;
        }
        const item = e.target.closest('.list-item');
        if (!item) return;
        if (e.target.closest('[data-history-copy]')) {
          await UI.copyText(item.dataset.command);
          return;
        }
        this.ctx.sendToTerminal(`${item.dataset.command}\r`);
      });
    }

    async refreshHistory() {
      const body = document.getElementById('history-body');
      if (!body) return;
      const list = await api.history.list().catch(() => []);
      const items = list
        .map(
          (h) => `<div class="list-item" data-command="${UI.escapeHtml(h.command)}" data-id="${h.id}">
            <div class="li-title">
              <span class="mono" style="font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">${UI.escapeHtml(h.command)}</span>
              <span class="li-actions"><button data-history-copy title="复制">${window.icon('copy', 12)}</button></span>
            </div>
            <div class="li-sub">${UI.escapeHtml(h.hostName || '本地')} · ${UI.timeAgo(h.at)}</div>
          </div>`
        )
        .join('');
      body.innerHTML = `
        <div class="row" style="margin-bottom:7px">
          <span class="field-label" style="flex:1">最近 ${list.length} 条命令</span>
          <button class="btn sm ghost" id="history-clear">清空</button>
        </div>
        ${items || '<div class="panel-empty" style="padding:20px 8px">暂无历史记录</div>'}
      `;
    }

    // ---------------- 日志 ----------------
    async refreshLogs() {
      const body = document.getElementById('logs-body');
      if (!body) return;
      const list = await api.data.audit(200).catch(() => []);
      const items = list
        .map(
          (l) => `<div class="log-row">
            <span class="l-time">${UI.formatTime(l.ts)}</span>
            <span class="l-body"><b>${UI.escapeHtml(ACTION_LABELS[l.action] || l.action || '事件')}</b>${
              l.name ? ` · ${UI.escapeHtml(l.name)}` : ''
            }${l.host ? `<br/><span class="mono" style="font-size:9.5px">${UI.escapeHtml(l.host)}</span>` : ''}${
              l.detail ? `<br/>${UI.escapeHtml(l.detail)}` : ''
            }${l.message ? `<br/>${UI.escapeHtml(l.message)}` : ''}</span>
          </div>`
        )
        .join('');
      body.innerHTML = items || '<div class="panel-empty" style="padding:20px 8px">暂无审计记录</div>';
    }
  }

  window.PanelController = PanelController;
})();
