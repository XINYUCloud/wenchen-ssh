'use strict';

const https = require('node:https');
const http = require('node:http');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const PANEL_TYPES = {
  baota: '宝塔面板',
  onepanel: '1Panel',
};

const DEFAULT_TIMEOUT = 15000;

function md5(text) {
  return crypto.createHash('md5').update(String(text), 'utf8').digest('hex');
}

function hmacSha256(key, text) {
  return crypto.createHmac('sha256', String(key)).update(String(text), 'utf8').digest('hex');
}

/** 底层 HTTP：支持自签证书、少量重定向、超时 */
function httpRequest(urlString, { method = 'GET', headers = {}, body = null, timeout = DEFAULT_TIMEOUT, redirects = 0 }) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlString);
    } catch {
      reject(new Error('地址格式不正确：' + urlString));
      return;
    }
    const mod = url.protocol === 'https:' ? https : http;
    const payload = body == null ? null : Buffer.from(String(body), 'utf8');
    const finalHeaders = { ...(headers || {}) };
    if (payload) finalHeaders['Content-Length'] = Buffer.byteLength(payload);

    const req = mod.request(
      url,
      {
        method,
        headers: finalHeaders,
        // 面板普遍使用自签证书，这里不校验证书链（管理面板内网场景）
        rejectUnauthorized: false,
        timeout,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && redirects < 3) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          resolve(httpRequest(next, { method: 'GET', headers: finalHeaders, timeout, redirects: redirects + 1 }));
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('连接面板超时（' + Math.round(timeout / 1000) + ' 秒）')));
    req.on('error', (err) => reject(new Error(normalizeNetError(err, url))));
    if (payload) req.write(payload);
    req.end();
  });
}

function normalizeNetError(err, url) {
  const code = err && err.code;
  const where = url ? url.hostname + ':' + url.port : '';
  if (code === 'ECONNREFUSED') return '连接被拒绝：' + where + '（端口未开放或地址错误）';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '域名解析失败：' + (url ? url.hostname : '');
  if (code === 'ECONNRESET') return '连接被重置：' + where;
  if (code === 'ETIMEDOUT' || err.name === 'TimeoutError') return '连接超时：' + where;
  return err.message || '连接失败';
}

/**
 * 面板客户端：宝塔（API 接口密钥签名）与 1Panel（API Key 签名头）。
 * 统一输出归一化数据，供子窗口直接渲染。
 */
class PanelClient {
  constructor(config) {
    const cfg = config || {};
    this.type = cfg.type === 'onepanel' ? 'onepanel' : 'baota';
    this.host = String(cfg.host || '').trim();
    this.port = Number(cfg.port) || (this.type === 'baota' ? 8888 : 10889);
    this.tls = Boolean(cfg.tls);
    this.basePath = String(cfg.basePath || '')
      .trim()
      .replace(/^\/+|\/+$/g, '');
    this.apiKey = String(cfg.apiKey || '').trim();
    this.timeout = Number(cfg.timeout) || DEFAULT_TIMEOUT;
    if (!this.host) throw new Error('面板地址不能为空');
    if (!this.apiKey) throw new Error(this.type === 'baota' ? '请填写宝塔接口密钥' : '请填写 1Panel API Key');
  }

  origin() {
    return (this.tls ? 'https://' : 'http://') + this.host + ':' + this.port;
  }

  root() {
    return this.origin() + (this.basePath ? '/' + this.basePath : '');
  }

  // ------------------------------------------------ 宝塔
  /** 宝塔签名：request_token = md5(request_time + md5(api_sk)) */
  baotaSign() {
    const requestTime = Math.floor(Date.now() / 1000);
    return {
      request_time: String(requestTime),
      request_token: md5(String(requestTime) + md5(this.apiKey)),
    };
  }

