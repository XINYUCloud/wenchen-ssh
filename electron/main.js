'use strict';

const { app, BrowserWindow, ipcMain, shell, dialog, session, Tray, Menu, nativeImage, globalShortcut, screen, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('node:os');
const { APP_NAME, APP_ID, DEFAULT_HOST_PORT, XGORB_PROTOCOL } = require('./lib/constants');
const { SettingsStore } = require('./lib/settings');
const { Vault } = require('./lib/vault');
const { WenchenOAuth } = require('./lib/oauth');
const { XGorbOAuth } = require('./lib/xgorb');
const { CloudClient } = require('./lib/cloud');
const { SshManager } = require('./lib/ssh');
const { PanelClient, PANEL_TYPES } = require('./lib/panel-api');
const { FtpClient } = require('./lib/ftp');
const aiLib = require('./lib/ai');
const {
  checkForUpdate,
  currentVersion,
  downloadInstaller,
  installUpdate,
  downloadPatch,
  schedulePatchApply,
  patchFlagPaths,
} = require('./lib/updater');
const { readSshConfig, buildEncryptedExport, readEncryptedExport } = require('./lib/importer');
const { clamp, sanitizeText, randomId, toBool, truncate } = require('./lib/util');

const isDev = process.argv.includes('--dev');
const rootDir = path.join(__dirname, '..');
const preloadPath = path.join(__dirname, 'preload.js');

let mainWindow = null;
let settingsWindow = null;
let loginWindow = null;
let miniWindow = null;
let panelWindow = null;
let ftpWindow = null;
let sftpWindow = null;
let aiWindow = null;
let aiPendingPrompt = '';
let tray = null;
let trayHintShown = false;
let isQuitting = false;
let settingsStore = null;
let vault = null;
let oauth = null;
let xgorb = null;
let cloud = null;
let sshManager = null;
let vaultInitError = '';
let updateTimer = null;
// 补丁已下载并注册"退出后应用"，正在等待自动退出
let patchApplying = false;

// 会话早期输出缓冲：渲染进程拿到 sessionId 之前先暂存，避免 banner 丢失
const attachedSessions = new Set();
const pendingOutput = new Map();
// sessionId -> hostId，用于把连接状态同步给迷你窗口
const sessionHosts = new Map();
// sessionId -> 最近输出，迷你窗口进入终端时回填
const sessionTails = new Map();
// 面板子窗口的已连接客户端缓存：panelId -> { key, client }
const panelSessions = new Map();
// FTP 子窗口的已连接客户端：sessionId -> { client, config }
const ftpSessions = new Map();
// FTP 服务器记录变更/删除时销毁其相关会话
function closeFtpSessionsOf(serverId) {
  if (!serverId) return;
  for (const [id, session] of ftpSessions) {
    if (session.serverId !== serverId) continue;
    try {
      session.client.destroy();
    } catch {}
    ftpSessions.delete(id);
  }
}
// 云端覆盖 FTP 连接信息后，所有旧会话的凭据可能已失效，统一断开
function closeAllFtpSessions() {
  for (const [id, session] of ftpSessions) {
    try {
      session.client.destroy();
    } catch {}
    ftpSessions.delete(id);
  }
}
// 同一 FTP 会话的控制连接必须串行：命令与响应一一配对，并发会串台
function ftpRun(session, fn) {
  const run = Promise.resolve(session.chain).then(fn, fn);
  session.chain = run.catch(() => {});
  return run;
}

/**
 * 逐行 diff（LCS）。leftText = 本地，rightText = 远端。
 * 返回 [{ type: 'same'|'del'|'add', text }]，del 表示仅本地有，add 表示仅远端有。
 */
function buildTextDiff(leftText, rightText) {
  const a = String(leftText || '').split(/\r?\n/);
  const b = String(rightText || '').split(/\r?\n/);
  const LIMIT = 2000;
  const out = [];
  if (a.length > LIMIT || b.length > LIMIT) {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i += 1) {
      const l = a[i];
      const r = b[i];
      if (l === r) out.push({ type: 'same', text: l == null ? '' : l });
      else {
        if (l != null) out.push({ type: 'del', text: l });
        if (r != null) out.push({ type: 'add', text: r });
      }
    }
    return out;
  }
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: a[i] });
      i += 1;
    } else {
      out.push({ type: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ type: 'del', text: a[i] });
    i += 1;
  }
  while (j < m) {
    out.push({ type: 'add', text: b[j] });
    j += 1;
  }
  return out;
}
// 主窗口当前显示的会话，迷你窗口据此内嵌终端
let activeSession = null;
let sshDataSeq = 0;
const MAX_PENDING_CHARS = 512 * 1024;
const MAX_TAIL_CHARS = 24000;
// FTP 在线编辑的单文件上限（读入内存 → 编辑 → 写回）
const FTP_EDIT_MAX_BYTES = 4 * 1024 * 1024;

function appendTail(sessionId, text, seq) {
  const entry = sessionTails.get(sessionId) || { chunks: [], size: 0, seq: 0 };
  entry.chunks.push({ text, seq });
  entry.size += text.length;
  entry.seq = seq;
  while (entry.size > MAX_TAIL_CHARS && entry.chunks.length > 1) {
    entry.size -= entry.chunks[0].text.length;
    entry.chunks.shift();
  }
  sessionTails.set(sessionId, entry);
}

function bufferSshData(payload) {
  const sessionId = payload && payload.sessionId;
  if (!sessionId) return;
  const text = String(payload.data == null ? '' : payload.data);
  const seq = ++sshDataSeq;
  appendTail(sessionId, text, seq);
  const next = { ...payload, data: text, seq };
  if (attachedSessions.has(sessionId)) {
    send('ssh:data', next);
    return;
  }
  const entry = pendingOutput.get(sessionId) || { chunks: [], size: 0 };
  entry.chunks.push(text);
  entry.size += text.length;
  while (entry.size > MAX_PENDING_CHARS && entry.chunks.length > 1) {
    entry.size -= entry.chunks[0].length;
    entry.chunks.shift();
  }
  pendingOutput.set(sessionId, entry);
}

function clearSshBuffer(sessionId) {
  attachedSessions.delete(sessionId);
  pendingOutput.delete(sessionId);
}

let userDataDir = '';
let recordingsDir = '';
let logsDir = '';
let auditFile = '';

// ---------------------------------------------------------------- 基础设施

function audit(entry) {
  if (!auditFile) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  fsp.appendFile(auditFile, `${line}\n`).catch(() => {});
}

function send(channel, payload) {
  for (const win of [mainWindow, settingsWindow, loginWindow, miniWindow, panelWindow, ftpWindow, sftpWindow, aiWindow]) {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

function toast(level, message) {
  send('app:toast', { level, message, at: Date.now() });
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      const data = await fn(event, ...args);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, msg: err && err.message ? err.message : '操作失败' };
    }
  });
}

// ---------------------------------------------------------------- 监控阈值告警

/** 去抖状态：`hostId|指标` -> { active, at } */
const monitorAlertState = new Map();

function alertConfig() {
  const cfg = (settingsStore && settingsStore.get('monitor.alerts', {})) || {};
  const enabled = Boolean(settingsStore && settingsStore.get('monitor.enabled', true)) && cfg.enabled !== false;
  return {
    enabled,
    cpu: clamp(Number(cfg.cpu) || 90, 1, 100),
    mem: clamp(Number(cfg.mem) || 90, 1, 100),
    disk: clamp(Number(cfg.disk) || 85, 1, 100),
    cooldownMs: clamp(Number(cfg.cooldownMin) || 0, 0, 1440) * 60000,
    channel: ['toast', 'tray', 'both'].includes(cfg.channel) ? cfg.channel : 'both',
  };
}

/** 应用内 Toast / 托盘气泡 */
function notifyAlert(cfg, title, body) {
  if (cfg.channel === 'toast' || cfg.channel === 'both') {
    toast('warn', title + '：' + body);
  }
  if ((cfg.channel === 'tray' || cfg.channel === 'both') && tray && !tray.isDestroyed()) {
    try {
      tray.displayBalloon({ title: title, content: body, iconType: 'warning' });
    } catch {}
  }
}

function checkAlertMetric(cfg, hostId, hostName, metric, label, value, limit, extra) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return;
  const key = hostId + '|' + metric;
  const now = Date.now();
  const st = monitorAlertState.get(key) || { active: false, at: 0 };
  const where = hostName + (extra ? '（' + extra + '）' : '');
  if (value >= limit) {
    // 已告警时按冷却时间限制重复打扰；恢复后再次触发会重新提醒
    if (!st.active) {
      st.active = true;
      st.at = now;
      notifyAlert(cfg, '资源告警', where + ' ' + label + ' ' + value + '% 已达阈值 ' + limit + '%');
    } else if (cfg.cooldownMs > 0 && now - st.at >= cfg.cooldownMs) {
      st.at = now;
      notifyAlert(cfg, '资源告警', where + ' ' + label + ' 仍为 ' + value + '%（阈值 ' + limit + '%）');
    }
    monitorAlertState.set(key, st);
    return;
  }
  if (st.active) {
    // 降到阈值以下：只提示一次「已恢复」
    monitorAlertState.delete(key);
    notifyAlert(cfg, '资源恢复', where + ' ' + label + ' 已恢复正常（当前 ' + value + '%）');
  }
}

function evaluateMonitorAlerts(payload) {
  const cfg = alertConfig();
  if (!cfg.enabled || !payload || !payload.data) return;
  const hostId = sessionHosts.get(payload.sessionId);
  if (!hostId) return;
  const host = findHost(hostId);
  const hostName = (host && host.name) || payload.data.hostname || hostId;
  const data = payload.data;
  checkAlertMetric(cfg, hostId, hostName, 'cpu', 'CPU 使用率', Number(data.cpu), cfg.cpu);
  checkAlertMetric(cfg, hostId, hostName, 'mem', '内存使用率', data.mem ? Number(data.mem.percent) : NaN, cfg.mem);
  if (data.disk) {
    checkAlertMetric(cfg, hostId, hostName, 'disk', '磁盘使用率', Number(data.disk.percent), cfg.disk, data.disk.mount || '');
  }
}

/** 会话断开后清理该主机的告警状态（同一主机仍有其它会话时保留） */
function clearAlertsForHost(hostId) {
  if (!hostId) return;
  for (const sessionId of Array.from(sessionHosts.keys())) {
    if (sessionHosts.get(sessionId) === hostId) return;
  }
  for (const key of Array.from(monitorAlertState.keys())) {
    if (key.startsWith(hostId + '|')) monitorAlertState.delete(key);
  }
}


/** 会话建立后按已保存规则自动创建端口转发 */
async function autoStartTunnels(sessionId, hostId) {
  if (!sessionId || !hostId) return { started: 0 };
  if (!vault || vault.locked || !vault.getData()) return { started: 0 };
  const rules = (vault.getData().tunnels || []).filter((t) => t.hostId === hostId && t.autoStart);
  if (!rules.length) return { started: 0 };
  let started = 0;
  let failed = 0;
  for (const rule of rules) {
    try {
      await sshManager.createTunnel(sessionId, {
        type: rule.type,
        lhost: rule.lhost,
        lport: rule.lport,
        rhost: rule.rhost,
        rport: rule.rport,
        bindHost: rule.bindHost,
      });
      started += 1;
    } catch {
      failed += 1;
    }
  }
  if (started) toast('ok', '已自动建立 ' + started + ' 条端口转发');
  if (failed) toast('warn', '有 ' + failed + ' 条端口转发未能建立（端口可能被占用）');
  return { started, failed };
}

function requireVault() {
  if (!vault || vault.locked || !vault.getData()) {
    throw new Error('本地保险库已锁定，请先解锁');
  }
  return vault;
}

function findHost(id) {
  const data = requireVault().getData();
  return data.hosts.find((h) => h.id === id) || null;
}

function sanitizeHost(host) {
  if (!host) return null;
  const { password, privateKey, passphrase, proxy, ...rest } = host;
  return {
    ...rest,
    proxy: proxy
      ? {
          type: proxy.type || 'none',
          host: proxy.host || '',
          port: proxy.port || 0,
          username: proxy.username || '',
          hasPassword: Boolean(proxy.password),
        }
      : { type: 'none', host: '', port: 0, username: '', hasPassword: false },
    hasPassword: Boolean(password),
    hasPrivateKey: Boolean(privateKey || privateKeyPath(host)),
    hasPassphrase: Boolean(passphrase),
  };
}

function privateKeyPath(host) {
  return host.privateKeyPath || '';
}

function sanitizeGroup(group) {
  return group ? { ...group } : null;
}

function normalizeHostPayload(payload, existing) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const authTypes = ['password', 'key', 'agent'];
  const host = existing ? { ...existing } : {};

  host.name = sanitizeText(p.name || existing?.name || p.host || '未命名主机', 80);
  host.host = sanitizeText(p.host ?? existing?.host ?? '', 255).trim();
  if (!host.host) throw new Error('请填写主机地址');
  host.port = clamp(p.port ?? existing?.port ?? DEFAULT_HOST_PORT, 1, 65535);
  host.username = sanitizeText(p.username ?? existing?.username ?? '', 64).trim() || 'root';
  host.authType = authTypes.includes(p.authType) ? p.authType : existing?.authType || 'password';
  host.groupId = p.groupId === undefined ? existing?.groupId ?? null : p.groupId || null;
  host.tags = Array.isArray(p.tags)
    ? p.tags.map((t) => sanitizeText(t, 24)).filter(Boolean).slice(0, 12)
    : existing?.tags || [];
  host.note = sanitizeText(p.note ?? existing?.note ?? '', 600);
  host.favorite = p.favorite === undefined ? Boolean(existing?.favorite) : toBool(p.favorite);
  host.color = sanitizeText(p.color || existing?.color || '', 24);
  host.jumpHostIds = Array.isArray(p.jumpHostIds)
    ? p.jumpHostIds.filter((x) => typeof x === 'string').slice(0, 5)
    : existing?.jumpHostIds || [];
  host.jumpHostId = p.jumpHostId === undefined ? existing?.jumpHostId || null : p.jumpHostId || null;
  host.privateKeyPath = sanitizeText(p.privateKeyPath ?? existing?.privateKeyPath ?? '', 600);
  host.startupCommand = sanitizeText(p.startupCommand ?? existing?.startupCommand ?? '', 600);
  host.readyTimeout = clamp(p.readyTimeout ?? existing?.readyTimeout ?? 20000, 3000, 180000);
  host.keepaliveInterval = clamp(
    p.keepaliveInterval ?? existing?.keepaliveInterval ?? 30000,
    0,
    120000
  );
  host.terminal = {
    cols: clamp(p.terminal?.cols ?? existing?.terminal?.cols ?? 0, 0, 500),
    rows: clamp(p.terminal?.rows ?? existing?.terminal?.rows ?? 0, 0, 300),
    encoding: sanitizeText(p.terminal?.encoding ?? existing?.terminal?.encoding ?? 'utf-8', 20),
  };

  // 密钥类敏感字段：只有显式传入 secrets 时才覆盖
  const secrets = p.secrets && typeof p.secrets === 'object' ? p.secrets : null;

  const proxyIn = p.proxy !== undefined ? p.proxy : existing?.proxy;
  if (proxyIn && typeof proxyIn === 'object' && ['none', 'socks5', 'http'].includes(proxyIn.type) && proxyIn.type !== 'none') {
    const typedPassword = String(proxyIn.password || '');
    const keepPassword = secrets && Object.prototype.hasOwnProperty.call(secrets, 'proxyPassword')
      ? String(secrets.proxyPassword || '')
      : typedPassword || (existing?.proxy?.password || '');
    host.proxy = {
      type: proxyIn.type,
      host: sanitizeText(proxyIn.host, 255),
      port: clamp(proxyIn.port || 1080, 1, 65535),
      username: sanitizeText(proxyIn.username, 120),
      password: keepPassword,
    };
  } else {
    host.proxy = { type: 'none', host: '', port: 0, username: '', password: '' };
  }
  if (secrets) {
    if (Object.prototype.hasOwnProperty.call(secrets, 'password')) host.password = String(secrets.password || '');
    if (Object.prototype.hasOwnProperty.call(secrets, 'privateKey')) host.privateKey = String(secrets.privateKey || '');
    if (Object.prototype.hasOwnProperty.call(secrets, 'passphrase')) host.passphrase = String(secrets.passphrase || '');
    if (Object.prototype.hasOwnProperty.call(secrets, 'proxyPassword') && host.proxy) host.proxy.password = String(secrets.proxyPassword || '');
  }
  if (!existing) {
    host.password = host.password || '';
    host.privateKey = host.privateKey || '';
    host.passphrase = host.passphrase || '';
  }

  host.id = existing?.id || randomId('h_');
  host.createdAt = existing?.createdAt || new Date().toISOString();
  host.updatedAt = new Date().toISOString();
  return host;
}

function resolveHostForConnect({ hostId, host, jumpHostIds }) {
  let target = hostId ? findHost(hostId) : null;
  if (!target && host && typeof host === 'object') {
    target = { ...host };
    if (!target.id) target.id = null;
  }
  if (!target) throw new Error('主机不存在或已被删除');
  if (!target.host) throw new Error('主机地址为空');
  const ids = Array.isArray(jumpHostIds)
    ? jumpHostIds
    : Array.isArray(target.jumpHostIds) && target.jumpHostIds.length
      ? target.jumpHostIds
      : target.jumpHostId
        ? [target.jumpHostId]
        : [];
  const jumpHosts = ids
    .filter((id) => id !== target.id)
    .map((id) => findHost(id))
    .filter(Boolean)
    .map((h) => ({ ...h }));
  return { ...target, jumpHosts };
}

// ---------------------------------------------------------------- 窗口

