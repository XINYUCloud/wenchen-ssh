'use strict';

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const { safeStorage } = require('electron');
const { VAULT_FORMAT } = require('./constants');
const { readJson, randomId, clone, createMutex } = require('./util');

const SCRYPT_OPTS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SYNC_KEYS = ['hosts', 'groups', 'snippets', 'tunnels', 'panels', 'ftpServers'];

/** 归一化云端同步类别；未指定时表示全部 */
function syncKeys(scope) {
  if (!Array.isArray(scope) || !scope.length) return SYNC_KEYS;
  const picked = SYNC_KEYS.filter((key) => scope.includes(key));
  return picked.length ? picked : SYNC_KEYS;
}

function deriveKey(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, 32, SCRYPT_OPTS, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

function emptyData() {
  return {
    version: 1,
    hosts: [],
    groups: [],
    snippets: [],
    history: [],
    tunnels: [],
    panels: [],
    ftpServers: [],
    keys: [],
    meta: { createdAt: new Date().toISOString() },
  };
}

function normalizeData(input) {
  const data = emptyData();
  if (!input || typeof input !== 'object') return data;
  const arr = (v) => (Array.isArray(v) ? v : []);
  data.hosts = arr(input.hosts).filter((h) => h && typeof h === 'object');
  data.groups = arr(input.groups).filter((g) => g && typeof g === 'object');
  data.snippets = arr(input.snippets).filter((s) => s && typeof s === 'object');
  data.history = arr(input.history).filter((h) => h && typeof h === 'object').slice(-800);
  data.tunnels = arr(input.tunnels).filter((t) => t && typeof t === 'object');
  data.panels = arr(input.panels).filter((p) => p && typeof p === 'object');
  data.ftpServers = arr(input.ftpServers).filter((s) => s && typeof s === 'object');
  data.keys = arr(input.keys).filter((k) => k && typeof k === 'object');
  data.meta = input.meta && typeof input.meta === 'object' ? input.meta : data.meta;
  data.meta.updatedAt = new Date().toISOString();
  return data;
}

function encryptJson(key, payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ct.toString('base64'),
  };
}

function decryptJson(key, box) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  const out = Buffer.concat([decipher.update(Buffer.from(box.ciphertext, 'base64')), decipher.final()]);
  return JSON.parse(out.toString('utf8'));
}

/**
 * 本地保险库。
 * - 默认模式 dpapi：随机 32 字节密钥由 Electron safeStorage（Windows DPAPI）包裹，落盘只有密文。
 * - 主密码模式 master：密钥由 scrypt(主密码, salt) 派生，启动时需要解锁。
 * 两种情况主机密码、私钥都只以 AES-256-GCM 密文形式写入磁盘。
 */
