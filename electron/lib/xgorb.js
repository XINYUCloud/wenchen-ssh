'use strict';

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const { safeStorage } = require('electron');
const {
  XGORB_CLIENT_ID,
  XGORB_AUTH_BASE,
  XGORB_SCOPE,
  XGORB_REDIRECT_URI,
} = require('./constants');
const { readJson, writeJsonAtomic, createMutex } = require('./util');

const AUTH_FORMAT = 'wenchen-ssh-xgorb-auth';

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function normalizeUser(raw) {
  const u = raw && typeof raw === 'object' ? raw : {};
  return {
    sub: String(u.sub || ''),
    name: String(u.name || (u.given_name ? `${u.given_name} ${u.family_name || ''}`.trim() : '') || ''),
    email: String(u.email || ''),
    emailVerified: Boolean(u.email_verified),
    picture: String(u.picture || ''),
    updatedAt: String(u.updated_at || ''),
  };
}

/**
 * X-GORB Account OAuth 2.0（Windows 公共客户端）
 * - PKCE S256 + 自定义协议回调 wcssh://oauth/callback
 * - 授权在系统浏览器完成，回调由系统协议唤起本应用
 * - 不内嵌 client_secret，刷新时同样只使用 refresh_token + client_id
 * - 令牌仅存 safeStorage（DPAPI）加密文件
 */