function hardenWebContents(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    const current = contents.getURL();
    if (url.split('#')[0] !== current.split('#')[0]) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    title: APP_NAME,
    backgroundColor: '#08080a',
    icon: app.isPackaged ? undefined : path.join(rootDir, 'build', 'icon.ico'),
    backgroundMaterial: process.platform === 'win32' ? 'acrylic' : undefined,
    vibrancy: process.platform === 'darwin' ? 'under-window' : undefined,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      webviewTag: false,
      devTools: true,
    },
  });

  hardenWebContents(mainWindow.webContents);
  mainWindow.loadFile(path.join(rootDir, 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('maximize', () => send('window:maximized', true));
  mainWindow.on('unmaximize', () => send('window:maximized', false));
  mainWindow.on('close', (event) => {
    if (isQuitting || !tray) return;
    event.preventDefault();
    mainWindow.hide();
    if (!trayHintShown) {
      trayHintShown = true;
      try {
        tray.displayBalloon({
          title: APP_NAME,
          content: '已最小化到托盘，SSH 连接保持在线。',
        });
      } catch {}
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });
}

/**
 * 子窗口关闭后的短暂保护期。
 * 子窗口（尤其设置窗，尺寸与主窗接近）被销毁时，同一次点击/连击的后续鼠标消息
 * 会落到紧接着回到前台的主窗口上，正好命中主窗标题栏同位置的「关闭/最小化」按钮，
 * 表现为「关掉设置窗口，主窗口也被一起关了」。这里在子窗口关闭后的一小段时间内
 * 忽略主窗口的关闭/最小化指令，让用户必须重新点一次才会生效。
 */
const CHILD_CLOSE_GUARD_MS = 700;
let childClosedAt = 0;
function markChildClosed() {
  childClosedAt = Date.now();
}
function childCloseGuard() {
  return Date.now() - childClosedAt < CHILD_CLOSE_GUARD_MS;
}

/**
 * 窗口被最小化/隐藏的父窗口"拥有"时，Windows 会连同隐藏子窗口，
 * 之后再 show() 也不会出现。打开设置前先解除这种父子关系。
 */
function detachIfParentHidden(win) {
  const parent = win.getParentWindow();
  if (parent && !parent.isDestroyed() && (parent.isMinimized() || !parent.isVisible())) {
    win.setParentWindow(null);
  }
}

function openSettingsWindow(section = 'appearance') {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    detachIfParentHidden(settingsWindow);
    if (settingsWindow.isMinimized()) settingsWindow.restore();
    settingsWindow.show();
    settingsWindow.focus();
    settingsWindow.webContents.send('settings:goto', section);
    return { created: false };
  }
  // 主窗口不可见时（例如刚打开迷你窗口、主窗口被最小化）不要建立父子关系，
  // 否则设置窗口会被父窗口一起隐藏，且后续从任何入口都无法打开
  const canParent = Boolean(
    mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()
  );
  settingsWindow = new BrowserWindow({
    width: 1000,
    height: 740,
    minWidth: 860,
    minHeight: 600,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    parent: canParent ? mainWindow : undefined,
    modal: false,
    backgroundColor: '#08080a',
    backgroundMaterial: process.platform === 'win32' ? 'acrylic' : undefined,
    vibrancy: process.platform === 'darwin' ? 'under-window' : undefined,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  hardenWebContents(settingsWindow.webContents);
  settingsWindow.loadFile(path.join(rootDir, 'renderer', 'settings.html'), { query: { section } });
  settingsWindow.once('ready-to-show', () => settingsWindow.show());
  settingsWindow.on('closed', () => {
    settingsWindow = null;
    markChildClosed();
  });
  return { created: true };
}

/** 独立的登录页：所有账号授权都在这里发起，应用内部只负责切换/退出 */
function openLoginWindow(provider = '') {
  if (loginWindow && !loginWindow.isDestroyed()) {
    if (loginWindow.isMinimized()) loginWindow.restore();
    loginWindow.show();
    loginWindow.focus();
    return { created: false };
  }
  loginWindow = new BrowserWindow({
    width: 480,
    height: 560,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    parent: mainWindow || undefined,
    modal: false,
    backgroundColor: '#08080a',
    backgroundMaterial: process.platform === 'win32' ? 'acrylic' : undefined,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  hardenWebContents(loginWindow.webContents);
  loginWindow.loadFile(path.join(rootDir, 'renderer', 'login.html'), { query: { provider } });
  loginWindow.once('ready-to-show', () => loginWindow.show());
  loginWindow.on('closed', () => {
    loginWindow = null;
    markChildClosed();
  });
  return { created: true };
}

/** 迷你窗口：常驻的小面板，快速连接主机 */
function openMiniWindow() {
  if (miniWindow && !miniWindow.isDestroyed()) {
    miniWindow.show();
    miniWindow.focus();
    return { created: false };
  }
  const pinned = settingsStore ? settingsStore.get('ui.miniPinned', true) !== false : true;
  miniWindow = new BrowserWindow({
    width: 340,
    height: 460,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    alwaysOnTop: pinned,
    skipTaskbar: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    backgroundColor: '#08080a',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  if (pinned) miniWindow.setAlwaysOnTop(true, 'floating');
  hardenWebContents(miniWindow.webContents);
  miniWindow.loadFile(path.join(rootDir, 'renderer', 'mini.html'));
  miniWindow.once('ready-to-show', () => miniWindow.show());
  miniWindow.on('closed', () => {
    miniWindow = null;
    markChildClosed();
  });
  return { created: true };
}

/** 面板连接子窗口：宝塔 / 1Panel 的连接与管理 */
function openPanelWindow() {
  if (panelWindow && !panelWindow.isDestroyed()) {
    if (panelWindow.isMinimized()) panelWindow.restore();
    panelWindow.show();
    panelWindow.focus();
    return { created: false };
  }
  panelWindow = new BrowserWindow({
    width: 1120,
    height: 740,
    minWidth: 900,
    minHeight: 600,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#08080a',
    backgroundMaterial: process.platform === 'win32' ? 'acrylic' : undefined,
    vibrancy: process.platform === 'darwin' ? 'under-window' : undefined,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  hardenWebContents(panelWindow.webContents);
  panelWindow.loadFile(path.join(rootDir, 'renderer', 'panel.html'));
  panelWindow.once('ready-to-show', () => panelWindow.show());
  panelWindow.on('closed', () => {
    panelWindow = null;
    markChildClosed();
    panelSessions.clear();
  });
  return { created: true };
}

/** FTP / FTPS 文件管理子窗口 */
function openFtpWindow() {
  if (ftpWindow && !ftpWindow.isDestroyed()) {
    if (ftpWindow.isMinimized()) ftpWindow.restore();
    ftpWindow.show();
    ftpWindow.focus();
    return { created: false };
  }
  ftpWindow = new BrowserWindow({
    width: 1040,
    height: 700,
    minWidth: 860,
    minHeight: 560,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#08080a',
    backgroundMaterial: process.platform === 'win32' ? 'acrylic' : undefined,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  hardenWebContents(ftpWindow.webContents);
  ftpWindow.loadFile(path.join(rootDir, 'renderer', 'ftp.html'));
  ftpWindow.once('ready-to-show', () => ftpWindow.show());
  ftpWindow.on('closed', () => {
    ftpWindow = null;
    markChildClosed();
    for (const [id, session] of ftpSessions) {
      try {
        session.client.destroy();
      } catch {}
      ftpSessions.delete(id);
    }
  });
  return { created: true };
}

/** SFTP 双栏窗口：左本地 / 右远端（复用 SSH 会话与 sftp IPC） */
function openSftpWindow() {
  if (sftpWindow && !sftpWindow.isDestroyed()) {
    if (sftpWindow.isMinimized()) sftpWindow.restore();
    sftpWindow.show();
    sftpWindow.focus();
    return { created: false };
  }
  sftpWindow = new BrowserWindow({
    width: 1120,
    height: 720,
    minWidth: 900,
    minHeight: 560,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#08080a',
    backgroundMaterial: process.platform === 'win32' ? 'acrylic' : undefined,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  hardenWebContents(sftpWindow.webContents);
  sftpWindow.loadFile(path.join(rootDir, 'renderer', 'sftp.html'));
  sftpWindow.once('ready-to-show', () => sftpWindow.show());
  sftpWindow.on('closed', () => {
    sftpWindow = null;
    markChildClosed();
  });
  return { created: true };
}

// ---------------------------------------------------------------- AI 助手
// API Key 与云端会话一致，用 safeStorage 单独加密落盘（不进 settings.json 明文）
let aiApiKeyCache = null;
let aiBusy = false;
let aiTask = null; // 后台保活任务 { id, text, startedAt, status, result, error, step }
const aiApprovals = new Map(); // approvalId -> { resolve, timer }
let aiSeq = 0;

function aiKeyFile() {
  return path.join(app.getPath('userData'), 'ai-key.json');
}

function readAiKey() {
  if (aiApiKeyCache !== null) return aiApiKeyCache;
  try {
    const raw = JSON.parse(fs.readFileSync(aiKeyFile(), 'utf8'));
    if (!raw || raw.format !== 'wenchen-ssh-ai-key' || !raw.payload) {
      aiApiKeyCache = '';
      return '';
    }
    aiApiKeyCache = safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(Buffer.from(raw.payload, 'base64'))
      : '';
  } catch {
    aiApiKeyCache = '';
  }
  return aiApiKeyCache;
}

function writeAiKey(key) {
  const value = String(key || '').trim();
  aiApiKeyCache = value;
  try {
    if (!value) {
      fs.rmSync(aiKeyFile(), { force: true });
      return;
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭据不可用，无法安全保存 API Key');
    const payload = safeStorage.encryptString(value).toString('base64');
    fs.writeFileSync(aiKeyFile(), JSON.stringify({ format: 'wenchen-ssh-ai-key', v: 1, payload }), { mode: 0o600 });
  } catch (err) {
    throw new Error('保存 API Key 失败：' + err.message);
  }
}

/** 对外展示的 AI 配置（不含密钥本体） */
function aiConfigPublic() {
  const cfg = (settingsStore && settingsStore.get('ai', {})) || {};
  const preset = aiLib.presetOf(cfg.provider);
  const baseUrl = String(cfg.baseUrl || (preset && preset.baseUrl) || '').trim();
  const model = String(cfg.model || (preset && preset.models && preset.models[0]) || '').trim();
  const hasKey = Boolean(readAiKey());
  return {
    provider: cfg.provider || '',
    providerLabel: preset ? preset.label : '',
    baseUrl: cfg.baseUrl || '',
    effectiveBaseUrl: baseUrl,
    model,
    modelInput: cfg.model || '',
    approval: ['manual', 'assistant', 'none'].includes(cfg.approval) ? cfg.approval : 'manual',
    pinned: cfg.pinned !== false,
    hasKey,
    ready: Boolean(cfg.provider && baseUrl && model && hasKey),
    presets: aiLib.PRESETS,
  };
}

/** AI 助手窗口：固定尺寸的迷你窗（不可调整大小），支持置顶 */
function openAiWindow() {
  if (!aiConfigPublic().ready) return { created: false, needConfig: true };
  if (aiWindow && !aiWindow.isDestroyed()) {
    aiWindow.show();
    aiWindow.focus();
    return { created: false };
  }
  const pinned = settingsStore ? settingsStore.get('ai.pinned', true) !== false : true;
  const width = 424;
  const height = 646;
  let x;
  let y;
  try {
    const area = screen.getPrimaryDisplay().workArea;
    x = Math.round(area.x + area.width - width - 28);
    y = Math.round(area.y + area.height - height - 28);
  } catch {}
  aiWindow = new BrowserWindow({
    width,
    height,
    x,
    y,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    alwaysOnTop: pinned,
    skipTaskbar: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    backgroundColor: '#08080a',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  if (pinned) aiWindow.setAlwaysOnTop(true, 'floating');
  hardenWebContents(aiWindow.webContents);
  aiWindow.loadFile(path.join(rootDir, 'renderer', 'ai.html'));
  aiWindow.once('ready-to-show', () => aiWindow.show());
  aiWindow.on('closed', () => {
    aiWindow = null;
    markChildClosed();
    for (const [, entry] of aiApprovals) {
      clearTimeout(entry.timer);
      entry.resolve(false);
    }
    aiApprovals.clear();
    for (const [, entry] of aiChoices) {
      clearTimeout(entry.timer);
      entry.resolve('');
    }
    aiChoices.clear();
    for (const [, entry] of aiPendingConnects) {
      clearTimeout(entry.timer);
      entry.resolve({ sessionId: '', error: 'AI 窗口已关闭' });
    }
    aiPendingConnects.clear();
  });
  return { created: true };
}

function setAiTop(pinned) {
  if (aiWindow && !aiWindow.isDestroyed()) {
    aiWindow.setAlwaysOnTop(Boolean(pinned), 'floating');
  }
  return Boolean(pinned);
}

function aiSend(payload) {
  if (aiWindow && !aiWindow.isDestroyed() && aiWindow.webContents && !aiWindow.webContents.isDestroyed()) {
    aiWindow.webContents.send('ai:event', payload);
  }
}

const AI_SYSTEM_PROMPT = [
  '你是「文谶 SSH 工作台」内置的 AI 助手。这个应用是 SSH 客户端：用户管理「已保存的服务器」和「已连接的会话」，你可以通过这些会话在服务器上执行命令。',
  '执行范围（重要）：',
  'A. 你只能操作应用内的服务器会话，**不能执行用户本机的命令、不能读写本机文件**。若用户要求操作“本机/本地电脑/Windows”，说明你只能通过 SSH 会话操作服务器，并请对方指定目标服务器。',
  'B. 用户说“查一下磁盘/内存/负载/进程/服务/日志/端口/Nginx/MySQL”等运维话题时，默认指的是某台服务器，而不是用户本机。',
  'C. 确定目标服务器的顺序：① 先 list_sessions 看已连接的会话；只有一台就直接用，多台而用户没指明就用 ask_user 让用户选。② 没有会话时，先 list_hosts 看已保存的服务器；只有一台就直接 connect_host 连它；多台而用户没指明就用 ask_user 把主机名列成选项让用户选。③ 用户已指明某台服务器时，按名称/地址匹配并在必要时 connect_host。',
  'D. 目标不明确时先问（ask_user），不要猜，也不要在没连上的情况下编造输出。',
  '规则：',
  '1. 用简体中文回答，简洁直接，先给结论再给细节；命令与输出用 Markdown 代码块。',
  '2. run_command 必须带 session_id 与 explanation（这条命令做什么、为什么需要），会展示给用户审批；命令会写进对应终端里真正执行，用户能看到。',
  '3. 一次只执行一条命令，看到结果再决定下一步；不要凭空假设执行结果。',
  '4. 安装、编译、备份等长命令：把 timeout 设到 300-600 秒。若返回说「仍在终端里继续运行」，说明它没被打断、还在跑——不要重复执行同一条重命令，稍后用轻量命令（pgrep / ls / tail / date）确认进度，最多再查 2 次，仍没有结果就告诉用户命令还在运行、完成后可以再问你。',
  '5. 涉及删除、覆盖、重启、改权限、改配置、装包、云端上传/覆盖等操作前，先说清后果并等用户确认。',
  '6. 云端相关：查状态用 cloud_status（只读），加密上传用 cloud_push，拉取同步用 cloud_pull；后两个会改动数据，需用户审批。',
  '7. 连接服务器用 connect_host（参数可以是主机名、地址或 id）；连接成功后你才可以在该会话上执行命令。',
  '8. 面板管理相关：list_panels 列出已保存面板，panel_query 查看系统概览 / 网站 / 容器 / 数据库（只读）。FTP 相关：list_ftp_servers 列出已保存的 FTP 连接，ftp_list 连接并列目录（只读）。不确定目标时用 ask_user 让用户选。',
  '9. 用户只是聊天或提问时，直接回答，不必调用工具。',
].join('\n');

const AI_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_hosts',
      description: '列出用户已保存的 SSH 主机（只读）',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_sessions',
      description: '列出当前已连接的 SSH 会话（只读），用于确定在哪个会话上执行命令',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cloud_status',
      description: '查看云端同步状态：是否已登录、云端版本号、上次同步时间（只读）',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cloud_push',
      description: '云端加密上传：把本地保险库中指定类别的数据加密后上传到云端备份。会写云端数据，需要用户审批',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'array',
            items: { type: 'string', enum: ['hosts', 'groups', 'snippets', 'tunnels', 'panels', 'ftpServers'] },
            description: '要备份的类别，留空表示全部',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cloud_pull',
      description: '云端同步：把云端备份的数据拉取到本地。默认按 id 合并，mode=replace 时整体覆盖。会改动本地数据，需要用户审批',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'array',
            items: { type: 'string', enum: ['hosts', 'groups', 'snippets', 'tunnels', 'panels', 'ftpServers'] },
            description: '要拉取的类别，留空表示全部',
          },
          mode: { type: 'string', enum: ['merge', 'replace'], description: 'merge（默认）或 replace' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'connect_host',
      description:
        '连接「已保存的服务器」中的某一台，建立 SSH 会话（会在主窗口打开对应终端标签）。连接成功后用 run_command 在该会话上执行命令。参数可传主机名、地址或 id。',
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string', description: '主机名 / 主机地址 / 主机 id，来自 list_hosts' },
        },
        required: ['host'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_user',
      description:
        '不确定该操作哪台服务器、或需要用户在多个选项中做选择时，用这个工具向用户提问；调用后会暂停，等用户点选后你把结果当作用户答复。',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: '要问用户的问题，一句话说清' },
          options: {
            type: 'array',
            description: '2-6 个候选选项',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: '选项标题，例如服务器名称' },
                description: { type: 'string', description: '补充说明，例如 user@host:port' },
              },
              required: ['label'],
            },
          },
          allow_free_text: { type: 'boolean', description: '是否允许用户自己输入答案' },
        },
        required: ['question', 'options'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        '在已连接的 SSH 会话上执行一条命令并返回输出（命令会写进该会话的终端里真正执行）。只能通过会话执行，不能在本机执行。执行前需用户审批。命令可能长时间不结束，可用 timeout 指定等待秒数（默认 60，最长 600）。',
      parameters: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: '已连接会话的 id，来自 list_sessions 或 connect_host 的返回' },
          command: { type: 'string', description: '要执行的命令' },
          explanation: { type: 'string', description: '这条命令做了什么、为什么需要执行（给用户看，必填）' },
          timeout: { type: 'number', description: '等待结束的秒数，10-600，默认 60；安装/编译类长命令可给 300-600' },
        },
        required: ['session_id', 'command', 'explanation'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_panels',
      description: '列出用户已保存的面板管理连接（宝塔 / 1Panel，只读），返回 id、名称、类型、地址',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'panel_query',
      description:
        '查询面板管理的实时信息（只读）：overview 系统概览、sites 网站列表、containers 容器列表、databases 数据库列表。panel 参数可以是面板名称、地址或 id（来自 list_panels）。',
      parameters: {
        type: 'object',
        properties: {
          panel: { type: 'string', description: '面板名称 / 地址 / id，来自 list_panels' },
          query: {
            type: 'string',
            enum: ['overview', 'sites', 'containers', 'databases'],
            description: '要查询的内容',
          },
        },
        required: ['panel', 'query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_ftp_servers',
      description: '列出用户已保存的 FTP/FTPS 连接（只读），返回 id、名称、主机、端口、用户',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ftp_list',
      description:
        '连接已保存的 FTP/FTPS 服务器并列出指定目录下的文件（只读，查完自动断开）。server 参数可以是名称、主机或 id（来自 list_ftp_servers）。',
      parameters: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'FTP 连接名称 / 主机 / id，来自 list_ftp_servers' },
          path: { type: 'string', description: '要列出的目录，留空表示根目录' },
        },
        required: ['server'],
      },
    },
  },
];

function aiHostsBrief() {
  const data = vault && !vault.locked ? vault.getData() : null;
  const hosts = (data && data.hosts) || [];
  const connected = new Set(aiSessionsBrief().map((s) => s.host_id).filter(Boolean));
  return hosts.slice(0, 60).map((h) => ({
    id: h.id,
    name: h.name || h.host,
    host: h.host,
    port: h.port,
    user: h.username || h.user || '',
    group: h.group || '',
    connected: connected.has(h.id),
  }));
}

function aiSessionsBrief() {
  const out = [];
  if (!sshManager) return out;
  for (const [id, s] of sshManager.sessions) {
    if (!s || s.closed) continue;
    out.push({
      session_id: id,
      host_id: s.hostId || '',
      host_name: s.hostName,
      host: (s.host && s.host.host) || '',
      status: 'connected',
    });
  }
  return out;
}

/** 按 id / 名称 / 地址 在已保存主机里找目标（先精确，再模糊） */
function aiFindHost(query) {
  const data = vault && !vault.locked ? vault.getData() : null;
  const hosts = (data && data.hosts) || [];
  const key = String(query || '').trim().toLowerCase();
  if (!key) return { host: null, reason: 'empty' };
  const exact = hosts.find(
    (h) => h.id === query || String(h.name || '').toLowerCase() === key || String(h.host || '').toLowerCase() === key
  );
  if (exact) return { host: exact, reason: 'exact' };
  const fuzzy = hosts.filter(
    (h) => String(h.name || '').toLowerCase().includes(key) || String(h.host || '').toLowerCase().includes(key)
  );
  if (fuzzy.length === 1) return { host: fuzzy[0], reason: 'fuzzy' };
  return { host: null, reason: fuzzy.length ? 'ambiguous' : 'missing', candidates: fuzzy };
}

/** 面板 / FTP 记录按 id、名称或主机匹配（供 AI 工具使用） */
function aiFindRecord(list, query) {
  const key = String(query || '').trim().toLowerCase();
  if (!key) return { record: null, reason: 'empty' };
  const hit = (r) =>
    r.id === query || String(r.name || '').toLowerCase() === key || String(r.host || '').toLowerCase() === key;
  const exact = list.find(hit);
  if (exact) return { record: exact, reason: 'exact' };
  const fuzzy = list.filter(
    (r) => String(r.name || '').toLowerCase().includes(key) || String(r.host || '').toLowerCase().includes(key)
  );
  if (fuzzy.length === 1) return { record: fuzzy[0], reason: 'fuzzy' };
  return { record: null, reason: fuzzy.length ? 'ambiguous' : 'missing', candidates: fuzzy };
}

function aiPanelsBrief() {
  const data = vault && !vault.locked ? vault.getData() : null;
  const list = (data && data.panels) || [];
  return list.slice(0, 40).map((p) => ({
    id: p.id,
    name: p.name || p.host,
    type: PANEL_TYPES[p.type] || p.type,
    host: p.host,
    port: p.port,
    has_api_key: Boolean(p.apiKey),
  }));
}

function aiFtpBrief() {
  const data = vault && !vault.locked ? vault.getData() : null;
  const list = (data && data.ftpServers) || [];
  return list.slice(0, 40).map((s) => ({
    id: s.id,
    name: s.name || s.host,
    host: s.host,
    port: s.port,
    user: s.user || '',
    secure: s.secure || 'none',
  }));
}

/** 等渲染端把「会话已建立」报回来（连接过程由主窗口的终端接管） */
const aiPendingConnects = new Map(); // requestId -> { resolve, timer }
function aiConnectHost(hostId) {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('主窗口未就绪，无法建立连接');
  const requestId = 'conn_' + ++aiSeq;
  send('host:connect', { hostId, fromAi: true, requestId });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      aiPendingConnects.delete(requestId);
      reject(new Error('连接超时（30 秒），请确认主机可用或先在应用里手动连接'));
    }, 30000);
    aiPendingConnects.set(requestId, {
      resolve: (payload) => {
        clearTimeout(timer);
        aiPendingConnects.delete(requestId);
        if (payload && payload.sessionId) resolve(payload);
        else reject(new Error((payload && payload.error) || '连接失败'));
      },
      timer,
    });
  });
}

/** 等用户点选答案；超时按「未选择」处理 */
const aiChoices = new Map(); // id -> { resolve, timer }
function aiRequestChoice({ question, options, allowFreeText }) {
  const id = 'ask_' + ++aiSeq;
  try {
    if (aiWindow && !aiWindow.isDestroyed() && !aiWindow.isFocused()) aiWindow.flashFrame(true);
  } catch {}
  aiSend({ type: 'choice-request', id, question, options, allowFreeText, at: Date.now() });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      aiChoices.delete(id);
      aiSend({ type: 'choice-result', id, value: '', timeout: true });
      resolve({ value: '', timeout: true });
    }, 300000);
    aiChoices.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        aiChoices.delete(id);
        resolve({ value: String(value == null ? '' : value) });
      },
      timer,
    });
  });
}

