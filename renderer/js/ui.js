'use strict';

(function () {
  const api = window.wenchen;

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function openModal(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.add('show');
    const focusable = el.querySelector('input:not([type="hidden"]):not(#palette-input), textarea, select');
    if (focusable) setTimeout(() => focusable.focus(), 60);
  }

  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('show');
  }

  function closeAllModals() {
    document.querySelectorAll('.modal-backdrop.show').forEach((el) => el.classList.remove('show'));
    hideContextMenu();
  }

  /**
   * 弹窗按需注入：像 AI 助手这类轻量窗口的 HTML 里没有通用弹窗骨架，
   * 之前 confirmDialog 直接取 #modal-confirm 会抛异常（表现为「点按钮没反应」）。
   * 这里统一兜底，任何窗口调用都能正常工作；点遮罩或按 Esc 等同取消。
   */
  function ensureModal(id, html) {
    let el = document.getElementById(id);
    if (el) return el;
    const wrap = document.createElement('div');
    wrap.innerHTML = html.trim();
    el = wrap.firstElementChild;
    document.body.appendChild(el);
    el.addEventListener('click', (e) => {
      if (e.target !== el) return;
      const cancel = el.querySelector('[data-modal-cancel]');
      if (cancel) cancel.click();
    });
    return el;
  }

  /** 权限编辑器：9 个勾选框 + 八进制输入，返回 '644' 这类字符串或 null */
  function chmodDialog({ name = '', current = '644' } = {}) {
    return new Promise((resolve) => {
      const el = ensureModal(
        'modal-chmod',
        `<div class="modal-backdrop" id="modal-chmod">
          <div class="modal narrow">
            <div class="modal-head"><div class="modal-title">修改权限</div></div>
            <div class="modal-body">
              <p id="chmod-name" style="font-size:12px;color:var(--text-3);margin-bottom:10px;word-break:break-all"></p>
              <div class="chmod-grid" id="chmod-grid"></div>
              <div class="field" style="margin-top:10px">
                <label for="chmod-octal">八进制</label>
                <input class="input mono" id="chmod-octal" maxlength="4" spellcheck="false" />
              </div>
            </div>
            <div class="modal-foot">
              <button class="btn" data-modal-cancel="modal-chmod">取消</button>
              <button class="btn primary" id="chmod-ok">应用</button>
            </div>
          </div>
        </div>`
      );
      el.querySelector('#chmod-name').textContent = name ? '目标：' + name : '';
      const grid = el.querySelector('#chmod-grid');
      const octal = el.querySelector('#chmod-octal');
      const who = ['属主', '同组', '其他'];
      const acts = [
        { key: 4, label: '读' },
        { key: 2, label: '写' },
        { key: 1, label: '执行' },
      ];
      grid.innerHTML =
        '<div class="chmod-row chmod-head"><span></span>' + acts.map((a) => '<span>' + a.label + '</span>').join('') + '</div>' +
        who
          .map(
            (w, i) =>
              '<div class="chmod-row"><span>' + w + '</span>' +
              acts.map((a) => '<label class="chmod-cell"><input type="checkbox" data-bit="' + (i * 3 + (a.key === 4 ? 0 : a.key === 2 ? 1 : 2)) + '" data-val="' + a.key + '" data-who="' + i + '" /></label>').join('') +
              '</div>'
          )
          .join('');
      const boxes = Array.from(grid.querySelectorAll('input[type="checkbox"]'));
      const digits = () => {
        let out = '';
        for (let i = 0; i < 3; i += 1) {
          let v = 0;
          boxes.filter((b) => Number(b.dataset.who) === i && b.checked).forEach((b) => (v += Number(b.dataset.val)));
          out += String(v);
        }
        return out;
      };
      const syncFromBoxes = () => {
        octal.value = digits();
      };
      const syncFromOctal = () => {
        const val = String(octal.value || '').replace(/[^0-7]/g, '');
        const tail = val.slice(-3).padStart(3, '0');
        boxes.forEach((b) => {
          const who2 = Number(b.dataset.who);
          const digit = Number(tail[who2] || 0);
          b.checked = (digit & Number(b.dataset.val)) !== 0;
        });
      };
      const initial = String(current || '644').replace(/[^0-7]/g, '').slice(-3).padStart(3, '0');
      octal.value = initial;
      syncFromOctal();
      boxes.forEach((b) => b.addEventListener('change', syncFromBoxes));
      octal.addEventListener('input', syncFromOctal);
      const done = (result) => {
        closeModal('modal-chmod');
        el.querySelector('#chmod-ok').removeEventListener('click', onOk);
        el.querySelector('[data-modal-cancel]').removeEventListener('click', onCancel);
        resolve(result);
      };
      const onOk = () => {
        const val = String(octal.value || '').trim();
        if (!/^[0-7]{3,4}$/.test(val)) {
          toast('warn', '权限格式应为三位或四位八进制，如 644 / 755');
          return;
        }
        done(val);
      };
      const onCancel = () => done(null);
      el.querySelector('#chmod-ok').addEventListener('click', onOk);
      el.querySelector('[data-modal-cancel]').addEventListener('click', onCancel);
      openModal('modal-chmod');
    });
  }

  function ensureConfirmModal() {
    return ensureModal(
      'modal-confirm',
      `<div class="modal-backdrop" id="modal-confirm">
        <div class="modal narrow">
          <div class="modal-head"><div class="modal-title" id="confirm-title">确认操作</div></div>
          <div class="modal-body"><p id="confirm-message" style="font-size:12.5px;color:var(--text-2);line-height:1.8"></p></div>
          <div class="modal-foot">
            <button class="btn" id="confirm-cancel" data-modal-cancel>取消</button>
            <button class="btn primary" id="confirm-ok">确认</button>
          </div>
        </div>
      </div>`
    );
  }

  function ensurePromptModal() {
    return ensureModal(
      'modal-prompt',
      `<div class="modal-backdrop" id="modal-prompt">
        <div class="modal narrow">
          <div class="modal-head"><div class="modal-title" id="prompt-title">请输入</div></div>
          <div class="modal-body">
            <p id="prompt-message" style="font-size:12px;color:var(--text-3);line-height:1.7;margin-bottom:12px"></p>
            <div class="field">
              <label id="prompt-label" for="prompt-input">值</label>
              <input class="input" id="prompt-input" autocomplete="off" />
              <div class="hint" id="prompt-hint"></div>
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn" id="prompt-cancel" data-modal-cancel>取消</button>
            <button class="btn primary" id="prompt-ok">确定</button>
          </div>
        </div>
      </div>`
    );
  }

  function toast(level, message, timeout = 3400) {
    const host = document.getElementById('toast-host');
    if (!host) return;
    const iconName = level === 'ok' ? 'check' : level === 'error' ? 'alert' : level === 'warn' ? 'alert' : 'info';
    const el = document.createElement('div');
    el.className = `toast ${level || ''}`;
    el.innerHTML = `<span class="t-icon">${window.icon(iconName, 15)}</span><span>${escapeHtml(message)}</span>`;
    host.appendChild(el);
    const remove = () => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 240);
    };
    const timer = setTimeout(remove, timeout);
    el.addEventListener('click', () => {
      clearTimeout(timer);
      remove();
    });
    while (host.children.length > 4) host.firstElementChild.remove();
  }

  function confirmDialog({ title = '确认操作', message = '', okText = '确认', cancelText = '取消', danger = false }) {
    return new Promise((resolve) => {
      const modal = ensureConfirmModal();
      document.getElementById('confirm-title').textContent = title;
      document.getElementById('confirm-message').textContent = message;
      const ok = document.getElementById('confirm-ok');
      const cancel = document.getElementById('confirm-cancel');
      ok.textContent = okText;
      cancel.textContent = cancelText;
      ok.className = `btn ${danger ? 'danger' : 'primary'}`;
      const done = (value) => {
        closeModal('modal-confirm');
        ok.removeEventListener('click', onOk);
        cancel.removeEventListener('click', onCancel);
        resolve(value);
      };
      const onOk = () => done(true);
      const onCancel = () => done(false);
      ok.addEventListener('click', onOk);
      cancel.addEventListener('click', onCancel);
      openModal('modal-confirm');
    });
  }

  function promptDialog({
    title = '请输入',
    message = '',
    label = '值',
    value = '',
    placeholder = '',
    hint = '',
    password = false,
    okText = '确定',
    validate = null,
  }) {
    return new Promise((resolve) => {
      ensurePromptModal();
      document.getElementById('prompt-title').textContent = title;
      document.getElementById('prompt-message').textContent = message;
      document.getElementById('prompt-label').textContent = label;
      const input = document.getElementById('prompt-input');
      const hintEl = document.getElementById('prompt-hint');
      input.type = password ? 'password' : 'text';
      input.value = value;
      input.placeholder = placeholder;
      hintEl.textContent = hint;
      const ok = document.getElementById('prompt-ok');
      const cancel = document.getElementById('prompt-cancel');
      ok.textContent = okText;
      const done = (result) => {
        closeModal('modal-prompt');
        ok.removeEventListener('click', onOk);
        cancel.removeEventListener('click', onCancel);
        input.removeEventListener('keydown', onKey);
        resolve(result);
      };
      const submit = () => {
        const v = input.value;
        if (validate) {
          const msg = validate(v);
          if (msg) {
            hintEl.textContent = msg;
            hintEl.style.color = 'var(--danger)';
            input.focus();
            return;
          }
        }
        done(v);
      };
      const onOk = () => submit();
      const onCancel = () => done(null);
      const onKey = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submit();
        }
      };
      ok.addEventListener('click', onOk);
      cancel.addEventListener('click', onCancel);
      input.addEventListener('keydown', onKey);
      openModal('modal-prompt');
      setTimeout(() => {
        input.focus();
        input.select();
      }, 80);
    });
  }

  function hideContextMenu() {
    const host = document.getElementById('context-menu-host');
    if (host) host.innerHTML = '';
  }

  function contextMenu(x, y, items) {
    const host = document.getElementById('context-menu-host');
    hideContextMenu();
    const menu = document.createElement('div');
    menu.className = 'context-menu';
    for (const item of items) {
      if (!item) continue;
      if (item.sep) {
        const sep = document.createElement('div');
        sep.className = 'sep';
        menu.appendChild(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      if (item.danger) btn.classList.add('danger');
      btn.innerHTML = `${item.icon ? window.icon(item.icon, 14) : ''}<span>${escapeHtml(item.label)}</span>`;
      btn.addEventListener('click', async () => {
        hideContextMenu();
        try {
          await item.action?.();
        } catch (err) {
          toast('error', err.message || '操作失败');
        }
      });
      menu.appendChild(btn);
    }
    host.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    const left = Math.min(x, window.innerWidth - rect.width - 8);
    const top = Math.min(y, window.innerHeight - rect.height - 8);
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i += 1;
    }
    return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const d = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    if (d) return `${d} 天 ${h} 小时`;
    if (h) return `${h} 小时 ${m} 分`;
    return `${m} 分钟`;
  }

  function timeAgo(iso) {
    const t = Date.parse(iso || 0) || 0;
    if (!t) return '—';
    const diff = Date.now() - t;
    if (diff < 60 * 1000) return '刚刚';
    if (diff < 3600 * 1000) return `${Math.floor(diff / 60000)} 分钟前`;
    if (diff < 86400 * 1000) return `${Math.floor(diff / 3600000)} 小时前`;
    if (diff < 30 * 86400 * 1000) return `${Math.floor(diff / 86400000)} 天前`;
    return new Date(t).toLocaleDateString('zh-CN');
  }

  function formatTime(iso) {
    const d = new Date(iso || Date.now());
    if (Number.isNaN(d.getTime())) return '—';
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  }

  function debounce(fn, wait = 200) {
    let timer = null;
    return function debounced(...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), wait);
    };
  }

  async function copyText(text) {
    try {
      await api.clipboard.writeText(String(text ?? ''));
      toast('ok', '已复制到剪贴板');
      return true;
    } catch {
      toast('error', '复制失败');
      return false;
    }
  }

  function initials(name) {
    const s = String(name || '').trim();
    if (!s) return '文';
    return s.slice(-2);
  }

  // 点击遮罩关闭：确认/输入弹窗要走「取消」按钮，否则 Promise 永远不 resolve
  document.addEventListener('mousedown', (e) => {
    if (e.target.classList && e.target.classList.contains('modal-backdrop')) {
      const cancel = e.target.querySelector('[data-modal-cancel], #confirm-cancel, #prompt-cancel');
      if (cancel) cancel.click();
      else e.target.classList.remove('show');
    }
    if (!e.target.closest('.context-menu')) hideContextMenu();
  });

  // Esc 关闭最上层弹窗
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const open = Array.from(document.querySelectorAll('.modal-backdrop.show')).pop();
    if (!open) return;
    const cancel = open.querySelector('[data-modal-cancel], #confirm-cancel, #prompt-cancel');
    if (cancel) {
      e.preventDefault();
      cancel.click();
    }
  });

  window.UI = {
    escapeHtml,
    openModal,
    closeModal,
    closeAllModals,
    toast,
    confirmDialog,
    promptDialog,
    chmodDialog,
    contextMenu,
    hideContextMenu,
    formatBytes,
    formatDuration,
    timeAgo,
    formatTime,
    debounce,
    copyText,
    initials,
  };
})();