class XGorbOAuth {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'auth-xgorb.json');
    this.tokens = null;
    this.refreshMutex = createMutex();
    this.pendingLogin = null;
    this.avatar = null;
    this.avatarFetchedAt = 0;
  }

  async load() {
    const raw = await readJson(this.file, null);
    if (!raw || raw.format !== AUTH_FORMAT || !raw.payload) return null;
    try {
      if (!safeStorage.isEncryptionAvailable()) return null;
      const parsed = JSON.parse(safeStorage.decryptString(Buffer.from(raw.payload, 'base64')));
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
      provider: 'xgorb',
      loggedIn: this.loggedIn(),
      user: this.user(),
      avatar: this.avatar,
      expiresAt: this.tokens ? this.tokens.expires_at || 0 : 0,
    };
  }

  async postForm(endpoint, data) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(`${XGORB_AUTH_BASE}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams(data).toString(),
        signal: controller.signal,
      });
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        return { error: 'bad_response', error_description: `X-GORB 返回异常（HTTP ${res.status}）` };
      }
    } catch (err) {
      return {
        error: 'network',
        error_description: err.name === 'AbortError' ? '连接 X-GORB 超时' : '网络错误，无法连接 X-GORB',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchUserInfo(accessToken) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(`${XGORB_AUTH_BASE}/userinfo.php`, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: controller.signal,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      if (!res.ok || !json || !json.sub) {
        return { ok: false, msg: (json && (json.error_description || json.error)) || `获取用户信息失败（HTTP ${res.status}）` };
      }
      return { ok: true, user: normalizeUser(json) };
    } catch (err) {
      return { ok: false, msg: err.name === 'AbortError' ? '获取用户信息超时' : '网络错误，无法获取 X-GORB 用户信息' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 打开系统浏览器发起授权，等待 wcssh://oauth/callback 回调 */
  login({ openExternal, timeoutMs = 300000 } = {}) {
    if (this.pendingLogin) throw new Error('登录流程正在进行中');

    const verifier = base64url(crypto.randomBytes(32));
    const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
    const state = crypto.randomBytes(16).toString('hex');

    const authUrl =
      `${XGORB_AUTH_BASE}/authorize.php?` +
      new URLSearchParams({
        client_id: XGORB_CLIENT_ID,
        redirect_uri: XGORB_REDIRECT_URI,
        response_type: 'code',
        scope: XGORB_SCOPE,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.finishLogin(new Error('登录超时，请重新发起授权')), timeoutMs);
      this.pendingLogin = { verifier, state, resolve, reject, timer };

      const fail = (err) => {
        this.finishLogin(err);
      };

      Promise.resolve()
        .then(() => openExternal(authUrl))
        .catch((err) => fail(new Error(`无法打开系统浏览器：${err.message}`)));
    });
  }

  finishLogin(err, value) {
    const pending = this.pendingLogin;
    if (!pending) return;
    this.pendingLogin = null;
    clearTimeout(pending.timer);
    if (err) pending.reject(err);
    else pending.resolve(value);
  }

  /** 处理系统协议回调 wcssh://oauth/callback?code=..&state=.. */
  async handleCallback(rawUrl) {
    const pending = this.pendingLogin;
    if (!pending) throw new Error('没有待处理的 X-GORB 登录请求，请在账户页重新发起登录');

    let url = null;
    try {
      url = new URL(String(rawUrl || ''));
    } catch {
      throw new Error('授权回调地址无效');
    }
    if (url.protocol !== 'wcssh:' || `${url.host}${url.pathname}` !== 'oauth/callback') {
      throw new Error('授权回调地址不匹配');
    }

    const error = url.searchParams.get('error') || '';
    if (error) {
      const msg = url.searchParams.get('error_description') || error;
      this.finishLogin(new Error(msg));
      throw new Error(msg);
    }

    const code = url.searchParams.get('code') || '';
    const incomingState = url.searchParams.get('state') || '';
    if (!code) {
      this.finishLogin(new Error('回调缺少授权码'));
      throw new Error('回调缺少授权码');
    }
    if (!safeEqual(pending.state, incomingState)) {
      this.finishLogin(new Error('state 校验失败，已中止本次登录'));
      throw new Error('state 校验失败，已中止本次登录');
    }

    const token = await this.postForm('/token.php', {
      grant_type: 'authorization_code',
      code,
      client_id: XGORB_CLIENT_ID,
      redirect_uri: XGORB_REDIRECT_URI,
      code_verifier: pending.verifier,
    });
    if (!token || token.error || !token.access_token) {
      const msg = (token && (token.error_description || token.error)) || '换取令牌失败';
      this.finishLogin(new Error(msg));
      throw new Error(msg);
    }

    const info = await this.fetchUserInfo(token.access_token);
    if (!info.ok) {
      this.finishLogin(new Error(info.msg));
      throw new Error(info.msg);
    }

    const now = Date.now();
    this.tokens = {
      access_token: token.access_token,
      refresh_token: token.refresh_token || '',
      token_type: token.token_type || 'Bearer',
      expires_at: now + (Number(token.expires_in) || 3600) * 1000,
      user: info.user,
      obtained_at: now,
    };
    this.avatar = null;
    this.avatarFetchedAt = 0;
    try {
      await this.save();
    } catch (err) {
      this.finishLogin(err);
      throw err;
    }
    await this.fetchAvatar(true).catch(() => null);
    const state = this.state();
    this.finishLogin(null, state);
    return state;
  }

  async refresh() {
    return this.refreshMutex(async () => {
      if (!this.tokens || !this.tokens.refresh_token) {
        throw new Error('登录状态不存在，请重新登录');
      }
      const res = await this.postForm('/token.php', {
        grant_type: 'refresh_token',
        refresh_token: this.tokens.refresh_token,
        client_id: XGORB_CLIENT_ID,
      });
      if (!res || res.error || !res.access_token) {
        throw new Error((res && (res.error_description || res.error)) || '刷新登录状态失败');
      }
      const now = Date.now();
      this.tokens = {
        ...this.tokens,
        access_token: res.access_token,
        refresh_token: res.refresh_token || this.tokens.refresh_token,
        expires_at: now + (Number(res.expires_in) || 3600) * 1000,
        refreshed_at: now,
      };
      await this.save();
      return this.state();
    });
  }

  async ensureAccessToken() {
    if (!this.loggedIn()) throw new Error('AUTH_REQUIRED');
    const expires = Number(this.tokens.expires_at) || 0;
    if (expires && expires - Date.now() < 5 * 60 * 1000) {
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
      return { provider: 'xgorb', loggedIn: false, user: null, avatar: null, expiresAt: 0 };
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
    this.finishLogin(new Error('登录已取消'));
    await this.clearTokens();
    return { provider: 'xgorb', loggedIn: false };
  }

  dispose() {
    this.finishLogin(new Error('应用正在退出，登录已取消'));
  }
}

module.exports = { XGorbOAuth };