/** 弹回渲染端等待用户点「允许/拒绝」；超时按拒绝处理 */
function aiRequestApproval({ command, explanation, scope, label }) {
  const id = 'apr_' + ++aiSeq;
  // 用户可能在别的窗口里，闪一下任务栏提示有待审批的命令
  try {
    if (aiWindow && !aiWindow.isDestroyed() && !aiWindow.isFocused()) aiWindow.flashFrame(true);
  } catch {}
  aiSend({ type: 'approval-request', id, command, explanation, scope, label, at: Date.now() });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      aiApprovals.delete(id);
      aiSend({ type: 'approval-result', id, allow: false, timeout: true });
      resolve({ allow: false, timeout: true });
    }, 180000);
    aiApprovals.set(id, {
      resolve: (allow) => {
        clearTimeout(timer);
        aiApprovals.delete(id);
        resolve({ allow: Boolean(allow) });
      },
      timer,
    });
  });
}

/** 执行一次工具调用：审批策略在此生效 */
async function aiRunTool(call, ctx) {
  const name = String(call.name || '');
  if (name === 'list_hosts') {
    const hosts = aiHostsBrief();
    return {
      ok: true,
      count: hosts.length,
      hosts,
      note: hosts.length === 1 ? '只有一台服务器，可以直接 connect_host 连它' : '没有指定服务器时，请用 ask_user 让用户选择',
    };
  }
  if (name === 'list_sessions') {
    const sessions = aiSessionsBrief();
    return {
      ok: true,
      count: sessions.length,
      sessions,
      note: sessions.length ? '可直接用 session_id 执行命令' : '当前没有已连接的会话，需要先 connect_host',
    };
  }
  if (name === 'connect_host') {
    const query = String(call.args.host || call.args.host_id || call.args.name || '').trim();
    const found = aiFindHost(query);
    if (!found.host) {
      const hosts = aiHostsBrief();
      return {
        ok: false,
        error:
          found.reason === 'missing' || found.reason === 'empty'
            ? '没有找到这台服务器，请从已保存的服务器里选'
            : '匹配到多台服务器，请让用户确认',
        candidates: (found.candidates && found.candidates.length ? found.candidates : hosts).slice(0, 10).map((h) => ({
          id: h.id,
          name: h.name || h.host,
          host: h.host,
          port: h.port,
          user: h.username || h.user || '',
        })),
        hint: '可以调用 ask_user 把 candidates 列成选项让用户选，然后再 connect_host',
      };
    }
    const host = found.host;
    const label = (host.name || host.host) + ' · ' + (host.username || host.user || '') + '@' + host.host + ':' + (host.port || 22);
    // 已经连着就直接复用，不再重复建会话
    const existing = aiSessionsBrief().find((s) => s.host_id === host.id);
    if (existing) {
      return { ok: true, reused: true, session_id: existing.session_id, host_name: existing.host_name, where: '已存在的会话' };
    }
    aiSend({ type: 'tool-running', command: '连接 ' + (host.name || host.host), explanation: '建立 SSH 会话，后续命令在该会话上执行', scope: 'connect', label: '建立连接' });
    audit({ action: 'ai_connect', detail: (host.username || host.user || '') + '@' + host.host + ':' + (host.port || 22) });
    try {
      const res = await aiConnectHost(host.id);
      return {
        ok: true,
        session_id: res.sessionId,
        host_name: res.hostName || host.name || host.host,
        where: label,
        note: '已连接，可以用 run_command 在该会话上执行命令',
      };
    } catch (err) {
      return { ok: false, error: '连接失败：' + (err.message || '未知错误') };
    }
  }
  if (name === 'ask_user') {
    const question = String(call.args.question || '').trim();
    const rawOptions = Array.isArray(call.args.options) ? call.args.options : [];
    const options = rawOptions
      .map((opt) => {
        if (typeof opt === 'string') return { label: opt, description: '' };
        return { label: String((opt && opt.label) || '').trim(), description: String((opt && opt.description) || '').trim() };
      })
      .filter((opt) => opt.label)
      .slice(0, 6);
    if (!question || !options.length) return { ok: false, error: 'ask_user 需要 question 与至少一个 options' };
    const res = await aiRequestChoice({ question, options, allowFreeText: call.args.allow_free_text !== false });
    if (!res.value) return { ok: false, timeout: Boolean(res.timeout), error: '用户没有选择（可能暂时离开），请先给出建议或稍后再问' };
    return { ok: true, answer: res.value };
  }
  if (name === 'list_panels') {
    const panels = aiPanelsBrief();
    return {
      ok: true,
      count: panels.length,
      panels,
      note: panels.length ? '用 panel_query 查看某个面板的概览/网站/容器/数据库' : '还没有保存面板连接（面板管理窗口里可以添加）',
    };
  }
  if (name === 'panel_query') {
    const query = String(call.args.query || 'overview').trim();
    const panels = aiPanelsBrief();
    const found = aiFindRecord(panels, call.args.panel);
    if (!found.record) {
      return {
        ok: false,
        error:
          found.reason === 'empty'
            ? 'panel_query 需要 panel 参数'
            : found.reason === 'missing'
              ? '没有找到这个面板，请从 list_panels 的结果里选'
              : '匹配到多个面板，请让用户确认',
        candidates: (found.candidates || panels).slice(0, 10),
      };
    }
    const rec = findPanel(found.record.id);
    if (!rec) return { ok: false, error: '面板记录已不存在' };
    const client = panelClientFor(rec.id);
    audit({ action: 'ai_panel_query', detail: query + ' @ ' + (rec.name || rec.host) });
    let data;
    try {
      if (query === 'sites') data = await client.sites();
      else if (query === 'containers') data = await client.containers();
      else if (query === 'databases') data = await client.databases();
      else data = await client.overview();
    } catch (err) {
      return { ok: false, error: '面板查询失败：' + (err.message || '未知错误') };
    }
    return {
      ok: true,
      panel: rec.name || rec.host,
      panel_type: PANEL_TYPES[rec.type] || rec.type,
      query,
      // 超长结果直接截断成文本，避免把大对象塞进上下文
      data: (() => {
        const raw = JSON.stringify(data);
        return raw.length > 12000 ? raw.slice(0, 12000) + '…(已截断)' : JSON.parse(raw);
      })(),
    };
  }
  if (name === 'list_ftp_servers') {
    const servers = aiFtpBrief();
    return {
      ok: true,
      count: servers.length,
      servers,
      note: servers.length ? '用 ftp_list 可以连接某个 FTP 并列出目录（只读）' : '还没有保存 FTP 连接（FTP 连接窗口里可以添加）',
    };
  }
  if (name === 'ftp_list') {
    const servers = aiFtpBrief();
    const found = aiFindRecord(servers, call.args.server);
    if (!found.record) {
      return {
        ok: false,
        error:
          found.reason === 'empty'
            ? 'ftp_list 需要 server 参数'
            : found.reason === 'missing'
              ? '没有找到这个 FTP 连接，请从 list_ftp_servers 的结果里选'
              : '匹配到多个 FTP 连接，请让用户确认',
        candidates: (found.candidates || servers).slice(0, 10),
      };
    }
    const rec = findFtpServer(found.record.id);
    if (!rec) return { ok: false, error: 'FTP 记录已不存在' };
    const dir = String(call.args.path || '').trim();
    const client = new FtpClient({
      host: rec.host,
      port: rec.port,
      user: rec.user,
      password: rec.password,
      secure: rec.secure,
    });
    audit({ action: 'ai_ftp_list', detail: (rec.name || rec.host) + ':' + dir });
    try {
      await client.connect();
      const pathName = dir || (await client.pwd());
      const rows = await client.list(pathName === '/' ? '' : pathName);
      return {
        ok: true,
        server: rec.name || rec.host,
        path: pathName,
        count: rows.length,
        entries: rows.slice(0, 200).map((r) => ({
          name: r.name,
          type: r.type === 'd' ? 'dir' : 'file',
          size: r.size,
          modified: r.modified || '',
        })),
      };
    } catch (err) {
      return { ok: false, error: 'FTP 列目录失败：' + (err.message || '未知错误') };
    } finally {
      try {
        client.destroy();
      } catch {}
    }
  }
  if (name === 'cloud_status') {
    if (!cloud) return { ok: false, error: '云端未就绪' };
    const st = await cloud.status();
    return {
      ok: true,
      loggedIn: Boolean(st.loggedIn),
      provider: st.providerLabel || '',
      autoSync: Boolean(st.autoSync),
      version: st.version || 0,
      lastSyncAt: st.lastSyncAt || '',
      hasVault: Boolean(st.hasVault),
    };
  }
  if (name === 'cloud_push' || name === 'cloud_pull') {
    if (!cloud) return { ok: false, error: '云端未就绪' };
    const isPush = name === 'cloud_push';
    const scope = Array.isArray(call.args.scope) ? call.args.scope.filter((k) => typeof k === 'string') : [];
    const scopeText = scope.length ? scope.join(' / ') : '全部类别';
    const command = (isPush ? 'cloud.push(' : 'cloud.pull(') + (scope.length ? JSON.stringify(scope) : '') + ')';
    const explanation = isPush
      ? '把本地保险库中的「' + scopeText + '」加密后上传覆盖/合并到云端备份'
      : '从云端备份拉取「' + scopeText + '」并' + (call.args.mode === 'replace' ? '覆盖' : '合并') + '到本地';
    const mode = ((settingsStore && settingsStore.get('ai.approval', 'manual')) || 'manual').trim();
    let approved = true;
    let autoNote = '';
    if (mode === 'none') {
      autoNote = '无需审批，已直接执行';
    } else if (mode === 'assistant') {
      // 云端写操作按「有副作用」处理，助手模式下也要人工确认
      aiSend({ type: 'approval-checked', command, reason: '云端上传/覆盖会改动远端数据' });
      const res = await aiRequestApproval({ command, explanation, scope: 'cloud', label: '云端同步' });
      approved = res.allow;
      autoNote = '云端写操作需人工确认';
    } else {
      const res = await aiRequestApproval({ command, explanation, scope: 'cloud', label: '云端同步' });
      approved = res.allow;
    }
    if (!approved) {
      audit({ action: 'ai_cloud_denied', detail: command });
      return { ok: false, denied: true, error: '用户拒绝了这次云端操作' };
    }
    aiSend({ type: 'tool-running', command, explanation, scope: 'cloud', label: '云端同步', autoNote });
    audit({ action: isPush ? 'ai_cloud_push' : 'ai_cloud_pull', detail: scopeText });
    const result = isPush ? await cloud.push(scope) : await cloud.pull(call.args.mode === 'replace' ? 'replace' : 'merge', scope);
    send('vault:changed', vault.status());
    send('cloud:event', { type: 'cloud', status: isPush ? 'pushed' : 'pulled', at: new Date().toISOString() });
    return {
      ok: true,
      action: isPush ? '云加密上传' : '云端拉取',
      scope: (result && result.scope) || scope,
      version: (result && result.version) || 0,
      counts: (result && result.counts) || null,
    };
  }
  if (name !== 'run_command') return { ok: false, error: '不支持的工具：' + name };

  const command = String(call.args.command || '').trim();
  const explanation = String(call.args.explanation || '').trim();
  const sessionId = String(call.args.session_id || '').trim();
  if (!command) return { ok: false, error: '命令为空' };
  // 只允许在应用内的 SSH 会话上执行；本机命令一律不执行
  if (call.args.scope === 'local') {
    return {
      ok: false,
      error: 'AI 只能通过应用内的 SSH 会话操作服务器，不能在本机执行命令。请先 list_sessions / connect_host 选定服务器再执行。',
    };
  }
  if (!sessionId) {
    const sessions = aiSessionsBrief();
    return {
      ok: false,
      error: '缺少 session_id：请先调用 list_sessions，或用 connect_host 连接目标服务器后再执行',
      sessions,
    };
  }
  const session = sshManager && sshManager.sessions.get(sessionId);
  if (!session || session.closed) {
    return { ok: false, error: '会话不存在或已断开，请重新 list_sessions 或 connect_host' };
  }

  const mode = ((settingsStore && settingsStore.get('ai.approval', 'manual')) || 'manual').trim();
  const label = 'SSH 终端：' + (session.hostName || '');
  let approved = true;
  let autoNote = '';
  if (mode === 'none') {
    approved = true;
    autoNote = '无需审批，已直接执行';
  } else if (mode === 'assistant') {
    aiSend({ type: 'approval-checking', command, explanation, scope: 'session', label });
    const verdict = await aiLib.judgeCommand({ cfg: ctx.cfg, apiKey: ctx.apiKey, command, explanation, scope: 'session' });
    if (verdict.allow) {
      approved = true;
      autoNote = '助手已自动批准：' + (verdict.reason || '低风险命令');
    } else {
      aiSend({ type: 'approval-checked', command, reason: verdict.reason });
      const res = await aiRequestApproval({ command, explanation, scope: 'session', label });
      approved = res.allow;
      autoNote = '助手建议人工确认：' + (verdict.reason || '风险未知');
    }
  } else {
    const res = await aiRequestApproval({ command, explanation, scope: 'session', label });
    approved = res.allow;
  }

  if (!approved) {
    audit({ action: 'ai_command_denied', detail: command.slice(0, 200) });
    return { ok: false, denied: true, error: '用户拒绝了这条命令，不要重复执行；请说明原因或换一种方式' };
  }

  aiSend({ type: 'tool-running', command, explanation, scope: 'session', label, autoNote });
  audit({ action: 'ai_command_run', detail: 'ssh:' + command.slice(0, 200) });
  let result;
  try {
    // 写到终端里执行：主窗口 / 迷你窗口都能看到这条命令被敲进去并运行
    const wantSec = clamp(Number(call.args.timeout) || 60, 10, 600);
    const shell = await sshManager.runInShell(sessionId, command, { timeout: wantSec * 1000 });
    result = {
      ok: shell.ok,
      code: shell.ok ? 0 : null,
      stdout: shell.output,
      stderr: shell.timedOut
        ? '命令在 ' + wantSec + ' 秒内没有结束' +
          (shell.stillRunning
            ? '，它仍在终端里继续运行（没有被打断）。请不要再重复执行同一条重命令；可以过一会儿用轻量命令（如 pgrep / ls / tail / date）确认进度，最多再查 2 次，仍无结果就告诉用户命令还在跑。'
            : '，只取回了部分输出')
        : '',
      ms: shell.ms,
    };
  } catch (err) {
    return { ok: false, error: err.message || '执行失败' };
  }
  return {
    ok: result.ok !== false,
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    duration_ms: result.ms,
    where: label,
    auto_approved: autoNote || undefined,
  };
}

