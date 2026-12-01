'use strict';

const path = require('path');
const { readJson, writeJsonAtomic, deepMerge, clone } = require('./util');

const DEFAULTS = {
  version: 1,
  theme: 'dark', // dark | light
  terminal: {
    fontSize: 13.5,
    fontFamily: "'JetBrains Mono', 'Cascadia Code', 'SFMono-Regular', Consolas, monospace",
    lineHeight: 1.22,
    cursorStyle: 'bar', // block | bar | underline
    cursorBlink: true,
    scrollback: 8000,
    copyOnSelect: false,
    rightClickPaste: true,
    confirmMultilinePaste: true,
    bell: false,
    theme: 'auto', // auto | mono-dark | mono-light | paper
    historyComplete: true, // Tab 键基于本机命令历史补全
    snippetBar: true, // 终端上方显示常用片段工具条
  },
  security: {
    blockDangerous: true, // 高危命令拦截（执行前二次确认 + 审计）
    tofu: true, // 主机指纹 TOFU 校验：首次记录，变更告警
    customPatterns: '', // 自定义高危规则，每行一个正则
  },
  ssh: {
    readyTimeout: 20000,
    keepaliveInterval: 30000,
    autoReconnect: true,
    reconnectAttempts: 3,
    defaultPort: 22,
    defaultUser: '',
    verifyHostKey: false,
  },
  sftp: {
    showHidden: true,
    editorMaxSize: 2 * 1024 * 1024,
  },
  monitor: {
    enabled: true,
    interval: 3000,
    // 阈值告警：CPU/内存/磁盘（取占用最高分区）超过阈值时提醒，恢复后再提醒一次
    alerts: {
      enabled: true,
      cpu: 90,
      mem: 90,
      disk: 85,
      cooldownMin: 5,
      channel: 'both', // toast | tray | both
    },
  },
  shortcuts: {
    toggleMini: 'Control+Alt+Space',
    showMain: 'Control+Alt+M',
  },
  update: {
    autoCheck: true,
    repo: 'XINYUCloud/wenchen-ssh',
    lastCheckedAt: '',
    dismissedVersion: '',
  },
  cloud: {
    baseUrl: 'https://work.fohok.xin/fohok/sshcloud',
    autoSync: false,
    autoSyncScope: ['hosts', 'groups', 'snippets', 'tunnels'],
    lastSyncAt: '',
  },
  ui: {
    sidebarWidth: 268,
    rightPanelWidth: 340,
    rightPanelOpen: false,
    rightPanelTab: 'monitor',
  },
  ai: {
    provider: '', // 预设 id：deepseek / openai / moonshot / zhipu / dashscope / siliconflow / custom
    baseUrl: '', // 空 = 用预设地址
    model: '', // 空 = 用预设默认模型
    approval: 'manual', // manual | assistant | none
    pinned: true, // AI 助手窗口默认置顶
    maxSteps: 6, // 单轮最多工具调用轮次
  },
};

class SettingsStore {
  constructor(dir) {
    this.file = path.join(dir, 'settings.json');
    this.values = clone(DEFAULTS);
  }

  async load() {
    const saved = await readJson(this.file, null);
    if (saved && typeof saved === 'object') {
      this.values = deepMerge(clone(DEFAULTS), saved);
    }
    return this.all();
  }

  all() {
    return clone(this.values);
  }

  get(key, fallback) {
    const parts = String(key || '').split('.');
    let cur = this.values;
    for (const p of parts) {
      if (!cur || typeof cur !== 'object' || !(p in cur)) return fallback;
      cur = cur[p];
    }
    return cur === undefined ? fallback : cur;
  }

  async set(patch) {
    this.values = deepMerge(this.values, patch || {});
    // 限制几个影响稳定性的数值
    this.values.terminal.fontSize = Math.max(10, Math.min(24, Number(this.values.terminal.fontSize) || 13.5));
    this.values.terminal.scrollback = Math.max(1000, Math.min(50000, Number(this.values.terminal.scrollback) || 8000));
    this.values.ssh.readyTimeout = Math.max(3000, Math.min(120000, Number(this.values.ssh.readyTimeout) || 20000));
    this.values.ssh.keepaliveInterval = Math.max(0, Math.min(120000, Number(this.values.ssh.keepaliveInterval) || 30000));
    this.values.ssh.reconnectAttempts = Math.max(0, Math.min(10, Number(this.values.ssh.reconnectAttempts) || 0));
    this.values.monitor.interval = Math.max(1000, Math.min(30000, Number(this.values.monitor.interval) || 3000));
    const alerts = this.values.monitor.alerts || (this.values.monitor.alerts = {});
    for (const key of ['cpu', 'mem', 'disk']) {
      const limit = Math.round(Number(alerts[key]) || 0);
      alerts[key] = Math.max(1, Math.min(100, limit || (key === 'disk' ? 85 : 90)));
    }
    alerts.cooldownMin = Math.max(0, Math.min(1440, Math.round(Number(alerts.cooldownMin) || 0)));
    if (!['toast', 'tray', 'both'].includes(alerts.channel)) alerts.channel = 'both';
    await writeJsonAtomic(this.file, this.values);
    return this.all();
  }
}

module.exports = { SettingsStore, DEFAULT_SETTINGS: DEFAULTS };