  async baotaPost(pathname, params = {}) {
    const query = params.__query || {};
    delete params.__query;
    const sign = this.baotaSign();
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...sign, ...params })) {
      if (v === undefined || v === null) continue;
      form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    const qs = new URLSearchParams(query).toString();
    const res = await httpRequest(this.root() + pathname + (qs ? '?' + qs : ''), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Cookie: this.cookie || '',
        'User-Agent': 'WenchenSSH-Desktop',
      },
      body: form.toString(),
      timeout: this.timeout,
    });
    const setCookie = res.headers['set-cookie'];
    if (Array.isArray(setCookie) && setCookie.length) {
      this.cookie = setCookie.map((c) => String(c).split(';')[0]).join('; ');
    }
    if (res.status === 404) throw new Error('接口不存在或安全入口路径不正确（HTTP 404）');
    if (res.status < 200 || res.status >= 500) throw new Error('面板返回 HTTP ' + res.status);
    let json;
    try {
      json = JSON.parse(res.text);
    } catch {
      if (/登录|login/i.test(res.text) && res.status >= 300) throw new Error('面板未接受密钥，请确认已开启 API 接口');
      throw new Error('面板返回了非 JSON 内容（可能安全入口不正确或密钥失效）');
    }
    if (json && typeof json === 'object') {
      if (json.status === false || json.status === 0) throw new Error(json.msg || json.message || '面板接口调用失败');
      if (json.success === false) throw new Error(json.message || '面板接口调用失败');
      if (json.error !== undefined && json.error !== null && json.error !== false && json.error !== 0) {
        throw new Error(typeof json.error === 'string' ? json.error : json.message || '面板接口调用失败');
      }
    }
    return json;
  }

  // ------------------------------------------------ 1Panel
  /** 1Panel 签名头：优先 HMAC-SHA256（官方推荐），401/403 时回退 MD5 兼容旧版 */
  onepanelHeaders(forceMd5 = false) {
    const ts = String(Math.floor(Date.now() / 1000));
    const token = forceMd5
      ? md5('1panel' + this.apiKey + ts)
      : hmacSha256(this.apiKey, '1panel:' + ts);
    return { '1Panel-Token': token, '1Panel-Timestamp': ts };
  }

  async onepanelRequest(pathname, { method = 'GET', body, query } = {}, forceMd5 = false) {
    let url = this.origin() + pathname;
    if (query) {
      const qs = new URLSearchParams(query).toString();
      if (qs) url += (url.includes('?') ? '&' : '?') + qs;
    }
    const headers = {
      Accept: 'application/json',
      'User-Agent': 'WenchenSSH-Desktop',
      ...this.onepanelHeaders(forceMd5),
    };
    let payload;
    if (body !== undefined && body !== null) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await httpRequest(url, { method, headers, body: payload, timeout: this.timeout });
    const authFailed = res.status === 401 || res.status === 403;
    if (authFailed && !forceMd5) {
      // 旧版本面板可能只支持 MD5 签名，自动回退重试一次
      return this.onepanelRequest(pathname, { method, body, query }, true);
    }
    if (authFailed) throw new Error('API Key 无效或 IP 不在白名单内（HTTP ' + res.status + '）');
    if (res.status === 404) throw new Error('面板接口不存在（HTTP 404），面板版本可能过低');
    if (res.status >= 500) throw new Error('面板返回 HTTP ' + res.status);
    let json;
    try {
      json = JSON.parse(res.text || '{}');
    } catch {
      throw new Error('面板返回了非 JSON 内容（请确认地址与端口）');
    }
    if (json && typeof json === 'object' && json.code !== undefined && Number(json.code) !== 200) {
      throw new Error(json.message || json.msg || '面板接口调用失败（code ' + json.code + '）');
    }
    return json;
  }

  /**
   * 实时指标（CPU/内存/负载/磁盘）。
   * 正式版为 GET /dashboard/current/:ioOption/:netOption；开发版改成了 POST /dashboard/current，
   * 这里先走正式版路径，404 时再退回 POST 形式。
   */
  async onepanelCurrent() {
    try {
      const res = await this.onepanelRequest('/api/v2/dashboard/current/all/all');
      return (res && (res.data || res)) || {};
    } catch (err) {
      const res = await this.onepanelRequest('/api/v2/dashboard/current', {
        method: 'POST',
        body: { scope: 'basic' },
      });
      return (res && (res.data || res)) || {};
    }
  }

  // ------------------------------------------------ 统一操作
  /** 连接测试：返回面板类型、版本、系统信息摘要 */
  async test() {
    if (this.type === 'baota') {
      const info = await this.baotaPost('/system', { __query: { action: 'GetSystemTotal' } });
      return {
        type: 'baota',
        typeLabel: PANEL_TYPES.baota,
        panelVersion: String(info.version || ''),
        system: String(info.system || ''),
        cpuCores: Number(info.cpuNum) || 0,
        memTotal: Number(info.memTotal) || 0,
      };
    }
    try {
      const res = await this.onepanelRequest('/api/v2/dashboard/base/all/all');
      const base = (res && (res.data || res)) || {};
      return {
        type: 'onepanel',
        typeLabel: PANEL_TYPES.onepanel,
        panelVersion: String(base.panelVersion || ''),
        system: [base.platform || base.os, base.platformVersion].filter(Boolean).join(' '),
        cpuCores: numberOr(base.cpuCores, 0),
        memTotal: 0,
      };
    } catch (err) {
      // 更低版本可能没有该路由：退回基础信息接口，保证连接测试仍可用
      await this.onepanelRequest('/api/v2/dashboard/base/os');
      return {
        type: 'onepanel',
        typeLabel: PANEL_TYPES.onepanel,
        panelVersion: '',
        system: '',
        cpuCores: 0,
        memTotal: 0,
      };
    }
  }

  /** 概览：系统基础信息 + 磁盘 + 实时负载/流量（尽力而为，部分失败不阻断） */
  async overview() {
    if (this.type === 'baota') {
      const out = { type: 'baota', blocks: [], errors: [] };
      try {
        const total = await this.baotaPost('/system', { __query: { action: 'GetSystemTotal' } });
        out.os = String(total.system || '');
        out.panelVersion = String(total.version || '');
        out.uptime = String(total.time || '');
        out.cpu = { usage: Number(total.cpuRealUsed) || 0, cores: Number(total.cpuNum) || 0 };
        out.mem = {
          total: Number(total.memTotal) || 0,
          used: Number(total.memRealUsed) || 0,
          free: Number(total.memFree) || 0,
        };
      } catch (err) {
        out.errors.push(err.message);
      }
      try {
        const disks = await this.baotaPost('/system', { __query: { action: 'GetDiskInfo' } });
        out.disks = (Array.isArray(disks) ? disks : []).map((d) => ({
          path: String(d.path || ''),
          total: Array.isArray(d.size) ? String(d.size[0] || '') : '',
          used: Array.isArray(d.size) ? String(d.size[1] || '') : '',
          percent: Array.isArray(d.size) ? String(d.size[3] || '') : '',
        }));
      } catch (err) {
        out.errors.push(err.message);
      }
      try {
        const net = await this.baotaPost('/system', { __query: { action: 'GetNetWork' } });
        out.load = net.load
          ? { one: Number(net.load.one) || 0, five: Number(net.load.five) || 0, fifteen: Number(net.load.fifteen) || 0 }
          : null;
        out.net = { down: Number(net.down) || 0, up: Number(net.up) || 0 };
      } catch (err) {
        out.errors.push(err.message);
      }
      return out;
    }

    const out = { type: 'onepanel', blocks: [], errors: [] };
    let base = {};
    try {
      // 1Panel v2：/dashboard/base/:ioOption/:netOption 返回系统信息 + currentInfo（IO/网络与运行时长）
      const res = await this.onepanelRequest('/api/v2/dashboard/base/all/all');
      base = (res && (res.data || res)) || {};
      const osName = [base.platform || base.os, base.platformVersion].filter(Boolean).join(' ');
      out.os = osName || 'Linux';
      out.panelVersion = String(base.panelVersion || '');
      const cur = base.currentInfo || {};
      out.uptime = durationText(cur.uptime);
      // netBytesSent/Recv 是累计值，按两次轮询的差值换算成 KB/s
      const now = Date.now();
      const recv = numberOr(cur.netBytesRecv, 0);
      const sent = numberOr(cur.netBytesSent, 0);
      const prev = this.netSample;
      if (prev && now > prev.at && recv >= prev.recv && sent >= prev.sent) {
        const dt = (now - prev.at) / 1000;
        out.net = { down: (recv - prev.recv) / dt / 1024, up: (sent - prev.sent) / dt / 1024 };
      }
      this.netSample = { at: now, recv, sent };
    } catch (err) {
      out.errors.push(err.message);
      try {
        const res = await this.onepanelRequest('/api/v2/dashboard/base/os');
        const os = (res && (res.data || res)) || {};
        out.os = [os.platform || os.os, os.platformVersion].filter(Boolean).join(' ') || 'Linux';
      } catch {}
    }
    try {
      // CPU / 内存 / 负载 / 磁盘分区：正式版为 GET /dashboard/current/:ioOption/:netOption
      const cur = await this.onepanelCurrent();
      out.cpu = {
        usage: numberOr(cur.cpuUsedPercent, 0),
        cores: numberOr(cur.cpuTotal, 0) || numberOr(base.cpuCores, 0),
        name: String(base.cpuModelName || ''),
      };
      const total = numberOr(cur.memoryTotal, 0);
      const used = numberOr(cur.memoryUsed, 0);
      if (total) {
        out.mem = {
          total,
          used,
          free: numberOr(cur.memoryAvailable, 0),
          percent: numberOr(cur.memoryUsedPercent, 0),
        };
      }
      if (cur.load1 !== undefined) {
        out.load = {
          one: numberOr(cur.load1, 0),
          five: numberOr(cur.load5, 0),
          fifteen: numberOr(cur.load15, 0),
        };
      }
      if (!out.uptime && cur.uptime) out.uptime = durationText(cur.uptime);
      if (Array.isArray(cur.diskData)) {
        out.disks = cur.diskData.map((d) => ({
          path: String(d.path || ''),
          total: sizeText(d.total),
          used: sizeText(d.used),
          percent: numberOr(d.usedPercent, 0).toFixed(1) + '%',
        }));
      }
    } catch (err) {
      out.errors.push(err.message);
    }
    return out;
  }

  /** 网站列表（归一：name/status/path） */
  async sites() {
    if (this.type === 'baota') {
      const res = await this.baotaPost('/data', {
        __query: { action: 'getData', table: 'sites' },
        p: 1,
        limit: 200,
        type: -1,
        order: 'id desc',
      });
      const rows = (res && Array.isArray(res.data) ? res.data : []) || [];
      return rows.map((r) => ({
        id: r.id,
        name: String(r.name || r.domain || ''),
        status: String(r.status) === '1' ? 'running' : 'stopped',
        path: String(r.path || ''),
        remark: String(r.ps || ''),
        created: String(r.addtime || ''),
      }));
    }
    // 1Panel v2 的 search 接口要求 orderBy / order 必填；primary_domain 在各版本中都合法
    const res = await this.onepanelRequest('/api/v2/websites/search', {
      method: 'POST',
      body: { page: 1, pageSize: 200, orderBy: 'primary_domain', order: 'null' },
    });
    const rows = pageRows(res);
    return rows.map((r) => ({
      id: r.id,
      name: String(r.primaryDomain || r.domain || r.alias || ''),
      status: /running/i.test(String(r.status || '')) ? 'running' : 'stopped',
      path: String(r.sitePath || r.path || r.websitePath || ''),
      remark: String(r.remark || ''),
      created: String(r.createdAt || ''),
    }));
  }

  /** 数据库列表 */
  async databases() {
    if (this.type === 'baota') {
      const res = await this.baotaPost('/data', {
        __query: { action: 'getData', table: 'databases' },
        p: 1,
        limit: 200,
        order: 'id desc',
      });
      const rows = (res && Array.isArray(res.data) ? res.data : []) || [];
      return rows.map((r) => ({
        id: r.id,
        name: String(r.name || ''),
        username: String(r.username || ''),
        remark: String(r.ps || ''),
        size: r.size === undefined ? '' : String(r.size),
      }));
    }
    const res = await this.onepanelRequest('/api/v2/databases/db/list/mysql');
    const rows = pageRows(res);
    return rows.map((r) => ({
      id: r.id,
      name: String(r.database || r.name || ''),
      username: String(r.username || r.from || ''),
      remark: String(r.remark || ''),
      size: r.size === undefined ? '' : String(r.size),
    }));
  }

  /** 容器列表（仅 1Panel） */
  async containers() {
    if (this.type !== 'onepanel') throw new Error('宝塔面板未提供容器接口');
    const res = await this.onepanelRequest('/api/v2/containers/search', {
      method: 'POST',
      // state / orderBy / order 都是必填；orderBy 用 name——正式版（name createdAt state）
      // 与开发版（name state created_at）都接受
      body: { page: 1, pageSize: 200, state: 'all', orderBy: 'name', order: 'null' },
    });
    const rows = pageRows(res);
    return rows.map((r) => ({
      id: String(r.containerId || r.containerID || r.Id || r.ID || r.id || ''),
      name: String(r.name || firstContainerName(r.Names) || firstContainerName(r.names) || ''),
      image: String(r.imageName || r.Image || (Array.isArray(r.image) ? r.image.join(', ') : r.image) || ''),
      state: String(r.state || r.State || ''),
      created: String(r.createTime || r.Created || r.createdAt || r.created || ''),
    }));
  }

  // ------------------------------------------------ 写操作
  /** 网站启动 / 停止 */
  async siteOperate(site, op) {
    const s = site || {};
    if (this.type === 'baota') {
      return this.baotaPost('/site', {
        __query: { action: op === 'start' ? 'SiteStart' : 'SiteStop' },
        id: s.id,
        name: s.name,
      });
    }
    return this.onepanelRequest('/api/v2/websites/operate', {
      method: 'POST',
      body: { id: Number(s.id), operate: op === 'start' ? 'start' : 'stop' },
    });
  }

  /** 删除网站 */
  async siteDelete(site) {
    const s = site || {};
    if (this.type === 'baota') {
      return this.baotaPost('/site', { __query: { action: 'DeleteSite' }, id: s.id, webname: s.name });
    }
    return this.onepanelRequest('/api/v2/websites/del', {
      method: 'POST',
      body: { id: Number(s.id), deleteApp: false, deleteBackup: false, forceDelete: false },
    });
  }

  /** 立即备份网站（宝塔） */
  async siteBackup(site) {
    if (this.type !== 'baota') throw new Error('1Panel 请在面板内创建网站备份');
    const r = await this.baotaPost('/site', { __query: { action: 'ToBackup' }, id: (site || {}).id });
    if (r && r.status === false) throw new Error(r.msg || '备份失败');
    return r;
  }

  /** 可选 PHP 版本（宝塔建站用） */
  async phpVersions() {
    if (this.type !== 'baota') return [];
    const r = await this.baotaPost('/site', { __query: { action: 'GetPHPVersion' } });
    return Array.isArray(r) ? r : [];
  }

  /** 创建网站（宝塔）：data = { domain, port, path, version, ps } */
  async siteCreate(data) {
    const d = data || {};
    const domain = String(d.domain || '').trim();
    if (!domain) throw new Error('请填写域名');
    if (this.type !== 'baota') throw new Error('1Panel 建站请在面板内完成，当前仅支持宝塔创建');
    const pathName = String(d.path || '').trim() || '/www/wwwroot/' + domain.replace(/[^a-zA-Z0-9.\-_]/g, '_');
    const r = await this.baotaPost('/site', {
      __query: { action: 'AddSite' },
      webname: { domain, domainlist: [domain], count: 1 },
      path: pathName,
      type_id: 0,
      type: 'PHP',
      version: String(d.version || '81'),
      port: Number(d.port) || 80,
      ps: String(d.ps || ''),
      ftp: false,
      sql: false,
    });
    if (r && (r.siteStatus === false || r.status === false)) throw new Error(r.msg || '创建网站失败');
    return { ...r, path: pathName };
  }

  /** 容器操作（1Panel）：params = { names: [], operation: start|stop|restart|remove } */
  async containerOp(params) {
    if (this.type !== 'onepanel') throw new Error('宝塔未提供容器接口');
    const names = Array.isArray(params && params.names) ? params.names.filter(Boolean) : [];
    if (!names.length) throw new Error('缺少容器名称');
    const operation = String((params && params.operation) || '');
    if (!['start', 'stop', 'restart', 'remove'].includes(operation)) throw new Error('不支持的容器操作：' + operation);
    return this.onepanelRequest('/api/v2/containers/operate', {
      method: 'POST',
      body: { names, operation },
    });
  }

  /** 通用动作分发 */
  async call(action, params) {
    switch (action) {
      case 'test':
        return this.test();
      case 'overview':
        return this.overview();
      case 'sites':
        return this.sites();
      case 'databases':
        return this.databases();
      case 'containers':
        return this.containers();
      case 'site.start':
        return this.siteOperate(params, 'start');
      case 'site.stop':
        return this.siteOperate(params, 'stop');
      case 'site.delete':
        return this.siteDelete(params);
      case 'site.backup':
        return this.siteBackup(params);
      case 'site.create':
        return this.siteCreate(params);
      case 'php.versions':
        return this.phpVersions();
      case 'container.op':
        return this.containerOp(params);
      default:
        throw new Error('未知的面板操作：' + action);
    }
  }
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 1Panel v2 的列表接口统一返回 { total, items }，同时兼容旧版直接返回数组 / list 字段 */
function pageRows(res) {
  const data = (res && (res.data || res)) || {};
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.items)) return data.items;
  if (Array.isArray(data.list)) return data.list;
  return [];
}

function firstContainerName(names) {
  if (!Array.isArray(names) || !names.length) return '';
  return String(names[0] || '').replace(/^\//, '');
}

/** 字节数转可读体积（磁盘分区展示用） */
function sizeText(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = Number(bytes) || 0;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return (value >= 100 ? Math.round(value) : value.toFixed(1)) + ' ' + units[index];
}

/** 运行时长（秒 → "3 天 4 小时"） */
function durationText(seconds) {
  const total = Number(seconds) || 0;
  if (!total) return '';
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return days + ' 天 ' + hours + ' 小时';
  if (hours) return hours + ' 小时 ' + minutes + ' 分钟';
  return minutes + ' 分钟';
}

module.exports = { PanelClient, PANEL_TYPES };