/** 一轮对话（含工具循环），返回更新后的消息数组供渲染端保存 */
async function aiChat({ messages, text }) {
  if (aiBusy) throw new Error('AI 正在处理上一条消息，请稍候');
  const cfg = (settingsStore && settingsStore.get('ai', {})) || {};
  const apiKey = readAiKey();
  if (!apiKey) throw new Error('尚未配置 API Key（设置 → AI）');
  const preset = aiLib.presetOf(cfg.provider);
  const baseUrl = String(cfg.baseUrl || (preset && preset.baseUrl) || '').trim();
  const model = String(cfg.model || (preset && preset.models && preset.models[0]) || '').trim();
  if (!baseUrl || !model) throw new Error('尚未配置 AI 提供商或模型（设置 → AI）');

  // 只接受纯文本历史，避免渲染端塞入异常结构
  const conv = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m === 'object' && typeof m.role === 'string')
    .map((m) => {
      const out = { role: m.role, content: m.content == null ? '' : String(m.content) };
      if (Array.isArray(m.tool_calls)) out.tool_calls = m.tool_calls;
      if (m.tool_call_id) out.tool_call_id = String(m.tool_call_id);
      return out;
    })
    .slice(-40);
  conv.push({ role: 'user', content: String(text || '').trim() });

  const maxSteps = clamp(Number(cfg.maxSteps) || 6, 1, 10);
  aiBusy = true;

  // 后台保活任务：工具/命令执行再久也继续跑；窗口重载或 IPC 断开都不会丢掉回复，
  // 结果同时通过 ai:done 事件补发（ai:taskState 可查询/恢复）
  const task = {
    id: 'task_' + ++aiSeq,
    text: String(text || ''),
    startedAt: Date.now(),
    status: 'running',
    result: null,
    error: '',
  };
  aiTask = task;
  const heartbeat = setInterval(() => {
    if (task.status !== 'running') return;
    aiSend({
      type: 'heartbeat',
      elapsed: Math.round((Date.now() - task.startedAt) / 1000),
      text: task.text,
      phase: task.phase || '',
    });
  }, 10000);
  // 硬性看门狗：任何一步卡死超过 12 分钟就干净地收尾，绝不让「正在处理」永远挂住
  const watchdog = setTimeout(() => {
    if (task.status !== 'running') return;
    task.status = 'error';
    task.error = '任务执行超时（超过 12 分钟），已停止等待；命令可能仍在服务器终端里运行，可去终端查看';
    aiSend({ type: 'done', ok: false, taskId: task.id, text: task.text, error: task.error });
    aiBusy = false;
  }, 12 * 60 * 1000);
  // 收尾（成功/失败）只做一次：看门狗先收过就不再重复发
  const finish = (ok, out, error) => {
    if (task.status !== 'running') return;
    task.status = ok ? 'done' : 'error';
    if (ok) task.result = out;
    else task.error = error || '未知错误';
    aiSend(ok
      ? { type: 'done', ok: true, taskId: task.id, text: task.text, reply: out.reply, messages: out.messages }
      : { type: 'done', ok: false, taskId: task.id, text: task.text, error: task.error });
  };
  const hardStop = Date.now() + 10 * 60 * 1000;
  // 调一次模型：流被掐断/停滞/返回空时自动重来一次（先让渲染端丢掉半截气泡），
  // 避免「执行完工具后就没下文、一直仍在处理」
  const callModel = async () => {
    const opts = {
      cfg: { provider: cfg.provider, baseUrl, model },
      apiKey,
      messages: [{ role: 'system', content: AI_SYSTEM_PROMPT }, ...conv],
      tools: AI_TOOLS,
      onReasoning: (piece) => aiSend({ type: 'reasoning', text: piece }),
      onDelta: (piece) => aiSend({ type: 'delta', text: piece }),
    };
    task.phase = 'model';
    try {
      return await aiLib.chatCompletionStream(opts);
    } catch (err) {
      if (!err || !err.retryable) throw err;
      aiSend({ type: 'step-retry', reason: err.message || '' });
      task.phase = 'model';
      return await aiLib.chatCompletionStream({ ...opts, acceptPartial: true });
    }
  };

  try {
    for (let step = 0; step < maxSteps; step += 1) {
      if (Date.now() > hardStop) throw new Error('任务执行超过 10 分钟上限，已停止；命令可能仍在服务器终端里运行');
      task.step = step;
      aiSend({ type: 'step-start', step });
      const res = await callModel();
      aiSend({ type: 'step-done', text: res.content || '', reasoning: res.reasoning || '', hasTools: res.toolCalls.length > 0 });
      if (!res.toolCalls.length) {
        conv.push({ role: 'assistant', content: res.content });
        const out = { messages: conv, reply: res.content, usage: res.usage, taskId: task.id };
        finish(true, out);
        return out;
      }
      conv.push({
        role: 'assistant',
        content: res.content || '',
        tool_calls: res.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } })),
      });
      for (const call of res.toolCalls) {
        if (task.status !== 'running') return { messages: conv, reply: '', taskId: task.id };
        task.phase = 'tool';
        aiSend({ type: 'tool-start', name: call.name, args: call.args });
        let outcome;
        try {
          outcome = await aiRunTool(call, { cfg: { provider: cfg.provider, baseUrl, model }, apiKey });
        } catch (err) {
          outcome = { ok: false, error: err.message || '工具执行失败' };
        }
        aiSend({
          type: 'tool-done',
          name: call.name,
          ok: outcome.ok !== false,
          denied: Boolean(outcome.denied),
          command: call.args && (call.args.command || call.args.scope || ''),
        });
        conv.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(outcome).slice(0, 12000) });
      }
    }
    const fallback = '这一步用到的工具调用次数已达上限，请把需求拆小一点再问我（也可以让我分几次查）。';
    conv.push({ role: 'assistant', content: fallback });
    aiSend({ type: 'step-done', text: fallback, hasTools: false });
    const out = { messages: conv, reply: fallback, taskId: task.id };
    finish(true, out);
    return out;
  } catch (err) {
    finish(false, null, (err && err.message) || '未知错误');
    throw err;
  } finally {
    clearInterval(heartbeat);
    clearTimeout(watchdog);
    aiBusy = false;
  }
}

/** 面板连接记录归一化；apiKey 只在显式传入时覆盖（编辑时留空表示保持原密钥） */
function normalizePanelRecord(input, existing) {
  const p = input && typeof input === 'object' ? input : {};
  const type = p.type === 'onepanel' || p.type === 'baota' ? p.type : (existing && existing.type) || 'baota';
  const host = sanitizeText(p.host != null ? p.host : (existing && existing.host) || '', 255).trim();
  if (!host) throw new Error('请填写面板地址');
  const rec = {
    id: (existing && existing.id) || randomId('p_'),
    type,
    name: sanitizeText(p.name != null ? p.name : (existing && existing.name) || '', 60).trim(),
    host,
    port: clamp(Number(p.port != null ? p.port : (existing && existing.port)) || (type === 'baota' ? 8888 : 10889), 1, 65535),
    tls: p.tls === undefined ? Boolean(existing && existing.tls) : toBool(p.tls),
    basePath: sanitizeText(p.basePath != null ? p.basePath : (existing && existing.basePath) || '', 120).trim(),
    note: sanitizeText(p.note != null ? p.note : (existing && existing.note) || '', 200),
    createdAt: (existing && existing.createdAt) || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const apiKey = p.apiKey !== undefined && p.apiKey !== null ? String(p.apiKey).trim() : existing ? existing.apiKey || '' : '';
  if (!apiKey) throw new Error(rec.type === 'baota' ? '请填写宝塔接口密钥（面板设置 → API 接口）' : '请填写 1Panel API Key（用户菜单 → API 接口）');
  rec.apiKey = apiKey;
  if (!rec.name) rec.name = rec.host + ':' + rec.port;
  return rec;
}

/** FTP 服务器记录归一化；password 只在显式传入时覆盖（编辑时留空表示保持原密码） */
function normalizeFtpServer(input, existing) {
  const p = input && typeof input === 'object' ? input : {};
  const secure = ['none', 'explicit', 'implicit'].includes(p.secure) ? p.secure : (existing && existing.secure) || 'none';
  const host = sanitizeText(p.host != null ? p.host : (existing && existing.host) || '', 255).trim();
  if (!host) throw new Error('请填写 FTP 服务器地址');
  const rec = {
    id: (existing && existing.id) || randomId('ftp_'),
    name: sanitizeText(p.name != null ? p.name : (existing && existing.name) || '', 60).trim(),
    host,
    port: clamp(Number(p.port != null ? p.port : (existing && existing.port)) || (secure === 'implicit' ? 990 : 21), 1, 65535),
    user: sanitizeText(p.user != null ? p.user : (existing && existing.user) || '', 120).trim() || 'anonymous',
    secure,
    note: sanitizeText(p.note != null ? p.note : (existing && existing.note) || '', 200),
    createdAt: (existing && existing.createdAt) || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const password = p.password !== undefined && p.password !== null ? String(p.password) : existing ? existing.password || '' : '';
  rec.password = password;
  if (!rec.name) rec.name = rec.host + ':' + rec.port;
  return rec;
}

function findFtpServer(id) {
  if (!vault || vault.locked || !vault.getData()) return null;
  const list = vault.getData().ftpServers || [];
  return list.find((s) => s.id === id) || null;
}

/** FTP 服务器记录的脱敏输出（不返回密码） */
function publicFtpServer(rec) {
  const { password, ...rest } = rec;
  return { ...rest, hasPassword: Boolean(password) };
}

function findPanel(id) {
  if (!vault || vault.locked || !vault.getData()) return null;
  const list = vault.getData().panels || [];
  return list.find((p) => p.id === id) || null;
}

/** 面板记录的脱敏输出（不返回密钥） */
function publicPanel(rec) {
  const { apiKey, ...rest } = rec;
  return { ...rest, hasApiKey: Boolean(apiKey), typeLabel: PANEL_TYPES[rec.type] || rec.type };
}

/** 取得（并缓存）面板客户端；记录更新后自动重建 */
function panelClientFor(id) {
  const rec = findPanel(id);
  if (!rec) throw new Error('面板不存在或已被删除');
  const key = id + '@' + rec.updatedAt;
  const cached = panelSessions.get(id);
  if (cached && cached.key === key) return cached.client;
  const client = new PanelClient(rec);
  panelSessions.set(id, { key, client });
  return client;
}

/** 迷你窗口置顶开关，状态写回设置 */
function setMiniTop(pinned) {
  const on = Boolean(pinned);
  if (miniWindow && !miniWindow.isDestroyed()) {
    miniWindow.setAlwaysOnTop(on, on ? 'floating' : 'normal');
  }
  if (settingsStore) settingsStore.set({ ui: { miniPinned: on } }).catch(() => {});
  return on;
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function trayIcon() {
  const iconPath = path.join(rootDir, 'build', 'icon.ico');
  try {
    const img = nativeImage.createFromPath(iconPath);
    if (!img.isEmpty()) return img.resize({ width: 16, height: 16 });
  } catch {}
  try {
    return nativeImage.createFromPath(process.execPath).resize({ width: 16, height: 16 });
  } catch {
    return nativeImage.createEmpty();
  }
}

function createTray() {
  if (tray) return;
  tray = new Tray(trayIcon());
  tray.setToolTip(APP_NAME);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开主窗口', click: () => showMainWindow() },
      { label: '迷你窗口', click: () => openMiniWindow() },
      {
        label: 'AI 助手',
        click: () => {
          try {
            const res = openAiWindow();
            if (res.needConfig) openSettingsWindow('ai');
          } catch {}
        },
      },
      { type: 'separator' },
      { label: '设置', click: () => openSettingsWindow('appearance') },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ])
  );
  tray.on('click', () => {
    if (mainWindow && mainWindow.isVisible() && !mainWindow.isMinimized()) mainWindow.hide();
    else showMainWindow();
  });
  tray.on('double-click', () => showMainWindow());
}

/** 迷你窗口显示/隐藏（全局快捷键用） */
function toggleMiniWindow() {
  if (miniWindow && !miniWindow.isDestroyed()) {
    if (miniWindow.isVisible()) miniWindow.hide();
    else {
      miniWindow.show();
      miniWindow.focus();
    }
    return;
  }
  openMiniWindow();
}

/** 注册全局快捷键：被其它软件占用时提示，并在设置页允许重新录制 */
function registerGlobalShortcuts() {
  try {
    globalShortcut.unregisterAll();
  } catch {}
  if (!settingsStore) return { registered: 0, failed: [] };
  const cfg = settingsStore.get('shortcuts', {}) || {};
  const list = [
    { accel: String(cfg.toggleMini || 'Control+Alt+Space'), action: toggleMiniWindow, label: '显示/隐藏迷你窗口' },
    { accel: String(cfg.showMain || 'Control+Alt+M'), action: () => showMainWindow(), label: '唤起主窗口' },
  ];
  const failed = [];
  let registered = 0;
  for (const item of list) {
    let ok = false;
    try {
      ok = globalShortcut.register(item.accel, item.action);
    } catch {
      ok = false;
    }
    if (ok) registered += 1;
    else failed.push(item);
  }
  for (const item of failed) {
    toast('warn', '全局快捷键 ' + item.accel + '（' + item.label + '）注册失败，可能已被其它软件占用，可在 设置 → 快捷键 中修改');
  }
  return { registered, failed: failed.map((f) => f.accel) };
}