class Vault {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'vault.json');
    this.keyFile = path.join(dir, 'vault.key');
    this.key = null;
    this.data = null;
    this.mode = 'dpapi';
    this.salt = crypto.randomBytes(16);
    this.locked = false;
    this.insecureKey = false;
    this.write = createMutex();
    this.ready = false;
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    const meta = await readJson(this.file, null);

    if (!meta || meta.format !== VAULT_FORMAT) {
      this.mode = 'dpapi';
      this.key = crypto.randomBytes(32);
      this.data = emptyData();
      await this.saveWrappedKey();
      await this.persist();
      this.ready = true;
      return;
    }

    this.mode = meta.kdf && meta.kdf.mode === 'master' ? 'master' : 'dpapi';
    this.salt = meta.kdf && meta.kdf.salt ? Buffer.from(meta.kdf.salt, 'base64') : crypto.randomBytes(16);

    if (this.mode === 'master') {
      this.locked = true;
      this.data = null;
      this.ready = true;
      return;
    }

    const key = await this.loadWrappedKey();
    if (!key) {
      this.locked = true;
      this.ready = true;
      return;
    }
    try {
      this.data = normalizeData(decryptJson(key, meta));
      this.key = key;
      this.locked = false;
      this.ready = true;
    } catch (err) {
      this.key = null;
      this.data = null;
      this.locked = true;
      this.ready = true;
      throw new Error('本地保险库解密失败，密钥可能已失效');
    }
  }

  async saveWrappedKey() {
    const keyHex = this.key.toString('hex');
    let stored;
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      stored = safeStorage.encryptString(keyHex).toString('base64');
      this.insecureKey = false;
    } else {
      // 极端降级：系统凭据保护不可用时仍保留文件权限限制，并在界面提示
      stored = `raw:${keyHex}`;
      this.insecureKey = true;
    }
    await fsp.writeFile(this.keyFile, stored, { mode: 0o600 });
  }

  async loadWrappedKey() {
    let stored;
    try {
      stored = await fsp.readFile(this.keyFile, 'utf8');
    } catch {
      return null;
    }
    stored = stored.trim();
    if (!stored) return null;
    try {
      if (stored.startsWith('raw:')) {
        this.insecureKey = true;
        return Buffer.from(stored.slice(4), 'hex');
      }
      if (!safeStorage || !safeStorage.isEncryptionAvailable()) return null;
      const hex = safeStorage.decryptString(Buffer.from(stored, 'base64'));
      return Buffer.from(hex, 'hex');
    } catch {
      return null;
    }
  }

  async persist() {
    return this.write(async () => {
      if (this.locked || !this.key || !this.data) throw new Error('保险库已锁定');
      const box = encryptJson(this.key, this.data);
      const meta = {
        format: VAULT_FORMAT,
        version: 1,
        kdf: {
          mode: this.mode,
          salt: this.salt.toString('base64'),
          N: SCRYPT_OPTS.N,
          r: SCRYPT_OPTS.r,
          p: SCRYPT_OPTS.p,
        },
        iv: box.iv,
        tag: box.tag,
        ciphertext: box.ciphertext,
        updatedAt: new Date().toISOString(),
      };
      const tmp = `${this.file}.${Date.now()}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(meta), { mode: 0o600 });
      await fsp.rename(tmp, this.file);
    });
  }

  /** 串行化修改并立即持久化 */
  async mutate(fn) {
    if (this.locked || !this.data) throw new Error('保险库已锁定，请先解锁');
    const result = fn(this.data);
    this.data.meta.updatedAt = new Date().toISOString();
    await this.persist();
    return result;
  }

  getData() {
    return this.data;
  }

  status() {
    return {
      ready: this.ready,
      locked: this.locked,
      mode: this.mode,
      hasMasterPassword: this.mode === 'master',
      insecureKey: this.insecureKey,
      counts: this.data
        ? {
            hosts: this.data.hosts.length,
            groups: this.data.groups.length,
            snippets: this.data.snippets.length,
            tunnels: this.data.tunnels.length,
            panels: this.data.panels.length,
            ftpServers: (this.data.ftpServers || []).length,
          }
        : null,
    };
  }

  async unlock(password) {
    if (this.mode !== 'master') {
      if (!this.data) await this.init();
      return this.status();
    }
    const key = await deriveKey(password, this.salt);
    const meta = await readJson(this.file, null);
    if (!meta) throw new Error('保险库文件不存在');
    let data;
    try {
      data = decryptJson(key, meta);
    } catch {
      key.fill(0);
      throw new Error('主密码错误');
    }
    this.key = key;
    this.data = normalizeData(data);
    this.locked = false;
    return this.status();
  }

  async setMasterPassword(password) {
    const pw = String(password || '');
    if (pw.length < 6) throw new Error('主密码至少 6 位');
    if (this.locked || !this.data) throw new Error('保险库已锁定');
    const salt = crypto.randomBytes(16);
    const key = await deriveKey(pw, salt);
    const box = encryptJson(key, this.data);
    this.key.fill(0);
    this.key = key;
    this.mode = 'master';
    this.salt = salt;
    const meta = {
      format: VAULT_FORMAT,
      version: 1,
      kdf: { mode: 'master', salt: salt.toString('base64'), N: SCRYPT_OPTS.N, r: SCRYPT_OPTS.r, p: SCRYPT_OPTS.p },
      iv: box.iv,
      tag: box.tag,
      ciphertext: box.ciphertext,
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${this.file}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(meta), { mode: 0o600 });
    await fsp.rename(tmp, this.file);
    await fsp.rm(this.keyFile, { force: true });
    return this.status();
  }

  async removeMasterPassword() {
    if (this.locked || !this.data) throw new Error('请先解锁保险库');
    this.mode = 'dpapi';
    this.key.fill(0);
    this.key = crypto.randomBytes(32);
    this.salt = crypto.randomBytes(16);
    await this.saveWrappedKey();
    await this.persist();
    return this.status();
  }

  lock() {
    if (this.mode !== 'master') return this.status();
    if (this.key) this.key.fill(0);
    this.key = null;
    this.data = null;
    this.locked = true;
    return this.status();
  }

  /** 导出时使用，包含明文（调用方必须自行加密后再落盘）。scope 可限定类别 */
  exportSnapshot(scope) {
    if (this.locked || !this.data) throw new Error('保险库已锁定');
    const out = { meta: { exportedAt: new Date().toISOString(), app: 'wenchen-ssh' } };
    for (const key of syncKeys(scope)) out[key] = clone(this.data[key]);
    return out;
  }

  /** 云端拉取后替换本地（scope 内类别） */
  async replaceFromCloud(snapshot, scope) {
    if (this.locked || !this.data) throw new Error('保险库已锁定');
    for (const key of syncKeys(scope)) {
      // 云端旧备份中不存在该类别时保留本地（如早期版本备份不含面板），避免被清空
      if (!snapshot || snapshot[key] === undefined) continue;
      this.data[key] = normalizeData({ [key]: snapshot[key] })[key];
    }
    this.data.meta.lastCloudPullAt = new Date().toISOString();
    await this.persist();
  }

  /** 云端合并：按 id 去重，updatedAt 较新的一方胜出（scope 内类别） */
  async mergeFromCloud(snapshot, scope) {
    if (this.locked || !this.data) throw new Error('保险库已锁定');
    const mergeList = (local, remote, key) => {
      if (!syncKeys(scope).includes(key)) return local;
      const map = new Map(local.map((item) => [item.id, item]));
      for (const item of remote || []) {
        if (!item || !item.id) continue;
        const cur = map.get(item.id);
        if (!cur) {
          map.set(item.id, item);
        } else {
          const a = Date.parse(cur.updatedAt || 0) || 0;
          const b = Date.parse(item.updatedAt || 0) || 0;
          if (b > a) map.set(item.id, item);
        }
      }
      return Array.from(map.values());
    };
    this.data.hosts = mergeList(this.data.hosts, snapshot.hosts, 'hosts');
    this.data.groups = mergeList(this.data.groups, snapshot.groups, 'groups');
    this.data.snippets = mergeList(this.data.snippets, snapshot.snippets, 'snippets');
    this.data.tunnels = mergeList(this.data.tunnels, snapshot.tunnels, 'tunnels');
    this.data.panels = mergeList(this.data.panels || [], snapshot.panels, 'panels');
    this.data.ftpServers = mergeList(this.data.ftpServers || [], snapshot.ftpServers, 'ftpServers');
    this.data.meta.lastCloudPullAt = new Date().toISOString();
    await this.persist();
    return this.status();
  }

  static newId(prefix) {
    return randomId(prefix);
  }
}

module.exports = { Vault, deriveKey, encryptJson, decryptJson, normalizeData };
