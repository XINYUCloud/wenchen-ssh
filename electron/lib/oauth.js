'use strict';

const crypto = require('crypto');
const http = require('http');
const fsp = require('fs/promises');
const path = require('path');
const { safeStorage } = require('electron');
const { APP_ID, OAUTH_BASE, OAUTH_SCOPE, OAUTH_CALLBACK_PATH } = require('./constants');
const { readJson, writeJsonAtomic, createMutex } = require('./util');

const AUTH_FORMAT = 'wenchen-ssh-auth';
const REAUTH_KEYWORDS = [
  'access_token 无效或已过期',
  'refresh_token 已过期',
  'refresh_token 已被使用',
  '已撤销该应用的访问权限',
  '该应用已被用户加入黑名单',
  '令牌刷新已被暂停',
  'access_token 未绑定 state',
  '账号处于注销冷却期',
  '应用已被禁用',
];

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function htmlPage(title, message, ok) {
  const accent = ok ? '#f4f4f5' : '#ff8a8a';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  html,body{height:100%;margin:0}
  body{display:flex;align-items:center;justify-content:center;background:#0a0a0b;color:#e9e9ec;
    font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
  .card{width:min(420px,86vw);padding:38px 34px;border-radius:22px;text-align:center;
    background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.09);
    box-shadow:0 30px 80px rgba(0,0,0,.55);backdrop-filter:blur(24px)}
  .dot{width:46px;height:46px;margin:0 auto 18px;border-radius:50%;display:flex;align-items:center;
    justify-content:center;border:1px solid rgba(255,255,255,.18);color:${accent};font-size:22px}
  h1{font-size:17px;font-weight:600;margin:0 0 10px;letter-spacing:.02em}
  p{font-size:13px;line-height:1.7;color:#9a9aa2;margin:0}
  .hint{margin-top:18px;font-size:11px;color:#66666e;letter-spacing:.04em}
</style></head><body><div class="card">
<div class="dot">${ok ? '✓' : '!'}</div><h1>${title}</h1><p>${message}</p>
<div class="hint">文谶SSH工作台 · 可以关闭此页面并返回应用</div>
</div></body></html>`;
}

/**
 * 文谶账号 OAuth 2.0（Windows 公开客户端）
 * - 强制 PKCE S256，回调走 http://127.0.0.1:{随机端口}/oauth/callback
 * - 仅使用系统浏览器，令牌只存 safeStorage（DPAPI）加密文件
 * - refresh 串行化，轮换后原子覆盖
 */
class WenchenOAuth {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'auth.json');
    this.tokens = null;
    this.refreshMutex = createMutex();
    this.pending = null;
    this.server = null;
    this.avatar = null;
    this.avatarFetchedAt = 0;
  }

  async load() {
    const raw = await readJson(this.file, null);
    if (!raw || raw.format !== AUTH_FORMAT || !raw.payload) return null;
    try {
      if (!safeStorage.isEncryptionAvailable()) return null;
      const json = safeStorage.decryptString(Buffer.from(raw.payload, 'base64'));
      const parsed = JSON.parse(json);
      if (parsed && parsed.access_token) this.tokens = parsed;
      if (parsed.avatarDataUrl) {
        this.avatar = parsed.avatarDataUrl;
        this.avatarFetchedAt = parsed.avatarFetchedAt || 0;
      }
    } catch {
      this.tokens = null;
    }
    return this.tokens;
  }

  async save() {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('系统凭据保护不可用，已拒绝以明文保存登录令牌');
    }
    const payload = { ...(this.tokens || {}) };
    if (this.avatar) {
      payload.avatarDataUrl = this.avatar;
      payload.avatarFetchedAt = this.avatarFetchedAt;
    }
    const encrypted = safeStorage.encryptString(JSON.stringify(payload)).toString('base64');
    await writeJsonAtomic(this.file, { format: AUTH_FORMAT, v: 1, payload: encrypted });
  }

  loggedIn() {
    return Boolean(this.tokens && this.tokens.access_token);
  }

  user() {
    return this.tokens ? this.tokens.user || null : null;
  }

  state() {
    return {
      loggedIn: this.loggedIn(),
      user: this.user(),
      avatar: this.avatar,
      expiresAt: this.tokens ? this.tokens.expires_at || 0 : 0,
      state: this.tokens ? this.tokens.state || '' : '',
    };
  }

  async postForm(endpoint, data) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(`${OAUTH_BASE}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(data).toString(),
        signal: controller.signal,
      });
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        return { ok: false, msg: `账号中心返回异常（HTTP ${res.status}）` };
      }
    } catch (err) {
      return { ok: false, msg: err.name === 'AbortError' ? '连接账号中心超时' : '网络错误，无法连接账号中心' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 发起系统浏览器授权，返回用户信息 */
  async login({ openExternal, timeoutMs = 300000 } = {}) {
    if (this.pending) throw new Error('登录流程正在进行中');

    const verifier = base64url(crypto.randomBytes(32));
    const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
    const state = crypto.randomBytes(16).toString('hex');

    const server = http.createServer();
    this.server = server;

    const result = await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          server.close();
        } catch {}
        this.server = null;
        this.pending = null;
        if (err) reject(err);
        else resolve(value);
      };

      let listenRetried = false;
      let browserOpened = false;

      server.on('error', (err) => {
        // 优先使用已登记的 http://127.0.0.1/oauth/callback（80 端口），
        // 若端口被占用或无权限，则退回随机端口（RFC 8252 本机 loopback）。
        if (!listenRetried && (err.code === 'EACCES' || err.code === 'EADDRINUSE')) {
          listenRetried = true;
          setTimeout(() => launch(0), 60);
          return;
        }
        finish(new Error(`本地回调服务启动失败：${err.message}`));
      });

      server.on('request', async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname !== OAUTH_CALLBACK_PATH) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        const code = url.searchParams.get('code') || '';
        const incomingState = url.searchParams.get('state') || '';

        if (!safeEqual(state, incomingState)) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(htmlPage('授权校验失败', 'state 不一致，请回到应用重新发起登录。', false));
          finish(new Error('state 校验失败，已中止本次登录'));
          return;
        }
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(htmlPage('未收到授权码', '请回到应用重新发起登录。', false));
          finish(new Error('回调缺少授权码'));
          return;
        }

        const token = await this.postForm('/oauth/verify.php', {
          code,
          app_id: APP_ID,
          code_verifier: verifier,
        });
        if (!token || !token.ok) {
          const msg = (token && token.msg) || '换取令牌失败';
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(htmlPage('登录失败', msg, false));
          finish(new Error(msg));
          return;
        }

        const info = await this.postForm('/oauth/userinfo.php', {
          app_id: APP_ID,
          access_token: token.access_token,
        });
        if (!info || !info.ok || !info.user) {
          const msg = (info && info.msg) || '获取用户信息失败';
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(htmlPage('登录失败', msg, false));
          finish(new Error(msg));
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
        });
        res.end(htmlPage('登录成功', `已授权 ${info.user.name || '文谶用户'}，正在返回客户端。`, true));

        const now = Date.now();
        this.tokens = {
          access_token: token.access_token,
          refresh_token: token.refresh_token,
          token_type: token.token_type || 'Bearer',
          expires_at: now + (Number(token.expires_in) || 2592000) * 1000,
          refresh_expires_at: now + (Number(token.refresh_token_expires_in) || 7776000) * 1000,
          state,
          user: info.user,
          obtained_at: now,
        };
        this.avatar = null;
        this.avatarFetchedAt = 0;
        try {
          await this.save();
        } catch (err) {
          finish(err);
          return;
        }
        await this.fetchAvatar(true).catch(() => null);
        finish(null, this.state());
      });

      timer = setTimeout(() => finish(new Error('登录超时，请重新发起授权')), timeoutMs);
      this.pending = { verifier, state };

      const launch = (port) => {
        server.listen(port, '127.0.0.1', () => {
          if (settled) return;
          const actualPort = server.address().port;
          const redirectUri = `http://127.0.0.1:${actualPort}${OAUTH_CALLBACK_PATH}`;
          const authUrl =
            `${OAUTH_BASE}/oauth/authorize.php?` +
            new URLSearchParams({
              app_id: APP_ID,
              redirect_uri: redirectUri,
              response_type: 'code',
              scope: OAUTH_SCOPE,
              state,
              code_challenge: challenge,
              code_challenge_method: 'S256',
            }).toString();
          if (browserOpened) return;
          browserOpened = true;
          Promise.resolve(openExternal(authUrl)).catch((err) =>
            finish(new Error(`无法打开系统浏览器：${err.message}`))
          );
        });
      };

      launch(80);
    });

    return result;
  }

  async refresh() {
    return this.refreshMutex(async () => {
      if (!this.tokens || !this.tokens.refresh_token) {
        throw new Error('登录状态不存在，请重新登录');
      }
      const res = await this.postForm('/oauth/refresh.php', {
        refresh_token: this.tokens.refresh_token,
        app_id: APP_ID,
      });
      if (!res.ok) {
        const msg = res.msg || '刷新登录状态失败';
        if (REAUTH_KEYWORDS.some((k) => msg.includes(k))) {
          await this.clearTokens();
        }
        throw new Error(msg);
      }
      const now = Date.now();
      this.tokens = {
        ...this.tokens,
        access_token: res.access_token,
        refresh_token: res.refresh_token,
        expires_at: now + (Number(res.expires_in) || 2592000) * 1000,
        refresh_expires_at: now + (Number(res.refresh_token_expires_in) || 7776000) * 1000,
        refreshed_at: now,
      };
      await this.save();
      return this.state();
    });
  }

  async ensureAccessToken() {
    if (!this.loggedIn()) throw new Error('AUTH_REQUIRED');
    const expires = Number(this.tokens.expires_at) || 0;
    if (expires && expires - Date.now() < 24 * 3600 * 1000) {
      await this.refresh();
    }
    return this.tokens.access_token;
  }

  async fetchAvatar(force = false) {
    if (!this.loggedIn()) return null;
    if (!force && this.avatar && Date.now() - this.avatarFetchedAt < 6 * 3600 * 1000) {
      return this.avatar;
    }
    const user = this.user();
    if (!user || !user.picture) {
      this.avatar = null;
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(user.picture, { signal: controller.signal });
      if (!res.ok) return this.avatar;
      const type = (res.headers.get('content-type') || 'image/png').split(';')[0];
      if (!/^image\//.test(type)) return this.avatar;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 2 * 1024 * 1024) return this.avatar;
      this.avatar = `data:${type};base64,${buf.toString('base64')}`;
      this.avatarFetchedAt = Date.now();
      await this.save().catch(() => {});
      return this.avatar;
    } catch {
      return this.avatar;
    } finally {
      clearTimeout(timer);
    }
  }

  async me() {
    if (!this.loggedIn()) {
      return { loggedIn: false, user: null, avatar: null, expiresAt: 0 };
    }
    await this.fetchAvatar(false).catch(() => null);
    return this.state();
  }

  async clearTokens() {
    this.tokens = null;
    this.avatar = null;
    this.avatarFetchedAt = 0;
    await fsp.rm(this.file, { force: true }).catch(() => {});
  }

  async logout() {
    if (this.server) {
      try {
        this.server.close();
      } catch {}
      this.server = null;
    }
    this.pending = null;
    await this.clearTokens();
    return { loggedIn: false };
  }

  dispose() {
    if (this.server) {
      try {
        this.server.close();
      } catch {}
      this.server = null;
    }
    this.pending = null;
  }
}

module.exports = { WenchenOAuth, htmlPage };
