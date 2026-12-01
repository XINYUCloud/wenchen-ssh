'use strict';

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const { safeStorage } = require('electron');
const { CLOUD_API_VERSION, CLOUD_KEY_CHECK_LABEL } = require('./constants');
const { readJson, writeJsonAtomic } = require('./util');

const SESSION_FORMAT = 'wenchen-ssh-cloud-session';
const SYNC_KEYS = ['hosts', 'groups', 'snippets', 'tunnels', 'panels', 'ftpServers'];
/** 每个账号的云端空间配额：1 MB（加密备份的存储占用） */
const CLOUD_QUOTA_BYTES = 1024 * 1024;

/**
 * 云端保险库客户端。
 * 加密密钥 = HKDF-SHA256(账户标识, 服务端下发的 per-user salt)，登录后自动派生，
 * 不再要求用户记住额外口令；服务端只保存密文与 key_check（HMAC）。
 */
class CloudClient {
  constructor({ dir, oauth, xgorb, settings, vault, onEvent }) {
    this.dir = dir;
    this.file = path.join(dir, 'cloud-session.json');
    this.oauth = oauth;
    this.xgorb = xgorb;
    this.settings = settings;
    this.vault = vault;
    this.onEvent = onEvent || (() => {});
    this.session = null;
    this.key = null;
    this.autoTimer = null;
    this.syncing = false;
  }

  /** 当前登录的账号提供方：文谶与 X-GORB 互斥，最多只有一个 */
  provider() {
    if (this.oauth && this.oauth.loggedIn()) return 'wenchen';
    if (this.xgorb && this.xgorb.loggedIn()) return 'xgorb';
    return null;
  }

  providerLabel() {
    const provider = this.provider();
    if (provider === 'xgorb') return 'X-GORB Account';
    if (provider === 'wenchen') return '文谶账号';
    return '';
  }

  loggedIn() {
    return Boolean(this.provider());
  }

  currentUser() {
    const provider = this.provider();
    if (provider === 'xgorb') return this.xgorb.user();
    if (provider === 'wenchen') return this.oauth.user();
    return null;
  }

  async accessToken() {
    const provider = this.provider();
    if (provider === 'xgorb') return this.xgorb.ensureAccessToken();
    if (provider === 'wenchen') return this.oauth.ensureAccessToken();
    throw new Error('请先登录文谶账号或 X-GORB Account 后再使用云端同步');
  }

  async load() {
    const raw = await readJson(this.file, null);
    if (!raw || raw.format !== SESSION_FORMAT || !raw.payload) return;
    try {
      if (!safeStorage.isEncryptionAvailable()) return;
      const json = safeStorage.decryptString(Buffer.from(raw.payload, 'base64'));
      this.session = JSON.parse(json);
    } catch {
      this.session = null;
    }
  }

  async saveSession() {
    if (!this.session) {
      await fsp.rm(this.file, { force: true }).catch(() => {});
      return;
    }
    if (!safeStorage.isEncryptionAvailable()) return;
    const payload = safeStorage.encryptString(JSON.stringify(this.session)).toString('base64');
    await writeJsonAtomic(this.file, { format: SESSION_FORMAT, v: 1, payload });
  }