async function bootstrap() {
  userDataDir = app.getPath('userData');
  recordingsDir = path.join(userDataDir, 'recordings');
  logsDir = path.join(userDataDir, 'logs');
  auditFile = path.join(logsDir, 'audit.log');
  await fsp.mkdir(recordingsDir, { recursive: true });
  await fsp.mkdir(logsDir, { recursive: true });

  settingsStore = new SettingsStore(userDataDir);
  await settingsStore.load();

  vault = new Vault(userDataDir);
  try {
    await vault.init();
  } catch (err) {
    vaultInitError = err.message;
  }

  oauth = new WenchenOAuth(userDataDir);
  await oauth.load();

  xgorb = new XGorbOAuth(userDataDir);
  await xgorb.load();

  cloud = new CloudClient({
    dir: userDataDir,
    oauth,
    xgorb,
    settings: settingsStore,
    vault,
    onEvent: (evt) => send('cloud:event', evt),
  });
  await cloud.load();

  sshManager = new SshManager({ settings: settingsStore, audit, recordingDir: recordingsDir, vault });

  sshManager.on('data', bufferSshData);
  sshManager.on('status', (payload) => {
    send('ssh:status', payload);
    const hostId = payload && (payload.hostId || sessionHosts.get(payload.sessionId));
    if (hostId) {
      send('mini:status', {
        hostId,
        sessionId: payload.sessionId,
        status: payload.status,
        message: payload.message || '',
      });
    }
    if (payload && (payload.status === 'closed' || payload.status === 'error')) {
      if (activeSession && activeSession.sessionId === payload.sessionId) {
        activeSession = null;
        send('mini:active', null);
      }
      const hostId = sessionHosts.get(payload.sessionId) || payload.hostId;
      clearSshBuffer(payload.sessionId);
      sessionTails.delete(payload.sessionId);
      sessionHosts.delete(payload.sessionId);
      clearAlertsForHost(hostId);
    }
  });
  sshManager.on('monitor', (payload) => {
    send('ssh:monitor', payload);
    evaluateMonitorAlerts(payload);
  });
  sshManager.on('transfer', (payload) => send('ssh:transfer', payload));
  sshManager.on('bulk-progress', (payload) => send('ssh:bulk-progress', payload));

  registerIpc();
  createMainWindow();
  createTray();
  registerGlobalShortcuts();

  // 补丁应用结果检测：辅助进程在启动新实例前写入标记。
  // 成功还要核对版本真的变了（历史上出现过"标记成功但 app.asar 没替换、版本没变"），
  // 失败把原因发给渲染端——提示改用完整安装包。
  setTimeout(() => {
    try {
      const flags = patchFlagPaths();
      const readPending = () => {
        try {
          return JSON.parse(String(fs.readFileSync(flags.pending, 'utf8') || '{}').replace(/^\uFEFF/, '')) || {};
        } catch {
          return {};
        }
      };
      if (fs.existsSync(flags.ok)) {
        const pending = readPending();
        fs.rmSync(flags.ok, { force: true });
        fs.rmSync(flags.pending, { force: true });
        const expected = String(pending.version || '').trim();
        const actual = String(app.getVersion() || '').trim();
        if (expected && actual && expected !== actual) {
          send('update:patchFailed', {
            reason: '补丁已解压但版本仍为 v' + actual + '（期望 v' + expected + '），请改用完整安装包更新',
            permission: false,
            stale: true,
          });
        } else {
          send('update:patched', { version: actual, at: new Date().toISOString() });
        }
        return;
      }
      if (fs.existsSync(flags.fail)) {
        // 标记由 PowerShell 写入（含 BOM），先剥离 BOM 再判断
        const raw = String(fs.readFileSync(flags.fail, 'utf8') || '')
          .replace(/^\uFEFF/, '')
          .trim() || '未知错误';
        fs.rmSync(flags.fail, { force: true });
        fs.rmSync(flags.pending, { force: true });
        // PERM: 前缀表示安装目录不可写，去掉标记给出可执行建议
        const permission = /^PERM:/.test(raw);
        const reason = raw.replace(/^PERM:/, '').trim();
        send('update:patchFailed', { reason, permission });
      }
    } catch {}
  }, 5000);

  if (settingsStore.get('update.autoCheck', true)) {
    updateTimer = setTimeout(() => {
      checkForUpdate(settingsStore.get('update.repo'))
        .then((result) => {
          settingsStore.set({ update: { lastCheckedAt: new Date().toISOString() } }).catch(() => {});
          send('update:result', result);
        })
        .catch(() => {});
    }, 6000);
  }
}

// ---------------------------------------------------------------- IPC

