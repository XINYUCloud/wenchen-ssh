'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EXPORT_FORMAT } = require('./constants');
const { randomId } = require('./util');
const { deriveKey } = require('./vault');

function defaultSshConfigPath() {
  return path.join(os.homedir(), '.ssh', 'config');
}

/** 解析 ~/.ssh/config（支持 Host / HostName / Port / User / IdentityFile / ProxyJump） */
function parseSshConfig(text) {
  const lines = String(text || '').split(/\r?\n/);
  const hosts = [];
  let cur = null;

  const flush = () => {
    if (cur && cur.patterns.length) {
      for (const alias of cur.patterns) {
        if (!alias || alias === '*' || /[*?!]/.test(alias)) continue;
        hosts.push({
          id: randomId('h_'),
          name: alias,
          host: cur.hostName || alias,
          port: cur.port || 22,
          username: cur.user || '',
          authType: cur.identityFile ? 'key' : 'password',
          privateKeyPath: cur.identityFile || '',
          password: '',
          privateKey: '',
          passphrase: '',
          groupId: null,
          tags: ['ssh-config'],
          jumpHostName: cur.proxyJump || '',
          note: `从 ssh config 导入${cur.proxyJump ? ` · ProxyJump ${cur.proxyJump}` : ''}`,
          favorite: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }
    }
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Za-z][A-Za-z0-9]*)\s+(.+)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim().replace(/^"|"$/g, '');
    if (key === 'host') {
      flush();
      cur = { patterns: value.split(/\s+/), hostName: '', port: 0, user: '', identityFile: '', proxyJump: '' };
    } else if (!cur) {
      continue;
    } else if (key === 'hostname') cur.hostName = value;
    else if (key === 'port') cur.port = Number(value) || 22;
    else if (key === 'user') cur.user = value;
    else if (key === 'identityfile') cur.identityFile = value.replace(/^~/, os.homedir());
    else if (key === 'proxyjump') cur.proxyJump = value.split(',')[0].trim();
  }
  flush();
  return hosts;
}

async function readSshConfig(filePath) {
  const target = filePath || defaultSshConfigPath();
  const text = await fsp.readFile(target, 'utf8');
  return { path: target, hosts: parseSshConfig(text) };
}

/** 导出文件使用独立口令加密（scrypt + AES-256-GCM），与云端口令无关 */
async function buildEncryptedExport(snapshot, password) {
  const pw = String(password || '');
  if (pw.length < 6) throw new Error('导出密码至少 6 位');
  const salt = crypto.randomBytes(16);
  const key = await deriveKey(pw, salt);
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(EXPORT_FORMAT));
    const ct = Buffer.concat([
      cipher.update(JSON.stringify({ ...snapshot, exportedAt: new Date().toISOString() }), 'utf8'),
      cipher.final(),
    ]);
    return {
      format: EXPORT_FORMAT,
      version: 1,
      kdf: { N: 16384, r: 8, p: 1, salt: salt.toString('base64') },
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ct.toString('base64'),
    };
  } finally {
    key.fill(0);
  }
}

async function readEncryptedExport(filePath, password) {
  const raw = JSON.parse(await fsp.readFile(filePath, 'utf8'));
  if (!raw || raw.format !== EXPORT_FORMAT) throw new Error('不是有效的文谶SSH 导出文件');
  const salt = Buffer.from(raw.kdf.salt, 'base64');
  const key = await deriveKey(String(password || ''), salt);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64'));
    decipher.setAAD(Buffer.from(EXPORT_FORMAT));
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
    const out = Buffer.concat([decipher.update(Buffer.from(raw.ciphertext, 'base64')), decipher.final()]);
    return JSON.parse(out.toString('utf8'));
  } catch {
    throw new Error('导出文件密码错误或文件已损坏');
  } finally {
    key.fill(0);
  }
}

module.exports = { parseSshConfig, readSshConfig, buildEncryptedExport, readEncryptedExport, defaultSshConfigPath };