  baseUrl() {
    const raw = String(this.settings.get('cloud.baseUrl', '') || '').trim().replace(/\/+$/, '');
    if (!raw) return '';
    if (!/^https?:\/\//i.test(raw)) return '';
    if (/^http:\/\//i.test(raw) && !/^http:\/\/(127\.0\.0\.1|localhost)/i.test(raw)) {
      // 生产环境必须 HTTPS，避免会话令牌在明文链路传输
      return '';
    }
    return raw;
  }

  async request(endpoint, { method = 'GET', body, sessionToken } = {}) {
    const base = this.baseUrl();
    if (!base) throw new Error('尚未配置云端地址（设置 → 云端同步）');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const headers = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
      const res = await fetch(`${base}${endpoint}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let json;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        throw new Error(`云端返回异常（HTTP ${res.status}）`);
      }
      json.__httpStatus = res.status;
      return json;
    } catch (err) {
      if (err.name === 'AbortError') throw new Error('连接云端超时');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async authenticate(force = false) {
    const provider = this.provider();
    if (!provider) throw new Error('请先登录文谶账号或 X-GORB Account 后再使用云端同步');
    if (!this.baseUrl()) throw new Error('尚未配置云端地址（设置 → 云端同步）');
    if (
      !force &&
      this.session &&
      this.session.provider === provider &&
      this.session.session_token &&
      this.session.expires_at > Date.now() + 60000
    ) {
      return this.session;
    }
    const accessToken = await this.accessToken();
    const res = await this.request('/api/auth.php', {
      method: 'POST',
      body: { access_token: accessToken, provider },
    });
    if (!res.ok) throw new Error(res.msg || '云端登录失败');
    this.session = {
      provider,
      session_token: res.session_token,
      expires_at: Date.now() + (Number(res.expires_in) || 43200) * 1000,
      salt: res.vault_salt,
      user: res.user,
      version: res.vault ? res.vault.version : 0,
      keyCheck: res.vault ? res.vault.key_check || '' : '',
      hasVault: Boolean(res.has_vault),
    };
    await this.saveSession();
    return this.session;
  }

  async sessionToken() {
    const session = await this.authenticate(false);
    return session.session_token;
  }

  async authedRequest(endpoint, options = {}) {
    let token = await this.sessionToken();
    let res = await this.request(endpoint, { ...options, sessionToken: token });
    if (res.__httpStatus === 401) {
      await this.authenticate(true);
      token = this.session.session_token;
      res = await this.request(endpoint, { ...options, sessionToken: token });
    }
    return res;
  }

  async health() {
    const base = this.baseUrl();
    if (!base) throw new Error('尚未配置云端地址');
    const res = await this.request('/api/health.php');
    if (!res.ok) throw new Error(res.msg || '云端不可用');
    return res;
  }

  calcKeyCheck(key) {
    return crypto.createHmac('sha256', key).update(CLOUD_KEY_CHECK_LABEL).digest('hex');
  }

  /**
   * 登录后自动派生密钥：HKDF(账户标识, vault_salt)。
   * 同一账号在任意设备上派生出同一密钥，因此无需输入任何口令。
   */
  async ensureKey() {
    const session = await this.authenticate(false);
    if (!session.salt) throw new Error('云端未返回密钥盐值，请重新登录');
    if (this.key) return this.keyCheck;
    const user = session.user || {};
    const ikm = String(user.sub || user.id || user.email || '');
    if (!ikm) throw new Error('云端未返回账号标识，请重新登录');
    const salt = Buffer.from(String(session.salt), 'base64');
    const key = Buffer.from(
      crypto.hkdfSync('sha256', Buffer.from(ikm, 'utf8'), salt, Buffer.from(CLOUD_KEY_CHECK_LABEL, 'utf8'), 32)
    );
    this.key = key;
    this.keyCheck = this.calcKeyCheck(key);
    return this.keyCheck;
  }

  /** 云端是否由旧版口令加密（key_check 与服务端记录不一致） */
  async keyMatchesRemote() {
    const session = await this.authenticate(false);
    if (!session.keyCheck) return true;
    await this.ensureKey();
    const a = Buffer.from(this.keyCheck, 'hex');
    const b = Buffer.from(String(session.keyCheck), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  lock() {
    if (this.key) this.key.fill(0);
    this.key = null;
    this.keyCheck = '';
  }

  isUnlocked() {
    return Boolean(this.key);
  }

  async getRemoteMeta() {
    const res = await this.authedRequest('/api/vault.php', { method: 'GET' });
    if (!res.ok) throw new Error(res.msg || '读取云端数据失败');
    return res;
  }

  encryptSnapshot(snapshot) {
    if (!this.key) throw new Error('云端尚未就绪，请重新登录');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(CLOUD_API_VERSION));
    const ct = Buffer.concat([cipher.update(JSON.stringify(snapshot), 'utf8'), cipher.final()]);
    return {
      payload: ct.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      key_check: this.keyCheck,
    };
  }

  /** 配额检查：加密备份超过 1 MB 时停止同步（配额不足/已满） */
  assertQuota(payloadB64) {
    const used = Buffer.byteLength(String(payloadB64 || ''), 'utf8');
    if (used > CLOUD_QUOTA_BYTES) {
      const err = new Error(
        '云端空间配额不足（1 MB，当前占用约 ' + Math.round((used / 1024 / 1024) * 100) / 100 + ' MB），已停止本次同步；请在「云端数据」中删除部分数据或减少备份类别'
      );
      err.quota = true;
      throw err;
    }
    return used;
  }

  /** 当前云端备份的存储占用与配额 */
  async quota() {
    await this.authenticate(false);
    const remote = await this.getRemoteMeta();
    const used = Buffer.byteLength(String(remote.payload || ''), 'utf8');
    return { used, quota: CLOUD_QUOTA_BYTES, version: remote.version || 0 };
  }

  decryptSnapshot(remote) {
    if (!this.key) throw new Error('云端尚未就绪，请重新登录');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(remote.iv, 'base64'));
    decipher.setAAD(Buffer.from(CLOUD_API_VERSION));
    decipher.setAuthTag(Buffer.from(remote.tag, 'base64'));
    let out;
    try {
      out = Buffer.concat([decipher.update(Buffer.from(remote.payload, 'base64')), decipher.final()]);
    } catch {
      throw new Error('云端备份由旧版口令加密，无法直接解密；请用「加密上传」以当前账号覆盖云端');
    }
    return JSON.parse(out.toString('utf8'));
  }

  /** 归一化同步类别；未指定或为空表示全部 */
  normalizeScope(scope) {
    if (!Array.isArray(scope) || !scope.length) return SYNC_KEYS.slice();
    const picked = SYNC_KEYS.filter((key) => scope.includes(key));
    return picked.length ? picked : SYNC_KEYS.slice();
  }

  buildSnapshot(scope) {
    const keys = this.normalizeScope(scope);
    const snap = this.vault.exportSnapshot(keys);
    const out = { schema: 1, client: 'wenchen-ssh', savedAt: new Date().toISOString() };
    for (const key of keys) out[key] = snap[key];
    return out;
  }

  async push(scope) {
    if (this.syncing) throw new Error('云端同步正在进行中');
    this.syncing = true;
    try {
      await this.authenticate(false);
      await this.ensureKey();
      const keys = this.normalizeScope(scope);
      const remote = await this.getRemoteMeta();
      const baseVersion = remote.version || 0;
      let snapshot = this.buildSnapshot(keys);
      // 仅备份部分类别时，保留云端已有的其他类别，避免被清空
      if (keys.length < SYNC_KEYS.length && remote.payload) {
        try {
          const previous = this.decryptSnapshot(remote);
          for (const key of keys) previous[key] = snapshot[key];
          previous.savedAt = snapshot.savedAt;
          snapshot = previous;
        } catch {}
      }
      const box = this.encryptSnapshot(snapshot);
      this.assertQuota(box.payload);
      const res = await this.authedRequest('/api/vault.php', {
        method: 'PUT',
        body: { ...box, base_version: baseVersion },
      });
      if (!res.ok) {
        const err = new Error(res.msg || '上传云端失败');
        err.conflict = Boolean(res.conflict);
        err.remoteVersion = res.version;
        throw err;
      }
      this.session.version = res.version;
      await this.saveSession();
      const at = new Date().toISOString();
      await this.settings.set({ cloud: { lastSyncAt: at } });
      this.onEvent({ type: 'cloud', status: 'pushed', version: res.version, at });
      return { version: res.version, updatedAt: res.updated_at, counts: this.counts(snapshot), scope: keys };
    } finally {
      this.syncing = false;
    }
  }

  async pull(mode = 'merge', scope) {
    if (this.syncing) throw new Error('云端同步正在进行中');
    this.syncing = true;
    try {
      await this.authenticate(false);
      await this.ensureKey();
      const keys = this.normalizeScope(scope);
      const remote = await this.getRemoteMeta();
      if (!remote.payload) throw new Error('云端暂无备份数据');
      const snapshot = this.decryptSnapshot(remote);
      if (mode === 'replace') await this.vault.replaceFromCloud(snapshot, keys);
      else await this.vault.mergeFromCloud(snapshot, keys);
      // 云端备份里是否真的存在该类别（早期备份可能不含新类别）
      const present = {};
      for (const key of keys) present[key] = Array.isArray(snapshot[key]);
      const at = new Date().toISOString();
      await this.settings.set({ cloud: { lastSyncAt: at } });
      this.onEvent({ type: 'cloud', status: 'pulled', mode, at });
      return { mode, version: remote.version, counts: this.counts(snapshot, keys), scope: keys, present, savedAt: snapshot.savedAt || '' };
    } finally {
      this.syncing = false;
    }
  }

  counts(snapshot, scope) {
    const out = {};
    for (const key of this.normalizeScope(scope)) {
      out[key] = Array.isArray(snapshot[key]) ? snapshot[key].length : 0;
    }
    return out;
  }

  /** 查看云端备份内容：返回脱敏摘要（仅名称等展示字段，不含凭据） */
  async inspectRemote() {
    await this.authenticate(false);
    await this.ensureKey();
    const remote = await this.getRemoteMeta();
    if (!remote.payload) return { empty: true, version: remote.version || 0, savedAt: '', categories: [] };
    const snapshot = this.decryptSnapshot(remote);
    const briefs = {
      hosts: (h) => ({
        id: h.id,
        name: h.name || h.host || '',
        detail: String(h.username || '') + (h.host ? '@' + h.host + (h.port ? ':' + h.port : '') : ''),
      }),
      groups: (g) => ({ id: g.id, name: g.name || '', detail: '' }),
      snippets: (s) => ({ id: s.id, name: s.name || s.title || '', detail: '' }),
      tunnels: (t) => ({ id: t.id, name: t.name || '', detail: t.lport || t.localPort ? '本地端口 ' + (t.lport || t.localPort) : '' }),
      panels: (p) => ({
        id: p.id,
        name: p.name || '',
        detail: (p.type === 'onepanel' ? '1Panel' : '宝塔') + (p.host ? ' ' + p.host + ':' + (p.port || '') : ''),
      }),
      ftpServers: (f) => ({
        id: f.id,
        name: f.name || f.host || '',
        detail: String(f.user || '') + (f.host ? '@' + f.host + (f.port ? ':' + f.port : '') : ''),
      }),
    };
    const categories = SYNC_KEYS.map((key) => {
      const rows = Array.isArray(snapshot[key]) ? snapshot[key] : [];
      const brief = briefs[key];
      return {
        key,
        count: rows.length,
        items: brief ? rows.slice(0, 60).map(brief) : [],
      };
    });
    return { empty: false, version: remote.version || 0, savedAt: snapshot.savedAt || '', categories };
  }

  /** 把快照加密写回云端，返回新版本号（冲突时抛 err.conflict） */
  async putSnapshot(snapshot, baseVersion) {
    const box = this.encryptSnapshot(snapshot);
    this.assertQuota(box.payload);
    const res = await this.authedRequest('/api/vault.php', {
      method: 'PUT',
      body: { ...box, base_version: baseVersion || 0 },
    });
    if (!res.ok) {
      const err = new Error(res.msg || '写入云端失败');
      err.conflict = Boolean(res.conflict);
      throw err;
    }
    this.session.version = res.version;
    await this.saveSession();
    const at = new Date().toISOString();
    await this.settings.set({ cloud: { lastSyncAt: at } });
    this.onEvent({ type: 'cloud', status: 'pushed', version: res.version, at });
    return res.version;
  }

  /** 从云端备份中删除所选类别的数据，其余类别保留 */
  async removeCategories(scope) {
    if (this.syncing) throw new Error('云端同步正在进行中');
    this.syncing = true;
    try {
      await this.authenticate(false);
      await this.ensureKey();
      const keys =
        Array.isArray(scope) && scope.length
          ? SYNC_KEYS.filter((k) => scope.includes(k))
          : SYNC_KEYS.slice();
      if (!keys.length) throw new Error('请选择要删除的数据类别');
      const remote = await this.getRemoteMeta();
      if (!remote.payload) throw new Error('云端暂无备份数据');
      const snapshot = this.decryptSnapshot(remote);
      let count = 0;
      for (const key of keys) {
        if (Array.isArray(snapshot[key])) count += snapshot[key].length;
        snapshot[key] = [];
      }
      const version = await this.putSnapshot(snapshot, remote.version || 0);
      return { removed: keys, count, version };
    } finally {
      this.syncing = false;
    }
  }

  /** 按条目 id 删除云端备份中的勾选数据：{ hosts:[id], panels:[id], ... } */
  async removeItems(itemMap) {
    if (this.syncing) throw new Error('云端同步正在进行中');
    this.syncing = true;
    try {
      await this.authenticate(false);
      await this.ensureKey();
      let total = 0;
      for (const key of SYNC_KEYS) {
        const ids = itemMap && Array.isArray(itemMap[key]) ? itemMap[key] : [];
        if (ids.length) total += ids.length;
      }
      if (!total) throw new Error('请先勾选要删除的数据');
      const remote = await this.getRemoteMeta();
      if (!remote.payload) throw new Error('云端暂无备份数据');
      const snapshot = this.decryptSnapshot(remote);
      let removed = 0;
      for (const key of SYNC_KEYS) {
        const ids = itemMap && Array.isArray(itemMap[key]) ? itemMap[key] : [];
        if (!ids.length) continue;
        const rows = Array.isArray(snapshot[key]) ? snapshot[key] : [];
        const idSet = new Set(ids.map(String));
        const kept = rows.filter((r) => !r || !idSet.has(String(r.id)));
        removed += rows.length - kept.length;
        snapshot[key] = kept;
      }
      if (!removed) throw new Error('未找到要删除的数据（可能已在其他设备删除）');
      const version = await this.putSnapshot(snapshot, remote.version || 0);
      return { count: removed, version };
    } finally {
      this.syncing = false;
    }
  }

  scheduleAutoPush() {
    if (!this.settings.get('cloud.autoSync', false)) return;
    if (!this.provider()) return;
    if (this.autoTimer) clearTimeout(this.autoTimer);
    this.autoTimer = setTimeout(async () => {
      this.autoTimer = null;
      try {
        await this.push(this.settings.get('cloud.autoSyncScope'));
      } catch (err) {
        this.onEvent({ type: 'cloud', status: 'error', message: err.message });
      }
    }, 4000);
  }

  async status() {
    let baseUrl = '';
    try {
      baseUrl = this.baseUrl();
    } catch {
      baseUrl = '';
    }
    const provider = this.provider();
    const session = baseUrl && provider ? await this.authenticate(false).catch(() => null) : null;
    if (session) await this.ensureKey().catch(() => {});
    return {
      baseUrl,
      provider,
      providerLabel: this.providerLabel(),
      loggedIn: Boolean(provider),
      user: session ? session.user : this.currentUser(),
      hasSession: Boolean(session),
      unlocked: this.isUnlocked(),
      hasVault: session ? Boolean(session.hasVault) : false,
      version: session ? session.version : 0,
      autoSync: this.settings.get('cloud.autoSync', false),
      autoSyncScope: this.normalizeScope(this.settings.get('cloud.autoSyncScope')),
      lastSyncAt: this.settings.get('cloud.lastSyncAt', ''),
    };
  }

  async signOut() {
    this.lock();
    this.session = null;
    await this.saveSession();
  }

  dispose() {
    if (this.autoTimer) clearTimeout(this.autoTimer);
    this.autoTimer = null;
    this.lock();
  }
}

module.exports = { CloudClient };