function registerIpc() {
  // -------- 应用与窗口
  /** 本机已安装字体族（Windows 用 .NET InstalledFontCollection 取准确族名，结果缓存） */
  let cachedFonts = null;
  handle('fonts:list', async () => {
    if (cachedFonts && cachedFonts.length) return cachedFonts;
    const fonts = [];
    if (process.platform === 'win32') {
      try {
        const { exec } = require('child_process');
        // 输出强制 UTF-8；用 [char]10 拼换行，避免引号在 cmd/PowerShell 间转义出错
        const ps =
          '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Drawing; ' +
          '([System.Drawing.Text.InstalledFontCollection]::new().Families | ForEach-Object { $_.Name }) -join [char]10';
        const out = await new Promise((resolve) => {
          exec(
            'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' + ps + '"',
            { windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024 },
            (err, stdout) => resolve(err ? '' : String(stdout))
          );
        });
        for (const line of out.split(/\r?\n/)) {
          const name = line.trim();
          if (name) fonts.push(name);
        }
      } catch {
        // PowerShell 不可用时回退扫描字体目录（取文件名近似族名）
        try {
          const { readdirSync } = require('fs');
          for (const dir of ['C:\\Windows\\Fonts', path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\Windows\\Fonts')]) {
            if (!dir || !fs.existsSync(dir)) continue;
            for (const file of readdirSync(dir)) {
              const m = /^(.+)\.(ttf|otf|ttc|woff2?)$/i.exec(file);
              if (m) fonts.push(m[1]);
            }
          }
        } catch {}
      }
    } else {
      try {
        const { readdirSync, statSync } = require('fs');
        const os = require('os');
        const dirs =
          process.platform === 'darwin'
            ? ['/System/Library/Fonts', '/Library/Fonts', path.join(os.homedir(), 'Library', 'Fonts')]
            : ['/usr/share/fonts', '/usr/local/share/fonts', path.join(os.homedir(), '.fonts')];
        const walk = (dir, depth) => {
          if (depth > 4) return;
          for (const entry of readdirSync(dir)) {
            const full = path.join(dir, entry);
            try {
              if (statSync(full).isDirectory()) walk(full, depth + 1);
              else if (/\.(ttf|otf|ttc|woff2?)$/i.test(entry)) fonts.push(entry.replace(/\.[^.]+$/, ''));
            } catch {}
          }
        };
        for (const dir of dirs) {
          try {
            walk(dir, 0);
          } catch {}
        }
      } catch {}
    }
    cachedFonts = Array.from(new Set(fonts.map((f) => String(f).trim()).filter(Boolean))).sort((a, b) =>
      a.localeCompare(b, 'zh-Hans-CN')
    );
    return cachedFonts;
  });

  handle('app:info', async () => ({
    name: APP_NAME,
    appId: APP_ID,
    version: currentVersion(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    userData: userDataDir,
    isDev,
    vaultError: vaultInitError,
    safeStorage: require('electron').safeStorage.isEncryptionAvailable(),
  }));

  handle('app:openExternal', async (event, url) => {
    const target = String(url || '');
    if (!/^https?:\/\//i.test(target)) throw new Error('仅允许打开 http/https 链接');
    await shell.openExternal(target);
    return true;
  });

  handle('app:showItemInFolder', async (event, filePath) => {
    shell.showItemInFolder(String(filePath || ''));
    return true;
  });

  ipcMain.on('window:minimize', () => {
    if (childCloseGuard()) return;
    mainWindow?.minimize();
  });
  ipcMain.on('window:close', () => {
    if (childCloseGuard()) return;
    mainWindow?.close();
  });
  ipcMain.on('window:toggleMaximize', () => {
    if (childCloseGuard()) return;
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('window:minimizeSelf', (event) => BrowserWindow.fromWebContents(event.sender)?.minimize());
  ipcMain.on('window:closeSelf', (event) => BrowserWindow.fromWebContents(event.sender)?.close());

  handle('app:openSettings', async (event, section) => openSettingsWindow(section || 'appearance'));

  handle('app:openLogin', async (event, provider) => openLoginWindow(typeof provider === 'string' ? provider : ''));

  handle('app:openMini', async () => {
    const result = openMiniWindow();
    // 在主窗口点击打开小窗时，主窗口跟随最小化，避免遮挡
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized() && mainWindow.isVisible()) {
      mainWindow.minimize();
    }
    return result;
  });

  handle('app:showMain', async () => {
    showMainWindow();
    return true;
  });

  handle('mini:connect', async (event, hostId) => {
    if (typeof hostId !== 'string' || !hostId) throw new Error('主机不存在');
    if (!vault || vault.locked || !vault.getData()) throw new Error('本地保险库已锁定，请先在主窗口解锁');
    const host = findHost(hostId);
    if (!host) throw new Error('主机不存在或已被删除');
    // 由主窗口的渲染进程建立会话（窗口保持隐藏），迷你窗口不被打断
    send('host:connect', { hostId, fromMini: true });
    return { hostId, name: host.name };
  });

  handle('mini:getTop', async () => Boolean(miniWindow && !miniWindow.isDestroyed() && miniWindow.isAlwaysOnTop()));

  handle('mini:setTop', async (event, pinned) => setMiniTop(pinned));

  // -------- AI 助手（迷你窗口，固定尺寸 + 置顶）
  handle('app:openAi', async () => {
    const res = openAiWindow();
    if (res.needConfig) throw new Error('请先在「设置 → AI」中配置 AI 提供商与模型');
    return res;
  });

  /** 从主窗口带一段内容打开 AI（终端选中内容解释、故障诊断等） */
  handle('ai:openWithPrompt', async (event, prompt) => {
    aiPendingPrompt = String(prompt || '').slice(0, 12000);
    const res = openAiWindow();
    if (res.needConfig) {
      aiPendingPrompt = '';
      throw new Error('请先在「设置 → AI」中配置 AI 提供商与模型');
    }
    return true;
  });

  /** 会话持久化到磁盘（强杀进程也不丢） */
  handle('ai:loadChat', async () => {
    try {
      const raw = await fsp.readFile(path.join(userDataDir, 'ai-chat.json'), 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  });

  handle('ai:saveChat', async (event, payload) => {
    const data = payload && typeof payload === 'object' ? payload : {};
    const trimmed = {
      view: Array.isArray(data.view) ? data.view.slice(-120) : [],
      wire: Array.isArray(data.wire) ? data.wire.slice(-40) : [],
      model: String(data.model || ''),
      at: new Date().toISOString(),
    };
    try {
      await fsp.writeFile(path.join(userDataDir, 'ai-chat.json'), JSON.stringify(trimmed), 'utf8');
    } catch {}
    return true;
  });

  /** 多模型并行对比：同一问题发给两个模型，返回两份非流式回答 */
  handle('ai:compare', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const text = String(p.text || '').trim();
    const models = Array.isArray(p.models) ? p.models.filter(Boolean).slice(0, 3) : [];
    if (!text) throw new Error('问题不能为空');
    if (!models.length) throw new Error('请至少选择一个模型');
    const cfg = (settingsStore && settingsStore.get('ai', {})) || {};
    const apiKey = readAiKey();
    if (!apiKey) throw new Error('尚未配置 API Key（设置 → AI）');
    const preset = aiLib.presetOf(cfg.provider);
    const baseUrl = String(cfg.baseUrl || (preset && preset.baseUrl) || '').trim();
    if (!baseUrl) throw new Error('尚未配置 AI 服务地址（设置 → AI）');
    const results = await Promise.all(
      models.map(async (model) => {
        const started = Date.now();
        try {
          const res = await aiLib.chatCompletion({
            cfg: { provider: cfg.provider, baseUrl, model },
            apiKey,
            messages: [
              { role: 'system', content: '用简体中文简洁回答，先给结论。' },
              { role: 'user', content: text },
            ],
            temperature: 0.3,
            timeoutMs: 120000,
          });
          return { model, text: res.content || '(空回复)', ms: Date.now() - started };
        } catch (err) {
          return { model, error: err.message || '请求失败', ms: Date.now() - started };
        }
      })
    );
    return { results };
  });

  /** 保存文本文件（AI 周报导出） */
  handle('fs:saveText', async (event, defaultName, content) => {
    const result = await dialog.showSaveDialog(mainWindow || undefined, {
      title: '保存文件',
      defaultPath: String(defaultName || 'wenchen-report.html'),
      filters: [
        { name: 'HTML', extensions: ['html'] },
        { name: 'Markdown', extensions: ['md'] },
      ],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    await fsp.writeFile(result.filePath, String(content || ''), 'utf8');
    return { canceled: false, path: result.filePath };
  });

  handle('ai:pendingPrompt', async () => {
    const text = aiPendingPrompt;
    aiPendingPrompt = '';
    return text;
  });

  /** 审计补记（渲染端的危险命令确认等） */
  handle('audit:add', async (event, action, detail) => {
    audit({ action: String(action || 'ui_action'), detail: String(detail || '').slice(0, 300) });
    return true;
  });

  handle('ai:config', async () => aiConfigPublic());

  handle('ai:saveConfig', async (event, patch) => {
    const p = patch && typeof patch === 'object' ? patch : {};
    const next = {};
    if (p.provider !== undefined) {
      if (p.provider && !aiLib.presetOf(p.provider)) throw new Error('未知的 AI 提供商');
      next.provider = p.provider || '';
    }
    if (p.baseUrl !== undefined) next.baseUrl = String(p.baseUrl || '').trim().slice(0, 300);
    if (p.model !== undefined) next.model = String(p.model || '').trim().slice(0, 120);
    if (p.approval !== undefined) {
      next.approval = ['manual', 'assistant', 'none'].includes(p.approval) ? p.approval : 'manual';
    }
    if (p.clearKey) writeAiKey('');
    else if (typeof p.apiKey === 'string' && p.apiKey.trim()) writeAiKey(p.apiKey.trim());
    if (Object.keys(next).length) await settingsStore.set({ ai: next });
    // 即使只改了密钥也要广播，AI 窗口据此刷新「是否可用」状态
    send('settings:changed', settingsStore.all());
    return aiConfigPublic();
  });

  handle('ai:test', async () => {
    const cfg = settingsStore.get('ai', {}) || {};
    const key = readAiKey();
    if (!key) throw new Error('请先填写并保存 API Key');
    return aiLib.testConfig({ cfg, apiKey: key });
  });

  /** 从服务商 /models 端点拉取可用模型（AI 窗口点模型名切换用） */
  handle('ai:models', async () => {
    const cfg = settingsStore.get('ai', {}) || {};
    const key = readAiKey();
    if (!key) throw new Error('请先在设置 → AI 中填写 API Key');
    return aiLib.listModels({ cfg, apiKey: key });
  });

  handle('ai:chat', async (event, payload) => {
    // 上一条任务其实已经收尾/失联时不要把用户永久卡在「正在处理上一条消息」
    if (aiBusy) {
      const stale = !aiTask || aiTask.status !== 'running' || Date.now() - aiTask.startedAt > 13 * 60 * 1000;
      if (stale) {
        if (aiTask && aiTask.status === 'running') {
          aiTask.status = 'error';
          aiTask.error = '上一条任务已失联，已停止';
        }
        aiBusy = false;
      }
    }
    return aiChat(payload || {});
  });

  /** 后台任务状态：AI 窗口重载后可据此恢复/补发结果，不丢回复 */
  handle('ai:taskState', async () => {
    if (!aiTask) return { status: 'idle' };
    return {
      status: aiTask.status,
      taskId: aiTask.id,
      text: aiTask.text,
      step: aiTask.step || 0,
      elapsed: Math.round((Date.now() - aiTask.startedAt) / 1000),
      reply: aiTask.status === 'done' && aiTask.result ? String(aiTask.result.reply || '') : '',
      messages: aiTask.status === 'done' && aiTask.result ? aiTask.result.messages || [] : [],
      error: aiTask.error || '',
    };
  });

  handle('ai:approve', async (event, id, allow) => {
    const entry = aiApprovals.get(String(id));
    try {
      if (aiWindow && !aiWindow.isDestroyed()) aiWindow.flashFrame(false);
    } catch {}
    if (!entry) return { ok: false };
    entry.resolve(allow);
    return { ok: true };
  });

  /** 渲染端回答 ask_user 的选择 */
  handle('ai:choose', async (event, id, value) => {
    const entry = aiChoices.get(String(id));
    try {
      if (aiWindow && !aiWindow.isDestroyed()) aiWindow.flashFrame(false);
    } catch {}
    if (!entry) return { ok: false };
    entry.resolve(value);
    return { ok: true };
  });

  /** 主窗口连接完成（或失败）后回报会话 id，供 connect_host 续跑 */
  handle('ai:session', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const entry = aiPendingConnects.get(String(p.requestId || ''));
    if (!entry) return { ok: false };
    entry.resolve({ sessionId: p.sessionId || '', hostName: p.hostName || '', error: p.error || '' });
    return { ok: true };
  });

  handle('ai:top', async () => Boolean(aiWindow && !aiWindow.isDestroyed() && aiWindow.isAlwaysOnTop()));

  handle('ai:setTop', async (event, pinned) => {
    const value = setAiTop(pinned);
    await settingsStore.set({ ai: { pinned: value } });
    return value;
  });

  // -------- 面板连接子窗口（宝塔 / 1Panel）
  handle('app:openPanel', async () => openPanelWindow());

  /**
   * 重置客户端：仅清理运行态（面板连接缓存、子窗口）并重新加载界面以修复显示异常。
   * 不修改任何本地保存的设置与数据——外观、字体、主机、凭据、片段、隧道、面板等全部保留。
   */
  handle('app:resetClient', async () => {
    panelSessions.clear();
    for (const win of [miniWindow, panelWindow, loginWindow]) {
      if (win && !win.isDestroyed()) {
        try {
          win.destroy();
        } catch {}
      }
    }
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try {
          mainWindow.webContents.reload();
        } catch {}
      }
    }, 250);
    return { reset: true };
  });

  handle('panel:list', async () => {
    if (!vault || vault.locked || !vault.getData()) throw new Error('本地保险库已锁定，请先在主窗口解锁');
    return (vault.getData().panels || []).map(publicPanel);
  });

  handle('panel:save', async (event, payload) => {
    if (!vault || vault.locked || !vault.getData()) throw new Error('本地保险库已锁定，请先在主窗口解锁');
    const p = payload && typeof payload === 'object' ? payload : {};
    const list = vault.getData().panels || [];
    const existing = p.id ? list.find((x) => x.id === p.id) : null;
    const rec = normalizePanelRecord(p, existing);
    await vault.mutate((data) => {
      const arr = data.panels || (data.panels = []);
      const idx = arr.findIndex((x) => x.id === rec.id);
      if (idx >= 0) arr[idx] = rec;
      else arr.push(rec);
    });
    panelSessions.delete(rec.id);
    return publicPanel(rec);
  });

  handle('panel:remove', async (event, id) => {
    if (!vault || vault.locked || !vault.getData()) throw new Error('本地保险库已锁定，请先在主窗口解锁');
    const target = String(id || '');
    await vault.mutate((data) => {
      data.panels = (data.panels || []).filter((x) => x.id !== target);
    });
    panelSessions.delete(target);
    return true;
  });

  /** 未保存的连接测试：直接用表单参数建临时客户端 */
  handle('panel:test', async (event, payload) => {
    const rec = normalizePanelRecord({ ...payload, id: undefined, name: payload && payload.name }, null);
    const client = new PanelClient(rec);
    return client.test();
  });

  handle('panel:connect', async (event, id) => {
    const client = panelClientFor(id);
    const info = await client.test();
    const overview = await client.overview();
    return { info, overview };
  });

  handle('panel:call', async (event, payload) => {
    const p = payload || {};
    const client = panelClientFor(p.id);
    return client.call(String(p.action || ''), p.params);
  });

  handle('panel:disconnect', async (event, id) => {
    if (id) panelSessions.delete(String(id));
    else panelSessions.clear();
    return true;
  });

  // -------- 主窗口当前会话：迷你窗口据此内嵌终端
  handle('session:set', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
    if (!sessionId) return null;
    activeSession = {
      sessionId,
      hostId: p.hostId || null,
      name: sanitizeText(p.name || '', 80),
    };
    send('mini:active', activeSession);
    return activeSession;
  });

  handle('session:clear', async (event, sessionId) => {
    if (!activeSession) return null;
    if (sessionId && activeSession.sessionId !== String(sessionId)) return activeSession;
    activeSession = null;
    send('mini:active', null);
    return null;
  });

  handle('session:active', async () => activeSession);

  // 迷你窗口返回列表后再次点击主机时，按主机找回仍在线的会话
  handle('session:byHost', async (event, hostId) => {
    const id = String(hostId || '');
    if (!id) return null;
    for (const [sessionId, hostKey] of sessionHosts) {
      if (hostKey !== id) continue;
      return { sessionId, hostId: id, name: (activeSession && activeSession.name) || '' };
    }
    return null;
  });

  handle('session:tail', async (event, sessionId) => {
    const id = String(sessionId || '');
    const entry = id ? sessionTails.get(id) : null;
    return {
      data: entry ? entry.chunks.map((c) => c.text).join('') : '',
      seq: entry ? entry.seq : 0,
    };
  });

  handle('app:refitMain', async () => {
    send('terminal:refit');
    return true;
  });

  ipcMain.on('mini:hide', (event) => BrowserWindow.fromWebContents(event.sender)?.hide());

  ipcMain.on('app:quit', () => {
    isQuitting = true;
    app.quit();
  });

  handle('app:pickFile', async (event, options) => {
    const opts = options && typeof options === 'object' ? options : {};
    const result = await dialog.showOpenDialog(mainWindow, {
      title: sanitizeText(opts.title || '选择文件', 80),
      properties: ['openFile'],
      defaultPath: opts.defaultPath ? String(opts.defaultPath) : undefined,
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  // -------- 本地保险库
  handle('vault:status', async () => ({
    ...vault.status(),
    hasOAuth: oauth.loggedIn() || xgorb.loggedIn(),
    error: vaultInitError,
  }));

  handle('vault:unlock', async (event, password) => {
    await vault.unlock(String(password || ''));
    send('vault:changed', vault.status());
    return vault.status();
  });

  handle('vault:setMasterPassword', async (event, password) => {
    await vault.setMasterPassword(String(password || ''));
    send('vault:changed', vault.status());
    return vault.status();
  });

  handle('vault:removeMasterPassword', async () => {
    await vault.removeMasterPassword();
    send('vault:changed', vault.status());
    return vault.status();
  });

  handle('vault:lock', async () => {
    vault.lock();
    cloud.lock();
    send('vault:changed', vault.status());
    return vault.status();
  });

  // -------- 主机与分组
  handle('hosts:list', async () => {
    const data = requireVault().getData();
    return {
      hosts: data.hosts.map(sanitizeHost),
      groups: data.groups.map(sanitizeGroup),
      meta: data.meta,
    };
  });

  handle('hosts:save', async (event, payload) => {
    if (!payload || typeof payload !== 'object') throw new Error('参数不合法');
    const data = requireVault().getData();
    const existing = payload.id ? data.hosts.find((h) => h.id === payload.id) : null;
    const host = normalizeHostPayload(payload, existing || null);
    await vault.mutate((d) => {
      const idx = d.hosts.findIndex((h) => h.id === host.id);
      if (idx >= 0) d.hosts[idx] = host;
      else d.hosts.push(host);
    });
    cloud.scheduleAutoPush();
    const saved = sanitizeHost(host);
    send('hosts:changed', { reason: 'save', host: saved });
    return saved;
  });

  handle('hosts:remove', async (event, id) => {
    const data = requireVault().getData();
    const host = data.hosts.find((h) => h.id === id);
    if (!host) return false;
    await vault.mutate((d) => {
      d.hosts = d.hosts.filter((h) => h.id !== id);
      for (const h of d.hosts) {
        h.jumpHostIds = (h.jumpHostIds || []).filter((x) => x !== id);
        if (h.jumpHostId === id) h.jumpHostId = null;
      }
    });
    cloud.scheduleAutoPush();
    send('hosts:changed', { reason: 'remove', id });
    return true;
  });

  handle('hosts:duplicate', async (event, id) => {
    const data = requireVault().getData();
    const source = data.hosts.find((h) => h.id === id);
    if (!source) throw new Error('主机不存在');
    const copy = {
      ...JSON.parse(JSON.stringify(source)),
      id: randomId('h_'),
      name: `${source.name} 副本`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await vault.mutate((d) => d.hosts.push(copy));
    cloud.scheduleAutoPush();
    return sanitizeHost(copy);
  });

  handle('groups:save', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const data = requireVault().getData();
    const existing = p.id ? data.groups.find((g) => g.id === p.id) : null;
    const group = {
      id: existing?.id || randomId('g_'),
      name: sanitizeText(p.name || existing?.name || '新分组', 60),
      parentId: p.parentId ?? existing?.parentId ?? null,
      collapsed: Boolean(p.collapsed ?? existing?.collapsed ?? false),
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await vault.mutate((d) => {
      const idx = d.groups.findIndex((g) => g.id === group.id);
      if (idx >= 0) d.groups[idx] = group;
      else d.groups.push(group);
    });
    cloud.scheduleAutoPush();
    send('hosts:changed', { reason: 'group' });
    return group;
  });

  handle('groups:remove', async (event, id) => {
    await vault.mutate((d) => {
      d.groups = d.groups.filter((g) => g.id !== id);
      for (const h of d.hosts) if (h.groupId === id) h.groupId = null;
    });
    cloud.scheduleAutoPush();
    send('hosts:changed', { reason: 'group-remove', id });
    return true;
  });

  // -------- 设置
  handle('settings:get', async () => ({
    ...settingsStore.all(),
    meta: { version: currentVersion(), userData: userDataDir },
  }));

  handle('settings:set', async (event, patch) => {
    const next = await settingsStore.set(patch || {});
    send('settings:changed', next);
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'shortcuts')) registerGlobalShortcuts();
    return next;
  });

  // -------- 文谶 OAuth
  handle('oauth:login', async () => {
    const state = await oauth.login({ openExternal: (url) => shell.openExternal(url) });
    // 文谶账号与 X-GORB Account 互斥：登录成功后退出另一方
    await cloud.signOut();
    if (xgorb.loggedIn()) {
      const other = await xgorb.logout();
      send('xgorb:changed', other);
    }
    send('oauth:changed', state);
    send('cloud:event', { type: 'cloud', status: 'signed-in', provider: 'wenchen' });
    return state;
  });

  handle('oauth:logout', async () => {
    await cloud.signOut();
    const state = await oauth.logout();
    send('oauth:changed', state);
    send('cloud:event', { type: 'cloud', status: 'signed-out' });
    return state;
  });

  handle('oauth:me', async () => {
    const state = await oauth.me();
    return state;
  });

  handle('oauth:refresh', async () => oauth.refresh());

  // -------- X-GORB Account OAuth（PKCE）
  handle('xgorb:login', async () => {
    const state = await xgorb.login({ openExternal: (url) => shell.openExternal(url) });
    // 与文谶账号互斥：登录成功后退出另一方
    await cloud.signOut();
    if (oauth.loggedIn()) {
      const other = await oauth.logout();
      send('oauth:changed', other);
    }
    send('xgorb:changed', state);
    send('cloud:event', { type: 'cloud', status: 'signed-in', provider: 'xgorb' });
    return state;
  });

  handle('xgorb:logout', async () => {
    await cloud.signOut();
    const state = await xgorb.logout();
    send('xgorb:changed', state);
    send('cloud:event', { type: 'cloud', status: 'signed-out' });
    return state;
  });

  handle('xgorb:me', async () => xgorb.me());

  // -------- 在线更新
  // 安装包按发行版文件名缓存，重复检查/下载时可复用已下载好的最新版本
  const updateInstallerPath = (asset) => {
    const fileName = String((asset && asset.name) || 'wenchen-ssh-setup.exe').replace(/[^\w.\-]/g, '_');
    return path.join(app.getPath('temp'), 'wenchen-ssh-updates', fileName);
  };
  const hasDownloadedInstaller = (filePath) => {
    try {
      return Boolean(filePath) && fs.existsSync(filePath) && fs.statSync(filePath).size > 1024 * 1024;
    } catch {
      return false;
    }
  };

  handle('update:check', async () => {
    const result = await checkForUpdate(settingsStore.get('update.repo'));
    if (result && result.status === 'available' && result.asset) {
      const dest = updateInstallerPath(result.asset);
      if (hasDownloadedInstaller(dest)) result.localPath = dest;
    }
    await settingsStore.set({ update: { lastCheckedAt: new Date().toISOString() } });
    send('update:result', result);
    return result;
  });

  handle('update:dismiss', async (event, version) => {
    await settingsStore.set({ update: { dismissedVersion: String(version || '') } });
    return true;
  });

  handle('update:download', async (event, payload) => {
    const asset = payload && payload.asset;
    if (!asset || !asset.url) throw new Error('未找到可下载的安装包');
    const dest = updateInstallerPath(asset);
    if (hasDownloadedInstaller(dest)) {
      send('update:progress', { received: 1, total: 1, done: true, cached: true });
      return { path: dest, name: path.basename(dest), cached: true };
    }
    let lastSent = 0;
    await downloadInstaller(asset.url, dest, ({ received, total }) => {
      const now = Date.now();
      if (now - lastSent < 200) return;
      lastSent = now;
      send('update:progress', { received, total });
    });
    send('update:progress', { received: asset.size || 0, total: asset.size || 0, done: true });
    return { path: dest, name: path.basename(dest) };
  });

  handle('update:install', async (event, payload) => {
    const target = payload && payload.path;
    if (!target || !fs.existsSync(target)) throw new Error('安装包不存在，请重新下载');
    return installUpdate(target);
  });

  /**
   * 增量更新：下载 zip 补丁 → 注册"退出后覆盖应用文件 + 重启" → 自动退出。
   * 下载完成即自动重启应用完成更新，不再要求用户手动点重启。
   */
  handle('update:downloadPatch', async (event, payload) => {
    const asset = payload && payload.asset;
    const version = String((payload && payload.version) || (asset && asset.version) || '').trim();
    if (!asset || !asset.url) throw new Error('未找到补丁包');
    if (patchApplying) throw new Error('补丁正在应用中，请稍候');
    let lastSent = 0;
    const downloaded = await downloadPatch(asset, ({ received, total }) => {
      const now = Date.now();
      if (now - lastSent < 200) return;
      lastSent = now;
      send('update:progress', { received, total });
    });
    const applied = schedulePatchApply(downloaded.path, version);
    if (!applied.scheduled) {
      const reason = applied.reason || '未知原因';
      if (reason === 'dev') {
        // 开发模式不覆盖运行时依赖，交给渲染端提示改用完整安装包/手动验证
        return { path: downloaded.path, scheduled: false, reason, dev: true };
      }
      throw new Error('无法准备补丁更新（' + reason + '），请改用完整安装包');
    }
    send('update:progress', { received: asset.size || 0, total: asset.size || 0, done: true });
    send('update:applying', { version, at: new Date().toISOString() });
    // 留出一点时间让界面把"正在重启完成更新"渲染出来，然后自动退出
    patchApplying = true;
    setTimeout(() => app.quit(), 1500);
    return { path: downloaded.path, scheduled: true, version, autoRestart: true };
  });

  // -------- 云端同步
  handle('cloud:status', async () => {
    if (!oauth.loggedIn() && !xgorb.loggedIn()) {
      return {
        baseUrl: settingsStore.get('cloud.baseUrl', ''),
        provider: null,
        providerLabel: '',
        loggedIn: false,
        unlocked: false,
        hasVault: false,
        autoSync: settingsStore.get('cloud.autoSync', false),
        autoSyncScope: settingsStore.get('cloud.autoSyncScope', []),
        lastSyncAt: settingsStore.get('cloud.lastSyncAt', ''),
      };
    }
    try {
      return await cloud.status();
    } catch (err) {
      return {
        baseUrl: settingsStore.get('cloud.baseUrl', ''),
        provider: oauth.loggedIn() ? 'wenchen' : 'xgorb',
        providerLabel: oauth.loggedIn() ? '文谶账号' : 'X-GORB Account',
        loggedIn: true,
        unlocked: cloud.isUnlocked(),
        hasVault: false,
        autoSync: settingsStore.get('cloud.autoSync', false),
        autoSyncScope: settingsStore.get('cloud.autoSyncScope', []),
        lastSyncAt: settingsStore.get('cloud.lastSyncAt', ''),
        error: err.message,
      };
    }
  });

  handle('cloud:unlock', async () => {
    await cloud.ensureKey();
    return { unlocked: true };
  });

  handle('cloud:lock', async () => {
    cloud.lock();
    return { unlocked: false };
  });

  handle('cloud:push', async (event, scope) => {
    const result = await cloud.push(scope);
    send('cloud:event', { type: 'cloud', status: 'pushed', at: new Date().toISOString() });
    return result;
  });

  handle('cloud:pull', async (event, mode, scope) => {
    const result = await cloud.pull(mode === 'replace' ? 'replace' : 'merge', scope);
    send('hosts:changed', { reason: 'cloud-pull' });
    send('vault:changed', vault.status());
    return result;
  });

  handle('cloud:health', async () => cloud.health());

  /** 查看云端备份保存的数据（脱敏摘要） */
  handle('cloud:inspect', async () => cloud.inspectRemote());

  /** 删除云端备份中的所选类别数据 */
  handle('cloud:remove', async (event, scope) => {
    const result = await cloud.removeCategories(scope);
    send('vault:changed', vault.status());
    return result;
  });

  /** 按条目 id 删除云端备份中的勾选数据：{ hosts:[id], panels:[id], ... } */
  handle('cloud:removeItems', async (event, itemMap) => {
    const result = await cloud.removeItems(itemMap || {});
    send('vault:changed', vault.status());
    return result;
  });

  /** 云端空间配额占用（配额 1 MB） */
  handle('cloud:quota', async () => cloud.quota());

  handle('cloud:signOut', async () => {
    await cloud.signOut();
    return { unlocked: false };
  });

  // -------- SSH 会话
  handle('ssh:connect', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const host = resolveHostForConnect(p);
    const result = await sshManager.connect(host, {
      cols: clamp(p.cols || 120, 20, 500),
      rows: clamp(p.rows || 32, 5, 200),
    });
    if (result && result.sessionId) {
      sessionHosts.set(result.sessionId, host.id);
      autoStartTunnels(result.sessionId, host.id).catch(() => {});
    }
    return result;
  });

  handle('ssh:attach', async (event, sessionId) => {
    const id = String(sessionId);
    attachedSessions.add(id);
    const entry = pendingOutput.get(id);
    pendingOutput.delete(id);
    return { data: entry ? entry.chunks.join('') : '' };
  });

  handle('ssh:test', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const data = requireVault().getData();
    const existing = p.id ? data.hosts.find((h) => h.id === p.id) : null;
    const host = normalizeHostPayload(p, existing || null);
    host.jumpHosts = (host.jumpHostIds || [])
      .filter((id) => id !== host.id)
      .map((id) => data.hosts.find((h) => h.id === id))
      .filter(Boolean)
      .map((h) => ({ ...h }));
    return sshManager.test(host);
  });

  handle('ssh:write', async (event, sessionId, data) => {
    sshManager.write(String(sessionId), String(data ?? ''));
    return true;
  });

  handle('ssh:resize', async (event, sessionId, cols, rows) => {
    sshManager.resize(String(sessionId), Number(cols), Number(rows));
    return true;
  });

  handle('ssh:disconnect', async (event, sessionId) => {
    await sshManager.disconnect(String(sessionId));
    return true;
  });

  handle('ssh:record', async (event, sessionId, enabled) => sshManager.toggleRecording(String(sessionId), Boolean(enabled)));

  /** 移除某台主机的指纹记录（确认密钥变更后信任新指纹） */
  handle('ssh:forgetHostKey', async (event, key) => {
    const target = String(key || '');
    if (!target) throw new Error('指纹标识为空');
    if (!vault || vault.locked || !vault.getData()) throw new Error('本地保险库已锁定，请先在主窗口解锁');
    await vault.mutate((data) => {
      if (data.knownHosts) delete data.knownHosts[target];
    });
    audit({ action: 'hostkey_forget', detail: target });
    return true;
  });

  // -------- 本地 Shell 会话（PowerShell / CMD）
  const localSessions = new Map();

  handle('local:spawn', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const kind = p.shell === 'cmd' ? 'cmd' : 'powershell';
    const id = randomId('local_');
    const { spawn } = require('node:child_process');
    const child =
      kind === 'cmd'
        ? spawn(process.env.COMSPEC || 'cmd.exe', ['/Q', '/K', 'chcp 65001 >nul'], { windowsHide: true })
        : spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', '-'], { windowsHide: true });
    const session = { id, child, kind, closed: false };
    localSessions.set(id, session);
    const push = (text) => {
      if (session.closed) return;
      send('ssh:data', { sessionId: id, data: text });
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => push(d));
    child.stderr.on('data', (d) => push(d));
    child.on('error', (err) => {
      push(`\r\n\u001b[31m[本地终端错误] ${err.message}\u001b[0m\r\n`);
      session.closed = true;
      localSessions.delete(id);
      send('ssh:status', { sessionId: id, status: 'closed', message: err.message });
    });
    child.on('exit', (code) => {
      session.closed = true;
      localSessions.delete(id);
      push(`\r\n\u001b[90m[本地终端已退出，代码 ${code}]\u001b[0m\r\n`);
      send('ssh:status', { sessionId: id, status: 'closed', message: '本地终端已退出' });
    });
    // PowerShell 从管道读命令时需要显式 UTF-8 输出，避免中文乱码
    if (kind === 'powershell') {
      setTimeout(() => {
        try {
          child.stdin.write('[Console]::OutputEncoding=[System.Text.Encoding]::UTF8\r\n');
        } catch {}
      }, 120);
    }
    audit({ action: 'local_shell', detail: kind });
    send('ssh:status', { sessionId: id, status: 'connected', hostName: kind === 'cmd' ? '本地 CMD' : '本地 PowerShell', local: true });
    return { sessionId: id, kind };
  });

  handle('local:write', async (event, sessionId, data) => {
    const session = localSessions.get(String(sessionId));
    if (!session || session.closed) throw new Error('本地终端已结束');
    // Ctrl+C 在无 PTY 的管道模式下无法作为信号，直接透传文本
    session.child.stdin.write(String(data ?? ''));
    return true;
  });

  handle('local:close', async (event, sessionId) => {
    const session = localSessions.get(String(sessionId));
    if (!session) return true;
    session.closed = true;
    localSessions.delete(String(sessionId));
    try {
      session.child.kill();
    } catch {}
    return true;
  });

  // -------- 会话录制（本地 .cast 文件，列表/回放/导出）
  const RECORD_READ_LIMIT = 5 * 1024 * 1024;

  function recordPath(file) {
    const dir = path.resolve(recordingsDir);
    const name = path.basename(String(file || ''));
    if (!/\.cast$/i.test(name)) throw new Error('不是有效的录制文件');
    const full = path.resolve(dir, name);
    if (path.dirname(full) !== dir) throw new Error('非法的文件路径');
    return full;
  }

  function firstLine(file) {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.slice(0, read).toString('utf8').split('\n')[0];
    } finally {
      fs.closeSync(fd);
    }
  }

  /** 读文件尾部，取最后一个事件的相对时间（秒）作为时长 */
  function lastEventTime(file, size) {
    const length = Math.min(size, 8192);
    if (!length) return 0;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, size - length);
      const lines = buf.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line || !line.startsWith('[')) continue;
        try {
          const evt = JSON.parse(line);
          const t = Number(evt && evt[0]);
          if (Number.isFinite(t)) return t;
        } catch {}
      }
      return 0;
    } finally {
      fs.closeSync(fd);
    }
  }

  handle('record:list', async () => {
    requireVault();
    if (sshManager) sshManager.flushRecordings();
    const dir = path.resolve(recordingsDir);
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((name) => /\.cast$/i.test(name));
    } catch {}
    const active = new Set((sshManager ? sshManager.activeRecordingFiles() : []).map((f) => path.basename(f)));
    const items = [];
    for (const name of names) {
      const full = path.join(dir, name);
      let stat = null;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      let host = '';
      let startedAt = stat.birthtimeMs || stat.mtimeMs;
      let duration = 0;
      try {
        const header = JSON.parse(firstLine(full) || '{}');
        if (header && header.version) {
          host = String(header.title || '');
          if (header.timestamp) startedAt = Number(header.timestamp) * 1000;
        }
        duration = lastEventTime(full, stat.size);
      } catch {}
      items.push({
        name,
        host: host || name,
        startedAt,
        duration,
        size: stat.size,
        recording: active.has(name),
      });
    }
    items.sort((a, b) => b.startedAt - a.startedAt);
    return items;
  });

  handle('record:read', async (event, file) => {
    requireVault();
    if (sshManager) sshManager.flushRecordings();
    const full = recordPath(file);
    const stat = fs.statSync(full);
    if (stat.size > RECORD_READ_LIMIT) {
      throw new Error('录制文件超过 5 MB，暂不支持在线回放，可先导出后用 asciinema 播放');
    }
    return { name: path.basename(full), content: fs.readFileSync(full, 'utf8'), size: stat.size };
  });

  handle('record:delete', async (event, file) => {
    requireVault();
    const full = recordPath(file);
    const active = (sshManager ? sshManager.activeRecordingFiles() : []).map((f) => path.basename(f));
    if (active.includes(path.basename(full))) throw new Error('该录制正在进行中，请先停止录制再删除');
    fs.rmSync(full, { force: true });
    return true;
  });

  handle('record:reveal', async (event, file) => {
    requireVault();
    shell.showItemInFolder(recordPath(file));
    return true;
  });

  handle('record:export', async (event, file) => {
    requireVault();
    const full = recordPath(file);
    const name = path.basename(full);
    const result = await dialog.showSaveDialog(mainWindow || undefined, {
      title: '导出会话录制',
      defaultPath: name,
      filters: [{ name: 'asciinema 录制', extensions: ['cast'] }],
    });
    if (result.canceled || !result.filePath) return { saved: false };
    await fsp.copyFile(full, result.filePath);
    return { saved: true, path: result.filePath };
  });

  handle('ssh:bulkExec', async (event, hostIds, command) => {
    const ids = Array.isArray(hostIds) ? hostIds : [];
    const cmd = String(command || '').trim();
    if (!ids.length) throw new Error('请选择至少一台主机');
    if (!cmd) throw new Error('请输入要执行的命令');
    const hosts = ids.map((id) => resolveHostForConnect({ hostId: id }));
    return sshManager.bulkExec(hosts, cmd);
  });

  // -------- 监控
  handle('monitor:start', async (event, sessionId) => {
    const session = sshManager.sessions.get(String(sessionId));
    if (!session) throw new Error('会话不存在');
    sshManager.startMonitor(session);
    return true;
  });

  handle('monitor:stop', async (event, sessionId) => sshManager.stopMonitor(String(sessionId)));

  // -------- SFTP
  const withSession = (sessionId) => {
    const session = sshManager.sessions.get(String(sessionId));
    if (!session) throw new Error('会话不存在或已断开');
    return session;
  };

  handle('sftp:home', async (event, sessionId) => {
    withSession(sessionId);
    return sshManager.sftpHome(String(sessionId));
  });

  handle('sftp:list', async (event, sessionId, remotePath) => {
    withSession(sessionId);
    return sshManager.sftpList(String(sessionId), String(remotePath || '.'));
  });

  handle('sftp:mkdir', async (event, sessionId, remotePath) => {
    withSession(sessionId);
    return sshManager.sftpMkdir(String(sessionId), String(remotePath));
  });

  handle('sftp:remove', async (event, sessionId, remotePath) => {
    withSession(sessionId);
    return sshManager.sftpRemove(String(sessionId), String(remotePath));
  });

  handle('sftp:rename', async (event, sessionId, from, to) => {
    withSession(sessionId);
    return sshManager.sftpRename(String(sessionId), String(from), String(to));
  });

  handle('sftp:read', async (event, sessionId, remotePath) => {
    withSession(sessionId);
    return sshManager.sftpRead(String(sessionId), String(remotePath));
  });

  handle('sftp:write', async (event, sessionId, remotePath, content) => {
    withSession(sessionId);
    return sshManager.sftpWrite(String(sessionId), String(remotePath), String(content ?? ''));
  });

  handle('sftp:download', async (event, sessionId, remotePath) => {
    withSession(sessionId);
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '保存远程文件',
      defaultPath: path.join(app.getPath('downloads'), path.basename(String(remotePath))),
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    await sshManager.sftpDownload(String(sessionId), String(remotePath), result.filePath);
    return { canceled: false, path: result.filePath };
  });

  handle('sftp:upload', async (event, sessionId, remoteDir, localPaths) => {
    withSession(sessionId);
    let files = Array.isArray(localPaths) && localPaths.length ? localPaths.map((x) => String(x)) : null;
    if (!files) {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '选择要上传的文件',
        properties: ['openFile', 'multiSelections'],
      });
      if (result.canceled || !result.filePaths.length) return { canceled: true };
      files = result.filePaths;
    }
    await sshManager.sftpUpload(String(sessionId), files, String(remoteDir));
    return { canceled: false, files: files.map((f) => path.basename(f)) };
  });

  handle('sftp:chmod', async (event, sessionId, remotePath, mode) => {
    withSession(sessionId);
    return sshManager.sftpChmod(String(sessionId), String(remotePath), String(mode));
  });

  /** 本地目录浏览（SFTP 双栏左半部分） */
  handle('fs:home', async () => os.homedir());

  handle('fs:listDir', async (event, dir) => {
    const target = path.resolve(String(dir || os.homedir()));
    const st = fs.statSync(target);
    if (!st.isDirectory()) throw new Error('不是目录');
    const entries = [];
    for (const item of fs.readdirSync(target, { withFileTypes: true })) {
      let size = 0;
      try {
        if (!item.isDirectory()) size = fs.statSync(path.join(target, item.name)).size;
      } catch {}
      entries.push({
        name: item.name,
        path: path.join(target, item.name),
        isDir: item.isDirectory(),
        size,
      });
    }
    entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, 'zh-CN')));
    const parent = path.dirname(target);
    return { path: target, parent: parent === target ? '' : parent, entries };
  });

  /** FTP 修改权限（SITE CHMOD，部分服务器不支持） */
  handle('ftp:chmod', async (event, sessionId, remotePath, mode) => {
    const session = ftpOf(sessionId);
    await ftpRun(session, () => session.client.chmod(String(remotePath), String(mode)));
    audit({ action: 'ftp_chmod', detail: String(remotePath).slice(0, 160) + ' ' + mode });
    return true;
  });

  /** 文件对比：远端 vs 本地，返回统一 diff 行 */
  handle('ftp:diff', async (event, sessionId, remotePath) => {
    const session = ftpOf(sessionId);
    const picked = await dialog.showOpenDialog(ftpWindow || mainWindow || undefined, {
      title: '选择要对比的本地文件',
      properties: ['openFile'],
    });
    if (picked.canceled || !picked.filePaths.length) return { canceled: true };
    const localFile = picked.filePaths[0];
    const remoteBuf = await ftpRun(session, () => session.client.readFile(String(remotePath), 2 * 1024 * 1024));
    const localBuf = fs.readFileSync(localFile);
    return {
      canceled: false,
      localPath: localFile,
      remotePath: String(remotePath),
      diff: buildTextDiff(localBuf.toString('utf8'), remoteBuf.toString('utf8')),
    };
  });

  // -------- 端口转发
  handle('tunnel:create', async (event, sessionId, spec) => {
    withSession(sessionId);
    return sshManager.createTunnel(String(sessionId), spec || {});
  });

  /** 已保存的隧道规则（按主机过滤；不带 hostId 返回全部） */
  handle('tunnel:rules', async (event, hostId) => {
    const data = requireVault().getData();
    const list = data.tunnels || [];
    return hostId ? list.filter((t) => t.hostId === hostId) : list.slice();
  });

  handle('tunnel:ruleSave', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const hostId = String(p.hostId || '');
    if (!hostId) throw new Error('缺少主机信息，无法保存转发规则');
    const type = ['local', 'remote', 'dynamic'].includes(p.type) ? p.type : 'local';
    const record = {
      id: p.id || randomId('tn_'),
      hostId,
      type,
      lhost: sanitizeText(p.lhost || '127.0.0.1', 120),
      lport: clamp(Number(p.lport) || 0, 0, 65535),
      rhost: sanitizeText(p.rhost || '127.0.0.1', 120),
      rport: clamp(Number(p.rport) || 0, 0, 65535),
      bindHost: sanitizeText(p.bindHost || '127.0.0.1', 120),
      autoStart: toBool(p.autoStart),
      createdAt: new Date().toISOString(),
    };
    await vault.mutate((d) => {
      const arr = d.tunnels || (d.tunnels = []);
      const index = arr.findIndex((x) => x.id === record.id);
      if (index >= 0) arr[index] = { ...arr[index], ...record, createdAt: arr[index].createdAt || record.createdAt };
      else arr.push(record);
    });
    cloud.scheduleAutoPush();
    send('vault:changed', vault.status());
    return record;
  });

  handle('tunnel:ruleRemove', async (event, id) => {
    await vault.mutate((d) => {
      d.tunnels = (d.tunnels || []).filter((t) => t.id !== String(id));
    });
    cloud.scheduleAutoPush();
    send('vault:changed', vault.status());
    return true;
  });

  handle('tunnel:list', async (event, sessionId) => sshManager.listTunnels(String(sessionId)));

  handle('tunnel:close', async (event, sessionId, tunnelId) =>
    sshManager.closeTunnel(String(sessionId), String(tunnelId))
  );

  // -------- FTP / FTPS 子窗口
  handle('app:openFtp', async () => openFtpWindow());
  handle('app:openSftp', async () => openSftpWindow());

  const ftpOf = (sessionId) => {
    const session = ftpSessions.get(String(sessionId));
    if (!session) throw new Error('FTP 会话不存在或已断开');
    return session;
  };

  handle('ftp:listServers', async () => {
    if (!vault || vault.locked || !vault.getData()) throw new Error('本地保险库已锁定，请先在主窗口解锁');
    return (vault.getData().ftpServers || []).map(publicFtpServer);
  });

  handle('ftp:saveServer', async (event, payload) => {
    if (!vault || vault.locked || !vault.getData()) throw new Error('本地保险库已锁定，请先在主窗口解锁');
    const p = payload && typeof payload === 'object' ? payload : {};
    const list = vault.getData().ftpServers || [];
    const existing = p.id ? list.find((x) => x.id === p.id) : null;
    const rec = normalizeFtpServer(p, existing);
    await vault.mutate((data) => {
      const arr = data.ftpServers || (data.ftpServers = []);
      const idx = arr.findIndex((x) => x.id === rec.id);
      if (idx >= 0) arr[idx] = rec;
      else arr.push(rec);
    });
    closeFtpSessionsOf(rec.id);
    cloud.scheduleAutoPush();
    return publicFtpServer(rec);
  });

  handle('ftp:removeServer', async (event, id) => {
    if (!vault || vault.locked || !vault.getData()) throw new Error('本地保险库已锁定，请先在主窗口解锁');
    const target = String(id || '');
    await vault.mutate((data) => {
      data.ftpServers = (data.ftpServers || []).filter((x) => x.id !== target);
    });
    closeFtpSessionsOf(target);
    cloud.scheduleAutoPush();
    return true;
  });

  handle('ftp:connect', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    let serverId = '';
    let creds = p;
    if (p.serverId) {
      const rec = findFtpServer(String(p.serverId));
      if (!rec) throw new Error('FTP 服务器不存在或已被删除');
      serverId = rec.id;
      creds = { host: rec.host, port: rec.port, user: rec.user, password: rec.password, secure: rec.secure };
    }
    const client = new FtpClient({
      host: creds.host,
      port: creds.port,
      user: creds.user,
      password: creds.password,
      secure: creds.secure,
    });
    await client.connect();
    const current = await client.pwd();
    const sessionId = randomId('ftp_');
    ftpSessions.set(sessionId, {
      client,
      serverId,
      chain: Promise.resolve(),
      config: { host: client.host, port: client.port, user: client.user, secure: client.secure },
    });
    audit({ action: 'ftp_connect', host: client.host + ':' + client.port });
    return { sessionId, path: current, name: client.host, secure: client.secure, serverId };
  });

  handle('ftp:list', async (event, sessionId, dir) => {
    const session = ftpOf(sessionId);
    return ftpRun(session, async () => {
      const pathName = String(dir || (await session.client.pwd()));
      // 直接传绝对路径：不支持带参 LIST/MLSD 的服务器由客户端内部回退到 CWD + LIST
      const rows = await session.client.list(pathName);
      return { path: pathName, rows };
    });
  });

  handle('ftp:cwd', async (event, sessionId, dir) => {
    const session = ftpOf(sessionId);
    return ftpRun(session, () => session.client.cwd(String(dir || '/')));
  });

  handle('ftp:mkdir', async (event, sessionId, name) => {
    const session = ftpOf(sessionId);
    await ftpRun(session, () => session.client.mkdir(String(name || '')));
    return true;
  });

  handle('ftp:remove', async (event, sessionId, name, isDir, recursive) => {
    const session = ftpOf(sessionId);
    return ftpRun(session, () => session.client.remove(String(name || ''), Boolean(isDir), Boolean(recursive)));
  });

  handle('ftp:rename', async (event, sessionId, from, to) => {
    const session = ftpOf(sessionId);
    await ftpRun(session, () => session.client.rename(String(from || ''), String(to || '')));
    return true;
  });

  handle('ftp:upload', async (event, sessionId, dir, localPaths) => {
    const session = ftpOf(sessionId);
    // 允许调用方直接给出本地文件列表（跳过文件框）；不传则弹框选择
    let files = Array.isArray(localPaths) && localPaths.length ? localPaths.map((p) => String(p)) : null;
    if (!files) {
      const result = await dialog.showOpenDialog(ftpWindow || mainWindow || undefined, {
        title: '选择要上传的文件',
        properties: ['openFile', 'multiSelections'],
      });
      if (result.canceled || !result.filePaths.length) return { canceled: true };
      files = result.filePaths;
    }
    // 上传目标 = 当前浏览的目录（此前 dir 被丢弃、只发了文件名，
    // STOR 相对路径落到服务器登录目录=根目录）
    const base = String(dir || '/').replace(/\/+$/, '');
    const uploaded = [];
    for (const file of files) {
      const name = path.basename(file);
      const remotePath = (base === '' ? '' : base) + '/' + name;
      send('ftp:transfer', { direction: 'upload', name, status: 'running', percent: 0 });
      await ftpRun(session, () => session.client.upload(file, remotePath));
      send('ftp:transfer', { direction: 'upload', name, status: 'done', percent: 100 });
      uploaded.push(name);
    }
    audit({ action: 'ftp_upload', detail: uploaded.join(', ').slice(0, 200) });
    return { canceled: false, files: uploaded };
  });

  handle('ftp:download', async (event, sessionId, remotePath) => {
    const session = ftpOf(sessionId);
    const name = path.basename(String(remotePath || 'file'));
    const result = await dialog.showSaveDialog(ftpWindow || mainWindow || undefined, {
      title: '下载到本地',
      defaultPath: name,
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    const dlName = path.basename(String(remotePath));
    send('ftp:transfer', { direction: 'download', name: dlName, status: 'running', percent: 0 });
    await ftpRun(session, () => session.client.download(String(remotePath), result.filePath));
    send('ftp:transfer', { direction: 'download', name: dlName, status: 'done', percent: 100 });
    audit({ action: 'ftp_download', detail: String(remotePath).slice(0, 200) });
    return { canceled: false, path: result.filePath };
  });

  /** 在线编辑：读取远端文件内容（限 4 MB，二进制文件拒绝） */
  handle('ftp:readFile', async (event, sessionId, remotePath) => {
    const session = ftpOf(sessionId);
    const target = String(remotePath || '');
    if (!target) throw new Error('文件路径不能为空');
    const buf = await ftpRun(session, () => session.client.readFile(target, FTP_EDIT_MAX_BYTES));
    if (buf.includes(0)) throw new Error('该文件为二进制文件，无法在线编辑，请改用「下载」');
    return {
      path: target,
      name: path.basename(target),
      size: buf.length,
      content: buf.toString('utf8'),
    };
  });

  /** 在线编辑：把编辑后的内容写回远端 */
  handle('ftp:writeFile', async (event, sessionId, remotePath, content) => {
    const session = ftpOf(sessionId);
    const target = String(remotePath || '');
    if (!target) throw new Error('文件路径不能为空');
    const body = Buffer.from(String(content == null ? '' : content), 'utf8');
    if (body.length > FTP_EDIT_MAX_BYTES) {
      throw new Error('内容超过 ' + Math.round(FTP_EDIT_MAX_BYTES / 1024 / 1024) + ' MB，无法在线保存');
    }
    await ftpRun(session, () => session.client.writeFile(target, body));
    audit({ action: 'ftp_write', detail: target.slice(0, 200) });
    return { path: target, size: body.length };
  });

  /** 云端同步：用云端的 FTP 连接信息覆盖本地后返回最新列表 */
  handle('ftp:syncFromCloud', async () => {
    if (!vault || vault.locked || !vault.getData()) throw new Error('本地保险库已锁定，请先在主窗口解锁');
    if (!cloud) throw new Error('云端未就绪，请稍后重试');
    const result = await cloud.pull('replace', ['ftpServers']);
    if (result && result.present && result.present.ftpServers === false) {
      throw new Error('云端备份中还没有 FTP 连接信息；请先在「设置 → 云端同步」勾选「FTP 连接」并上传一次备份');
    }
    closeAllFtpSessions();
    send('vault:changed', vault.status());
    const servers = (vault.getData().ftpServers || []).map(publicFtpServer);
    return { servers, version: (result && result.version) || 0, count: servers.length, savedAt: (result && result.savedAt) || '' };
  });

  handle('ftp:close', async (event, sessionId) => {
    const id = String(sessionId);
    const session = ftpSessions.get(id);
    if (session) {
      try {
        await session.client.quit();
      } catch {}
      ftpSessions.delete(id);
    }
    return true;
  });

  // -------- SSH 密钥管理（生成 / 导入 / 指纹 / 交给系统 agent）
  const keyPublicInfo = (key) => ({
    id: key.id,
    name: key.name,
    type: key.type,
    publicKey: key.publicKey,
    fingerprint: key.fingerprint,
    createdAt: key.createdAt,
    agent: Boolean(key.agent),
  });

  function keyFingerprint(publicKey) {
    const ssh2 = require('ssh2');
    const parsed = ssh2.utils.parseKey(String(publicKey || ''));
    if (!parsed || parsed instanceof Error) throw new Error('无法解析公钥');
    const digest = require('node:crypto').createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=+$/, '');
    return 'SHA256:' + digest;
  }

  async function saveKeyRecord(record) {
    await vault.mutate((d) => {
      const arr = d.keys || (d.keys = []);
      arr.push(record);
    });
    send('vault:changed', vault.status());
    return keyPublicInfo(record);
  }

  handle('key:list', async () => (requireVault().getData().keys || []).map(keyPublicInfo));

  handle('key:generate', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const type = ['ed25519', 'rsa', 'ecdsa'].includes(p.type) ? p.type : 'ed25519';
    const ssh2 = require('ssh2');
    let pair;
    try {
      pair = ssh2.utils.generateKeyPairSync(type, type === 'rsa' ? { bits: 3072 } : undefined);
    } catch (err) {
      throw new Error('生成密钥失败：' + err.message);
    }
    const name = sanitizeText(p.name || type + '-' + new Date().toISOString().slice(0, 10), 60);
    const record = {
      id: randomId('key_'),
      name,
      type,
      privateKey: String(pair.private || ''),
      publicKey: String(pair.public || ''),
      fingerprint: keyFingerprint(pair.public),
      agent: false,
      createdAt: new Date().toISOString(),
    };
    return saveKeyRecord(record);
  });

  handle('key:import', async () => {
    const result = await dialog.showOpenDialog(mainWindow || undefined, {
      title: '导入私钥',
      properties: ['openFile'],
      filters: [{ name: '私钥', extensions: ['pem', 'key', 'txt', ''] }],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const content = await fsp.readFile(result.filePaths[0], 'utf8');
    const ssh2 = require('ssh2');
    const parsed = ssh2.utils.parseKey(content);
    if (!parsed || parsed instanceof Error) throw new Error('私钥格式无法识别：' + (parsed && parsed.message ? parsed.message : '未知错误'));
    const publicKey = parsed.getPublicSSH().toString('base64');
    const comment = parsed.comment || '';
    const type = /^ssh-ed25519/.test(parsed.type) ? 'ed25519' : /^ssh-rsa/.test(parsed.type) ? 'rsa' : parsed.type || 'unknown';
    const publicLine = parsed.type + ' ' + publicKey + (comment ? ' ' + comment : '');
    const record = {
      id: randomId('key_'),
      name: sanitizeText(path.basename(result.filePaths[0]), 60),
      type,
      privateKey: content,
      publicKey: publicLine,
      fingerprint: keyFingerprint(publicLine),
      agent: false,
      createdAt: new Date().toISOString(),
    };
    return saveKeyRecord(record);
  });

  handle('key:remove', async (event, id) => {
    const target = String(id || '');
    await vault.mutate((d) => {
      d.keys = (d.keys || []).filter((k) => k.id !== target);
    });
    send('vault:changed', vault.status());
    return true;
  });

  handle('key:addToAgent', async (event, id) => {
    const key = (requireVault().getData().keys || []).find((k) => k.id === String(id));
    if (!key) throw new Error('密钥不存在');
    const { spawn } = require('node:child_process');
    const result = await new Promise((resolve) => {
      let child;
      try {
        child = spawn('ssh-add', ['-'], { windowsHide: true });
      } catch (err) {
        resolve({ ok: false, message: err.message });
        return;
      }
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        resolve({
          ok: false,
          message:
            err.code === 'ENOENT'
              ? '未找到 ssh-add，请先安装 OpenSSH 客户端并启动「OpenSSH Authentication Agent」服务'
              : err.message,
        });
      });
      child.on('close', (code) => {
        resolve({ ok: code === 0, message: (stderr || '').trim() || (code === 0 ? '已添加到系统 agent' : 'ssh-add 退出码 ' + code) });
      });
      child.stdin.end(key.privateKey + '\n');
    });
    if (result.ok) {
      await vault.mutate((d) => {
        const target = (d.keys || []).find((k) => k.id === key.id);
        if (target) target.agent = true;
      });
      send('vault:changed', vault.status());
      return { ok: true, message: result.message };
    }
    throw new Error(result.message);
  });

  // -------- 审计日志
  function readAuditEntries() {
    let text = '';
    try {
      text = fs.readFileSync(auditFile, 'utf8');
    } catch {
      return [];
    }
    const rows = [];
    for (const line of text.split('\n')) {
      const raw = line.trim();
      if (!raw) continue;
      try {
        const entry = JSON.parse(raw);
        if (entry && entry.ts) rows.push(entry);
      } catch {}
    }
    return rows;
  }

  function auditRows(filters) {
    const f = filters && typeof filters === 'object' ? filters : {};
    const from = f.from ? new Date(f.from).getTime() : 0;
    const to = f.to ? new Date(f.to).getTime() + 86399999 : Date.now() + 86400000;
    const host = String(f.host || '').trim().toLowerCase();
    const limit = clamp(Number(f.limit) || 500, 1, 5000);
    const rows = [];
    for (const entry of readAuditEntries()) {
      const ts = new Date(entry.ts).getTime();
      if (!Number.isFinite(ts) || ts < from || ts > to) continue;
      const hay = [entry.name, entry.host, entry.detail, entry.action].filter(Boolean).join(' ').toLowerCase();
      if (host && !hay.includes(host)) continue;
      rows.push({
        kind: 'event',
        ts: entry.ts,
        action: String(entry.action || ''),
        name: String(entry.name || ''),
        host: String(entry.host || ''),
        detail: String(entry.detail || ''),
      });
    }
    if (f.includeCommands !== false) {
      let history = [];
      try {
        history = requireVault().getData().history || [];
      } catch {
        history = [];
      }
      for (const item of history) {
        const ts = new Date(item.at).getTime();
        if (!Number.isFinite(ts) || ts < from || ts > to) continue;
        const hay = [item.hostName, item.command].filter(Boolean).join(' ').toLowerCase();
        if (host && !hay.includes(host)) continue;
        rows.push({
          kind: 'command',
          ts: item.at,
          action: 'command',
          name: String(item.hostName || ''),
          host: '',
          detail: String(item.command || ''),
        });
      }
    }
    rows.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
    return { total: rows.length, rows: rows.slice(0, limit) };
  }

  handle('audit:list', async (event, filters) => auditRows(filters));

  handle('audit:exportCsv', async (event, filters) => {
    const result = auditRows({ ...(filters || {}), limit: 5000 });
    const escape = (value) => '"' + String(value == null ? '' : value).replace(/"/g, '""') + '"';
    const csv = [
      ['时间', '类型', '动作', '主机', '地址', '详情'].map(escape).join(','),
      ...result.rows.map((row) =>
        [row.ts, row.kind === 'command' ? '命令' : '事件', row.action, row.name, row.host, row.detail].map(escape).join(',')
      ),
    ].join('\r\n');
    const save = await dialog.showSaveDialog(mainWindow || undefined, {
      title: '导出审计日志',
      defaultPath: 'audit-' + new Date().toISOString().slice(0, 10) + '.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    if (save.canceled || !save.filePath) return { canceled: true };
    await fsp.writeFile(save.filePath, '\uFEFF' + csv, 'utf8');
    return { canceled: false, path: save.filePath, count: result.rows.length };
  });

  // -------- 历史与片段
  handle('history:list', async () => {
    const data = requireVault().getData();
    return data.history.slice(-300).reverse();
  });

  handle('history:add', async (event, entry) => {
    const e = entry && typeof entry === 'object' ? entry : {};
    const command = sanitizeText(e.command, 2000);
    if (!command) return false;
    const item = {
      id: randomId('hist_'),
      command,
      hostId: e.hostId || null,
      hostName: sanitizeText(e.hostName || '', 80),
      at: new Date().toISOString(),
    };
    await vault.mutate((d) => {
      d.history.push(item);
      if (d.history.length > 800) d.history = d.history.slice(-800);
    });
    return true;
  });

  handle('history:clear', async () => {
    await vault.mutate((d) => {
      d.history = [];
    });
    return true;
  });

  handle('snippets:list', async () => requireVault().getData().snippets);

  handle('snippets:save', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const data = requireVault().getData();
    const existing = p.id ? data.snippets.find((s) => s.id === p.id) : null;
    const item = {
      id: existing?.id || randomId('sn_'),
      name: sanitizeText(p.name || existing?.name || '未命名片段', 60),
      command: sanitizeText(p.command || existing?.command || '', 4000),
      description: sanitizeText(p.description || existing?.description || '', 200),
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (!item.command) throw new Error('片段命令不能为空');
    await vault.mutate((d) => {
      const idx = d.snippets.findIndex((s) => s.id === item.id);
      if (idx >= 0) d.snippets[idx] = item;
      else d.snippets.push(item);
    });
    cloud.scheduleAutoPush();
    return item;
  });

  handle('snippets:remove', async (event, id) => {
    await vault.mutate((d) => {
      d.snippets = d.snippets.filter((s) => s.id !== id);
    });
    cloud.scheduleAutoPush();
    return true;
  });

  // -------- 数据导入导出
  handle('data:importSshConfig', async () => {
    const defaultPath = path.join(app.getPath('home'), '.ssh', 'config');
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择 SSH config 文件',
      defaultPath: fs.existsSync(defaultPath) ? defaultPath : app.getPath('home'),
      properties: ['openFile'],
      filters: [{ name: 'SSH config', extensions: ['config', 'txt'] }],
    });
    if (picked.canceled || !picked.filePaths.length) return { canceled: true };
    const parsed = await readSshConfig(picked.filePaths[0]);
    const data = requireVault().getData();
    const existingKeys = new Set(data.hosts.map((h) => `${h.name}|${h.host}`));
    const fresh = parsed.hosts.filter((h) => !existingKeys.has(`${h.name}|${h.host}`));
    await vault.mutate((d) => d.hosts.push(...fresh));
    cloud.scheduleAutoPush();
    send('hosts:changed', { reason: 'import' });
    return { canceled: false, imported: fresh.length, total: parsed.hosts.length, path: parsed.path };
  });

  handle('data:export', async (event, password) => {
    const pw = String(password || '');
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出加密备份',
      defaultPath: path.join(app.getPath('documents'), `wenchen-ssh-backup-${new Date().toISOString().slice(0, 10)}.wssh`),
      filters: [{ name: '文谶SSH 备份', extensions: ['wssh'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    const box = await buildEncryptedExport(requireVault().exportSnapshot(), pw);
    await fsp.writeFile(result.filePath, JSON.stringify(box, null, 2), { mode: 0o600 });
    audit({ action: 'export_backup' });
    return { canceled: false, path: result.filePath };
  });

  handle('data:import', async (event, password) => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择加密备份文件',
      properties: ['openFile'],
      filters: [{ name: '文谶SSH 备份', extensions: ['wssh', 'json'] }],
    });
    if (picked.canceled || !picked.filePaths.length) return { canceled: true };
    const snapshot = await readEncryptedExport(picked.filePaths[0], String(password || ''));
    const data = requireVault().getData();
    const existingIds = new Set(data.hosts.map((h) => h.id));
    const hosts = (snapshot.hosts || []).filter((h) => h && h.id && !existingIds.has(h.id));
    const groupIds = new Set(data.groups.map((g) => g.id));
    const groups = (snapshot.groups || []).filter((g) => g && g.id && !groupIds.has(g.id));
    await vault.mutate((d) => {
      d.hosts.push(...hosts);
      d.groups.push(...groups);
      d.snippets.push(...(snapshot.snippets || []));
      d.tunnels.push(...(snapshot.tunnels || []));
    });
    cloud.scheduleAutoPush();
    send('hosts:changed', { reason: 'import' });
    return { canceled: false, hosts: hosts.length, groups: groups.length };
  });

  handle('data:audit', async (event, limit) => {
    const max = clamp(limit || 200, 1, 1000);
    try {
      const text = await fsp.readFile(auditFile, 'utf8');
      const lines = text.trim().split('\n').slice(-max);
      return lines
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .reverse();
    } catch {
      return [];
    }
  });

  // -------- 日志
  handle('logs:error', async (event, message) => {
    audit({ action: 'renderer_error', message: truncate(message, 500) });
    return true;
  });
}

// ---------------------------------------------------------------- 生命周期

function findProtocolUrl(argv) {
  if (!Array.isArray(argv)) return '';
  return argv.find((arg) => typeof arg === 'string' && /^wcssh:\/\//i.test(arg)) || '';
}

async function handleProtocolUrl(rawUrl) {
  if (!xgorb || !cloud) return;
  try {
    await xgorb.handleCallback(rawUrl);
    // 协议回调完成登录时同样执行互斥：退出文谶账号并重置云端会话
    await cloud.signOut();
    if (oauth.loggedIn()) {
      const other = await oauth.logout();
      send('oauth:changed', other);
    }
    send('xgorb:changed', xgorb.state());
    send('cloud:event', { type: 'cloud', status: 'signed-in', provider: 'xgorb' });
    toast('ok', 'X-GORB 授权成功');
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  } catch (err) {
    toast('error', err && err.message ? err.message : 'X-GORB 授权失败');
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // X-GORB OAuth 使用自定义协议回调 wcssh://oauth/callback
  if (process.defaultApp) {
    app.setAsDefaultProtocolClient(XGORB_PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient(XGORB_PROTOCOL);
  }

  app.on('open-url', (event, url) => {
    event.preventDefault();
    handleProtocolUrl(url);
  });

  app.on('second-instance', (event, argv) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    const url = findProtocolUrl(argv);
    if (url) handleProtocolUrl(url);
  });

  app.whenReady().then(async () => {
    // 收紧默认会话权限
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
      callback(false);
    });
    await bootstrap();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    try {
      globalShortcut.unregisterAll();
    } catch {}
    if (updateTimer) clearTimeout(updateTimer);
    if (sshManager) sshManager.disconnectAll();
    if (cloud) cloud.dispose();
    if (oauth) oauth.dispose();
    if (xgorb) xgorb.dispose();
  });
}
