'use strict';

const net = require('net');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Client } = require('ssh2');
const { clamp } = require('./util');

const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

function isDirMode(mode) {
  return (mode & 0o170000) === S_IFDIR;
}

function joinRemote(base, name) {
  const b = String(base || '/');
  if (b.endsWith('/')) return `${b}${name}`;
  return `${b}/${name}`;
}

function parentRemote(p) {
  const clean = String(p || '/').replace(/\/+$/, '') || '/';
  if (clean === '/') return '/';
  const idx = clean.lastIndexOf('/');
  return idx <= 0 ? '/' : clean.slice(0, idx);
}

/** 读取固定字节数，自动缓存多余数据，用于手写 SOCKS5 / HTTP CONNECT 握手 */
class SocketReader {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.error = null;
    this.onData = (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.flush();
    };
    this.onError = (err) => this.fail(err);
    this.onClose = () => this.fail(new Error('代理连接已关闭'));
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  flush() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (this.buf.length < w.n) return;
      const chunk = this.buf.subarray(0, w.n);
      this.buf = this.buf.subarray(w.n);
      this.waiters.shift();
      clearTimeout(w.timer);
      w.resolve(chunk);
    }
  }

  fail(err) {
    this.error = err;
    while (this.waiters.length) {
      const w = this.waiters.shift();
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  read(n, timeoutMs = 10000) {
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      const waiter = { n, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== waiter);
        reject(new Error('代理握手超时'));
      }, timeoutMs);
      this.waiters.push(waiter);
      this.flush();
    });
  }

  finish() {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
    if (this.buf.length) this.socket.unshift(this.buf);
    this.buf = Buffer.alloc(0);
  }
}

async function openProxySocket(proxy, targetHost, targetPort) {
  const socket = net.connect({ host: proxy.host, port: Number(proxy.port) || 1080 });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
    setTimeout(() => reject(new Error('连接代理服务器超时')), 10000);
  });
  const reader = new SocketReader(socket);
  try {
    if (proxy.type === 'http') {
      socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
      let raw = Buffer.alloc(0);
      // 逐字节读取头部，避免吞掉后续 SSH 数据
      for (;;) {
        const b = await reader.read(1);
        raw = Buffer.concat([raw, b]);
        if (raw.length >= 4 && raw.subarray(-4).toString() === '\r\n\r\n') break;
        if (raw.length > 8192) throw new Error('代理响应头过长');
      }
      const head = raw.toString('latin1');
      const m = head.match(/^HTTP\/1\.[01]\s+(\d{3})/);
      if (!m || Number(m[1]) !== 200) throw new Error(`HTTP 代理拒绝连接（${m ? m[1] : '未知'}）`);
      reader.finish();
      return socket;
    }

    // SOCKS5
    const withAuth = Boolean(proxy.username);
    const greet = withAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(greet);
    const sel = await reader.read(2);
    if (sel[0] !== 0x05) throw new Error('代理不是 SOCKS5 协议');
    if (sel[1] === 0xff) throw new Error('代理不接受任何认证方式');
    if (sel[1] === 0x02) {
      const u = Buffer.from(String(proxy.username || ''), 'utf8');
      const p = Buffer.from(String(proxy.password || ''), 'utf8');
      socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
      const authRes = await reader.read(2);
      if (authRes[1] !== 0x00) throw new Error('SOCKS5 用户名或密码错误');
    }
    const hostBuf = Buffer.from(String(targetHost), 'utf8');
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(Number(targetPort) || 22, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
    const head = await reader.read(4);
    if (head[0] !== 0x05) throw new Error('SOCKS5 响应异常');
    if (head[1] !== 0x00) {
      const reasons = ['成功', '一般失败', '连接不被允许', '网络不可达', '主机不可达', '连接被拒绝', 'TTL 过期', '命令不支持', '地址类型不支持'];
      throw new Error(`SOCKS5 连接失败：${reasons[head[1]] || `错误码 ${head[1]}`}`);
    }
    if (head[3] === 0x01) await reader.read(4 + 2);
    else if (head[3] === 0x04) await reader.read(16 + 2);
    else if (head[3] === 0x03) {
      const len = await reader.read(1);
      await reader.read(len[0] + 2);
    } else throw new Error('SOCKS5 返回未知地址类型');
    reader.finish();
    return socket;
  } catch (err) {
    reader.finish();
    socket.destroy();
    throw err;
  }
}

/**
 * 动态转发（SOCKS5 服务端）：解析本地 SOCKS5 握手，再通过 SSH 通道转发。
 */
function handleSocks5Connection(socket, client, onError) {
  let stage = 1;
  let buf = Buffer.alloc(0);

  const fail = (code) => {
    try {
      socket.write(Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
    } catch {}
    socket.destroy();
  };

  const parse = () => {
    if (stage === 1) {
      if (buf.length < 2) return;
      if (buf[0] !== 0x05) {
        socket.destroy();
        return;
      }
      const methods = buf[1];
      if (buf.length < 2 + methods) return;
      buf = buf.subarray(2 + methods);
      socket.write(Buffer.from([0x05, 0x00]));
      stage = 2;
      parse();
      return;
    }
    if (stage !== 2) return;
    if (buf.length < 4) return;
    if (buf[0] !== 0x05 || buf[1] !== 0x01) {
      fail(0x07);
      return;
    }
    const atyp = buf[3];
    let host = '';
    let port = 0;
    let need = 0;
    if (atyp === 0x01) {
      need = 4 + 4 + 2;
      if (buf.length < need) return;
      host = Array.from(buf.subarray(4, 8)).join('.');
      port = buf.readUInt16BE(8);
    } else if (atyp === 0x03) {
      if (buf.length < 5) return;
      const len = buf[4];
      need = 5 + len + 2;
      if (buf.length < need) return;
      host = buf.subarray(5, 5 + len).toString('utf8');
      port = buf.readUInt16BE(5 + len);
    } else if (atyp === 0x04) {
      need = 4 + 16 + 2;
      if (buf.length < need) return;
      const parts = [];
      for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(4 + i).toString(16));
      host = parts.join(':');
      port = buf.readUInt16BE(20);
    } else {
      fail(0x08);
      return;
    }
    buf = buf.subarray(need);
    stage = 3;
    socket.pause();
    client.forwardOut(
      socket.remoteAddress || '127.0.0.1',
      socket.remotePort || 0,
      host,
      port,
      (err, stream) => {
        if (err) {
          fail(0x05);
          onError?.(err);
          return;
        }
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        socket.off('data', onData);
        if (buf.length) stream.write(buf);
        buf = Buffer.alloc(0);
        socket.resume();
        socket.pipe(stream).pipe(socket);
        stream.on('error', () => socket.destroy());
        socket.on('error', () => stream.destroy());
        socket.on('close', () => stream.destroy());
      }
    );
  };

  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    parse();
  };

  socket.on('data', onData);
  socket.on('error', () => {});
}

function buildClientConfig(host, settings) {
  const authType = host.authType || 'password';
  const cfg = {
    host: String(host.host || '').trim(),
    port: clamp(host.port || 22, 1, 65535),
    username: String(host.username || settings.get('ssh.defaultUser', '') || 'root'),
    readyTimeout: clamp(host.readyTimeout || settings.get('ssh.readyTimeout', 20000), 3000, 180000),
    keepaliveInterval: clamp(
      host.keepaliveInterval === undefined ? settings.get('ssh.keepaliveInterval', 30000) : host.keepaliveInterval,
      0,
      120000
    ),
    keepaliveCountMax: 3,
    tryKeyboard: true,
  };
  if (authType === 'password') {
    cfg.password = String(host.password || '');
  } else if (authType === 'key') {
    const inline = String(host.privateKey || '').trim();
    if (inline) {
      cfg.privateKey = inline;
    } else if (host.privateKeyPath) {
      cfg.privateKey = fs.readFileSync(host.privateKeyPath);
    } else {
      throw new Error('私钥认证缺少私钥文件或内容');
    }
    if (host.passphrase) cfg.passphrase = String(host.passphrase);
  } else if (authType === 'agent') {
    cfg.agent =
      process.platform === 'win32'
        ? '\\\\.\\pipe\\openssh-ssh-agent'
        : process.env.SSH_AUTH_SOCK || '';
    if (!cfg.agent) throw new Error('未检测到 SSH Agent');
  }
  return cfg;
}

function connectOnce(config) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(client);
    };
    client.once('ready', () => done(null));
    client.once('error', (err) => done(err));
    client.once('close', () => done(new Error('连接已关闭')));
    try {
      client.connect(config);
    } catch (err) {
      done(err);
    }
  });
}

/**
 * SSH 会话管理器：终端、SFTP、端口转发、监控、批量执行、会话录制。
 */
class SshManager extends EventEmitter {
  constructor({ settings, audit, recordingDir, vault }) {
    super();
    this.settings = settings;
    this.audit = audit || (() => {});
    this.recordingDir = recordingDir;
    this.vault = vault || null;
    this.sessions = new Map();
    this._shellRuns = new Map(); // sessionId -> Promise：终端注入串行，避免命令互相排队
  }

  /** 主机密钥指纹（SHA256:base64，去掉 padding） */
  static fingerprint(key) {
    return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
  }

  /**
   * TOFU 主机指纹校验：首次连接记录指纹；之后不一致直接拒绝，避免中间人。
   * 返回 { verifier, issue: () => string }
   */
  buildHostVerifier(host) {
    const keyId = `${String(host.host || '').trim()}:${Number(host.port) || 22}`;
    let issue = '';
    if (!this.settings.get('security.tofu', true)) {
      return { keyId, verifier: null, issue: () => '' };
    }
    const verifier = (key) => {
      const fingerprint = SshManager.fingerprint(key);
      const data = this.vault && !this.vault.locked ? this.vault.getData() : null;
      if (!data) return true; // 保险库未解锁时不拦，避免无法连接
      const knownHosts = data.knownHosts || {};
      const known = knownHosts[keyId] || '';
      if (!known) {
        this.vault
          .mutate((d) => {
            d.knownHosts = d.knownHosts || {};
            d.knownHosts[keyId] = fingerprint;
          })
          .catch(() => {});
        this.emit('hostkey', { host: keyId, fingerprint, status: 'trusted' });
        return true;
      }
      if (known !== fingerprint) {
        issue = `主机指纹已变更（可能与首次连接的不是同一台机器）：\n  已记录 ${known}\n  本次 ${fingerprint}`;
        this.emit('hostkey', { host: keyId, fingerprint, known, status: 'changed' });
        return false;
      }
      return true;
    };
    return { keyId, verifier, issue: () => issue };
  }

  /** 通过一串跳板机建立到目标主机的通道（每一跳用上一跳的 direct-tcpip 通道） */
  async connectThroughJumps(jumpHosts, target, settings) {
    const jumpClients = [];
    let sock = null;
    const chain = jumpHosts.slice(0, 5);
    for (let i = 0; i < chain.length; i += 1) {
      const hop = chain[i];
      const cfg = buildClientConfig(hop, settings);
      if (sock) cfg.sock = sock;
      const client = await connectOnce(cfg);
      jumpClients.push(client);
      const next = chain[i + 1] || target;
      sock = await new Promise((resolve, reject) => {
        client.forwardOut('127.0.0.1', 0, String(next.host), Number(next.port) || 22, (err, stream) => {
          if (err) reject(new Error(`跳板机通道建立失败：${err.message}`));
          else resolve(stream);
        });
      });
    }
    return { jumpClients, sock };
  }

  async connect(host, options = {}) {
    const id = crypto.randomUUID();
    const session = {
      id,
      hostId: host.id || null,
      hostName: host.name || host.host,
      host,
      client: null,
      jumps: [],
      stream: null,
      sftp: null,
      tunnels: new Map(),
      monitorTimer: null,
      monitorPrev: null,
      startedAt: Date.now(),
      closed: false,
      recording: null,
      bytesIn: 0,
      bytesOut: 0,
      remoteListener: null,
    };
    this.sessions.set(id, session);
    this.emit('status', { sessionId: id, status: 'connecting', hostName: session.hostName, hostId: session.hostId });

    try {
      const hopHosts = Array.isArray(host.jumpHosts) ? host.jumpHosts.filter(Boolean) : [];
      let sock = null;

      if (hopHosts.length) {
        const chain = await this.connectThroughJumps(hopHosts, host, this.settings);
        session.jumps.push(...chain.jumpClients);
        sock = chain.sock;
      } else if (host.proxy && host.proxy.type && host.proxy.type !== 'none' && host.proxy.host) {
        sock = await openProxySocket(host.proxy, host.host, Number(host.port) || 22);
      }

      const cfg = buildClientConfig(host, this.settings);
      if (sock) cfg.sock = sock;
      // TOFU 指纹校验（首次记录，变更拒绝）
      const tofu = this.buildHostVerifier(host);
      if (tofu.verifier) cfg.hostVerifier = tofu.verifier;
      session.hostKeyIssue = tofu.issue;
      session.hostKeyId = tofu.keyId;
      const client = new Client();
      session.client = client;

      client.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
        finish(prompts.map(() => String(host.password || '')));
      });

      // 远程端口转发：接受远端连接并转发到本地目标
      client.on('tcp connection', (info, accept, reject) => {
        const tunnel = Array.from(session.tunnels.values()).find(
          (t) => t.type === 'remote' && Number(t.rport) === Number(info.destPort)
        );
        if (!tunnel) {
          reject();
          return;
        }
        const channel = accept();
        const target = net.connect({ host: tunnel.lhost || '127.0.0.1', port: Number(tunnel.lport) });
        target.on('connect', () => {
          channel.pipe(target).pipe(channel);
          tunnel.connections = (tunnel.connections || 0) + 1;
        });
        target.on('error', () => {
          try {
            channel.end();
          } catch {}
        });
        channel.on('error', () => target.destroy());
        channel.on('close', () => target.destroy());
      });

      await new Promise((resolve, reject) => {
        let settled = false;
        const ok = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const fail = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        client.once('ready', ok);
        client.once('error', fail);
        try {
          client.connect(cfg);
        } catch (err) {
          fail(err);
        }
      });

      client.on('error', (err) => {
        this.emit('status', { sessionId: id, status: 'error', message: err.message, hostName: session.hostName, hostId: session.hostId });
      });
      client.on('close', () => this.handleClose(session, '连接已断开'));

      await this.openShell(session, options.cols, options.rows);

      if (host.startupCommand) {
        setTimeout(() => {
          if (session.stream && !session.closed) {
            session.stream.write(`${host.startupCommand}\n`);
            this.emit('data', { sessionId: id, data: `\r\n\u001b[90m[已执行启动命令]\u001b[0m\r\n` });
          }
        }, 600);
      }

      if (this.settings.get('monitor.enabled', true)) this.startMonitor(session);

      this.emit('status', {
        sessionId: id,
        status: 'connected',
        hostName: session.hostName,
        hostId: session.hostId,
        startedAt: session.startedAt,
      });
      this.audit({ action: 'ssh_connect', host: `${host.username}@${host.host}:${host.port}`, name: session.hostName });
      return { sessionId: id, hostName: session.hostName, hostId: session.hostId };
    } catch (err) {
      const keyIssue = session.hostKeyIssue ? session.hostKeyIssue() : '';
      this.emit('status', { sessionId: id, status: 'error', message: keyIssue || err.message, hostName: session.hostName, hostId: session.hostId });
      this.cleanup(session);
      const suffix = keyIssue ? `\n如确认这台服务器更换了密钥，可在错误提示里点「信任新指纹」后重连。` : '';
      throw new Error(`连接失败：${keyIssue || err.message}${suffix}`);
    }
  }

  /** 不建立持久会话的连接测试：认证 + 执行一条回声命令后断开 */
  async test(host) {
    const startedAt = Date.now();
    const jumpClients = [];
    let client = null;
    try {
      let sock = null;
      const hopHosts = Array.isArray(host.jumpHosts) ? host.jumpHosts.filter(Boolean) : [];
      if (hopHosts.length) {
        const chain = await this.connectThroughJumps(hopHosts, host, this.settings);
        jumpClients.push(...chain.jumpClients);
        sock = chain.sock;
      } else if (host.proxy && host.proxy.type && host.proxy.type !== 'none' && host.proxy.host) {
        sock = await openProxySocket(host.proxy, host.host, Number(host.port) || 22);
      }
      const cfg = buildClientConfig(host, this.settings);
      if (sock) cfg.sock = sock;
      client = await connectOnce({ ...cfg, keepaliveInterval: 0 });

      const output = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('执行测试命令超时')), 15000);
        client.exec('echo wenchen-ok', { pty: false }, (err, stream) => {
          if (err) {
            clearTimeout(timer);
            reject(err);
            return;
          }
          let stdout = '';
          stream.on('data', (d) => {
            stdout += d.toString('utf8');
          });
          stream.on('close', () => {
            clearTimeout(timer);
            resolve(stdout);
          });
          stream.on('error', (e) => {
            clearTimeout(timer);
            reject(e);
          });
        });
      });
      const latency = Date.now() - startedAt;
      return {
        ok: output.includes('wenchen-ok'),
        latency,
        message: `认证成功 · ${latency} ms`,
      };
    } finally {
      try {
        if (client) client.end();
      } catch {}
      for (const jump of jumpClients) {
        try {
          jump.end();
        } catch {}
      }
    }
  }

  async openShell(session, cols, rows) {
    const client = session.client;
    const stream = await new Promise((resolve, reject) => {
      client.shell({ term: 'xterm-256color', cols: clamp(cols || 100, 20, 500), rows: clamp(rows || 30, 5, 200) }, (err, st) => {
        if (err) reject(err);
        else resolve(st);
      });
    });
    session.stream = stream;
    stream.on('data', (data) => {
      session.bytesIn += data.length;
      this.emit('data', { sessionId: session.id, data: data.toString('utf8') });
      if (session.recording) this.writeRecording(session, data.toString('utf8'));
    });
    if (stream.stderr) {
      stream.stderr.on('data', (data) => {
        this.emit('data', { sessionId: session.id, data: data.toString('utf8') });
      });
    }
    stream.on('close', () => this.handleClose(session, '远程终端已关闭'));
    stream.on('error', (err) => {
      this.emit('data', { sessionId: session.id, data: `\r\n\u001b[31m[终端错误] ${err.message}\u001b[0m\r\n` });
    });
  }

  write(sessionId, data) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.stream) return;
    const text = String(data);
    session.bytesOut += Buffer.byteLength(text);
    session.stream.write(data);
    // 记录键盘输入，回放时才能看到自己敲的命令（asciicast 的 'i' 事件）
    if (session.recording) this.writeRecording(session, text, 'i');
  }

  resize(sessionId, cols, rows) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.stream) return;
    try {
      session.stream.setWindow(clamp(rows, 5, 300), clamp(cols, 20, 600), 0, 0);
    } catch {}
  }

  /** 去掉终端控制序列，便于把输出交给 AI 阅读 */
  static stripAnsi(text) {
    return String(text || '')
      .replace(/\u001b\][^\u0007]*\u0007/g, '')
      .replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, '')
      .replace(/\u001b[()][A-Za-z0-9]/g, '')
      .replace(/\r/g, '');
  }

  /**
   * 在已连接会话的终端里「输入并执行」一条命令（AI 助手用）：
   * 命令会真的写到 PTY，主窗口/迷你窗口的终端能看到它被执行，
   * 同时用哨兵 echo 截取这段输出返回给 AI。
   *
   * 两个关键点（踩过的坑）：
   * 1. 哨兵必须「整行匹配」。PTY 会回显我们输入的 `echo 哨兵` 这一行，
   *    用 includes() 会立刻命中回显，把还在跑的命令当成已结束——
   *    表现为长命令秒回空结果、AI 反复轮询、命令在终端里堆成一串。
   * 2. 同一会话串行执行。上一条还在跑时往 shell 里塞新命令只会排在它后面，
   *    多条一起塞会连提示符都不出现，看起来像卡死/断开。
   */
  async runInShell(sessionId, command, { timeout = 60000 } = {}) {
    const prev = this._shellRuns.get(sessionId) || Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => this._runInShellOnce(sessionId, command, timeout));
    this._shellRuns.set(
      sessionId,
      run.then(
        () => {},
        () => {}
      )
    );
    return run;
  }

  async _runInShellOnce(sessionId, command, timeout) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.stream || session.closed) throw new Error('会话不存在或已断开');
    const cmd = String(command || '').trim();
    if (!cmd) throw new Error('命令为空');
    const marker = '__WC_AI_' + Math.random().toString(36).slice(2, 9) + '__';
    // 哨兵输出独占一行；回显的输入行是 `xxx;printf ...` / `printf ...`，不会整行等于哨兵
    const markerLine = new RegExp('(?:^|\\r?\\n)\\s*' + marker.replace(/[$]/g, '\\$') + '\\s*(?:\\r?\\n|$)');
    // 哨兵打印后立刻把自己那一行擦掉（上移一行 + 整行清除），
    // 终端里就不会留下 __WC_AI__ 这种让人困惑的标记行；流上仍能收到哨兵用于截取输出
    const markerCmd = "printf '" + marker + "\\n\\033[1A\\033[2K\\r'";
    const startedAt = Date.now();
    let buffer = '';
    let dead = '';
    const onData = (payload) => {
      if (!payload || payload.sessionId !== sessionId) return;
      buffer += String(payload.data || '');
      if (buffer.length > 600000) buffer = buffer.slice(-300000);
    };
    this.on('data', onData);
    try {
      // 单行命令把哨兵并到同一行，终端里少一行噪音；含注释/续行/结尾运算符时退回分行发
      const oneLine = !cmd.includes('\n') && !cmd.includes('#') && !/[;&|>\\]\s*$/.test(cmd);
      this.write(sessionId, oneLine ? cmd.replace(/;\s*$/, '') + ';' + markerCmd + '\n' : cmd + '\n');
      if (!oneLine) {
        // 等 shell 读完脚本行再发哨兵（多行脚本/交互式程序仍可能吃掉它，靠超时兜底）
        await new Promise((r) => setTimeout(r, 200));
        this.write(sessionId, markerCmd + '\n');
      }
      await new Promise((resolve) => {
        const deadline = Date.now() + timeout;
        const tick = setInterval(() => {
          if (session.closed) dead = '会话已断开';
          if (markerLine.test(buffer) || dead) {
            clearInterval(tick);
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            clearInterval(tick);
            resolve();
          }
        }, 120);
      });
      const m = markerLine.exec(buffer);
      const timedOut = !m;
      let out = timedOut ? buffer : buffer.slice(0, m.index);
      out = SshManager.stripAnsi(out);
      // 去掉终端回显的命令行（可能带提示符；单行形式结尾是 ;echo 哨兵）与结尾空行
      const rows = out.split('\n');
      const key = cmd.replace(/\s+/g, ' ').slice(0, 40);
      const echoAt = rows.findIndex((line, i) => i < 4 && line.replace(/\s+/g, ' ').trim().includes(key));
      if (echoAt >= 0) rows.splice(0, echoAt + 1);
      out = rows.join('\n').replace(/^\s*\n+/, '').replace(/\s+$/, '');
      return {
        ok: !timedOut && !dead,
        output: out.slice(-8000),
        timedOut,
        stillRunning: timedOut && !dead,
        dead: Boolean(dead),
        ms: Date.now() - startedAt,
      };
    } finally {
      this.removeListener('data', onData);
    }
  }

  /** 在已连接的会话上执行一条命令并收集输出（独立 channel，不影响 PTY；FTP/批量场景用） */
  async execOnSession(sessionId, command, { timeout = 60000 } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.client) throw new Error('会话不存在或已断开');
    const cmd = String(command || '').trim();
    if (!cmd) throw new Error('命令为空');
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const timer = setTimeout(() => reject(new Error(`执行超时（${Math.round(timeout / 1000)}s）`)), timeout);
      session.client.exec(cmd, { pty: false }, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          reject(new Error('命令执行失败：' + err.message));
          return;
        }
        let stdout = '';
        let stderr = '';
        stream.on('data', (chunk) => {
          if (stdout.length < 200000) stdout += chunk.toString('utf8');
        });
        stream.stderr.on('data', (chunk) => {
          if (stderr.length < 100000) stderr += chunk.toString('utf8');
        });
        stream.on('close', (code) => {
          clearTimeout(timer);
          resolve({
            ok: code === 0 || code == null,
            code: code == null ? 0 : code,
            stdout: stdout.slice(0, 12000),
            stderr: stderr.slice(0, 4000),
            ms: Date.now() - startedAt,
          });
        });
        stream.on('error', (e) => {
          clearTimeout(timer);
          reject(new Error('命令执行失败：' + e.message));
        });
      });
    });
  }

  async disconnect(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.audit({ action: 'ssh_disconnect', name: session.hostName });
    this.handleClose(session, '用户主动断开');
  }

  handleClose(session, reason) {
    if (!session || session.closed) return;
    session.closed = true;
    this.emit('status', { sessionId: session.id, status: 'closed', message: reason, hostName: session.hostName, hostId: session.hostId });
    this.cleanup(session);
  }

  cleanup(session) {
    if (session.monitorTimer) clearInterval(session.monitorTimer);
    session.monitorTimer = null;

    for (const tunnel of session.tunnels.values()) {
      try {
        if (tunnel.server) tunnel.server.close();
      } catch {}
      try {
        for (const socket of tunnel.sockets || []) socket.destroy();
      } catch {}
      try {
        if (tunnel.type === 'remote' && session.client) session.client.unforwardIn(tunnel.bindHost || '127.0.0.1', tunnel.actualPort || tunnel.rport, () => {});
      } catch {}
    }
    session.tunnels.clear();

    if (session.recording) {
      try {
        session.recording.stream.end();
      } catch {}
      session.recording = null;
    }
    if (session.sftp) {
      try {
        session.sftp.end();
      } catch {}
      session.sftp = null;
    }
    try {
      if (session.stream) session.stream.end();
    } catch {}
    try {
      if (session.client) session.client.end();
    } catch {}
    for (const jump of session.jumps) {
      try {
        jump.end();
      } catch {}
    }
    session.jumps = [];
    session.stream = null;
    session.client = null;
    this.sessions.delete(session.id);
  }

  async getSftp(session) {
    if (!session || !session.client) throw new Error('会话未连接');
    if (session.sftp) return session.sftp;
    session.sftp = await new Promise((resolve, reject) => {
      session.client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
    });
    return session.sftp;
  }

  async sftpHome(sessionId) {
    const session = this.sessions.get(sessionId);
    const sftp = await this.getSftp(session);
    const home = await new Promise((resolve) => sftp.realpath('.', (err, p) => resolve(err ? '/' : p)));
    return home;
  }

  async sftpList(sessionId, remotePath) {
    const session = this.sessions.get(sessionId);
    const sftp = await this.getSftp(session);
    const target = remotePath || '.';
    const list = await new Promise((resolve, reject) => {
      sftp.readdir(target, (err, items) => (err ? reject(new Error(`读取目录失败：${err.message}`)) : resolve(items)));
    });
    const entries = list
      .filter((item) => item.filename !== '.' && item.filename !== '..')
      .map((item) => {
        const attrs = item.attrs || {};
        const mode = attrs.mode || 0;
        const dir = isDirMode(mode);
        const link = (mode & 0o170000) === S_IFLNK;
        return {
          name: item.filename,
          path: joinRemote(target, item.filename),
          isDir: dir,
          isLink: link,
          size: attrs.size || 0,
          mtime: (attrs.mtime || 0) * 1000,
          mode: (mode & 0o777).toString(8).padStart(3, '0'),
          uid: attrs.uid,
          gid: attrs.gid,
          longname: item.longname || '',
        };
      })
      .sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name, 'zh-CN');
      });
    return { path: target, parent: parentRemote(target), entries };
  }

  async sftpMkdir(sessionId, remotePath) {
    const session = this.sessions.get(sessionId);
    const sftp = await this.getSftp(session);
    const parts = String(remotePath).split('/').filter(Boolean);
    let cur = remotePath.startsWith('/') ? '' : '.';
    for (const part of parts) {
      cur = cur === '/' ? `/${part}` : `${cur}/${part}`;
      await new Promise((resolve, reject) => {
        sftp.mkdir(cur, (err) => {
          if (err && !/Failure|already exists/i.test(err.message || '')) reject(err);
          else resolve();
        });
      });
    }
    return true;
  }

  async sftpRemove(sessionId, remotePath) {
    const session = this.sessions.get(sessionId);
    const sftp = await this.getSftp(session);
    const stat = await new Promise((resolve) => sftp.stat(remotePath, (err, st) => resolve(err ? null : st)));
    if (stat && isDirMode(stat.mode)) {
      await new Promise((resolve, reject) => sftp.rmdir(remotePath, (err) => (err ? reject(err) : resolve())));
    } else {
      await new Promise((resolve, reject) => sftp.unlink(remotePath, (err) => (err ? reject(err) : resolve())));
    }
    return true;
  }

  async sftpRename(sessionId, from, to) {
    const session = this.sessions.get(sessionId);
    const sftp = await this.getSftp(session);
    await new Promise((resolve, reject) => sftp.rename(from, to, (err) => (err ? reject(err) : resolve())));
    return true;
  }

  async sftpChmod(sessionId, remotePath, mode) {
    const session = this.sessions.get(sessionId);
    const sftp = await this.getSftp(session);
    const modeStr = String(mode || '').trim();
    if (!/^[0-7]{3,4}$/.test(modeStr)) throw new Error('权限格式应为三位或四位八进制，如 644 / 755');
    const value = parseInt(modeStr, 8);
    await new Promise((resolve, reject) => sftp.chmod(remotePath, value, (err) => (err ? reject(err) : resolve())));
    return true;
  }

  async sftpRead(sessionId, remotePath) {
    const session = this.sessions.get(sessionId);
    const sftp = await this.getSftp(session);
    const max = this.settings.get('sftp.editorMaxSize', 2 * 1024 * 1024);
    const st = await new Promise((resolve, reject) => sftp.stat(remotePath, (err, s) => (err ? reject(err) : resolve(s))));
    if (st.size > max) throw new Error(`文件超过 ${Math.round(max / 1024)}KB，无法在编辑器打开`);
    const buf = await new Promise((resolve, reject) =>
      sftp.readFile(remotePath, (err, data) => (err ? reject(err) : resolve(data)))
    );
    return buf.toString('utf8');
  }

  async sftpWrite(sessionId, remotePath, content) {
    const session = this.sessions.get(sessionId);
    const sftp = await this.getSftp(session);
    await new Promise((resolve, reject) =>
      sftp.writeFile(remotePath, Buffer.from(String(content), 'utf8'), (err) => (err ? reject(err) : resolve()))
    );
    return true;
  }

  async sftpDownload(sessionId, remotePath, localPath) {
    const session = this.sessions.get(sessionId);
    const sftp = await this.getSftp(session);
    const name = path.basename(remotePath);
    let lastEmit = 0;
    await new Promise((resolve, reject) => {
      sftp.fastGet(
        remotePath,
        localPath,
        {
          step: (transferred, chunk, total) => {
            const now = Date.now();
            if (now - lastEmit > 180) {
              lastEmit = now;
              this.emit('transfer', {
                sessionId,
                direction: 'download',
                name,
                transferred,
                total,
                percent: total ? Math.round((transferred / total) * 100) : 0,
                status: transferred >= total ? 'done' : 'running',
              });
            }
          },
        },
        (err) => (err ? reject(new Error(`下载失败：${err.message}`)) : resolve())
      );
    });
    this.emit('transfer', { sessionId, direction: 'download', name, transferred: 1, total: 1, percent: 100, status: 'done' });
    return true;
  }

  async sftpUpload(sessionId, localPaths, remoteDir) {
    const session = this.sessions.get(sessionId);
    const sftp = await this.getSftp(session);
    for (const localPath of localPaths) {
      const name = path.basename(localPath);
      const remotePath = joinRemote(remoteDir, name);
      const total = (await fsp.stat(localPath)).size;
      let lastEmit = 0;
      await new Promise((resolve, reject) => {
        sftp.fastPut(
          localPath,
          remotePath,
          {
            step: (transferred) => {
              const now = Date.now();
              if (now - lastEmit > 180) {
                lastEmit = now;
                this.emit('transfer', {
                  sessionId,
                  direction: 'upload',
                  name,
                  transferred,
                  total,
                  percent: total ? Math.round((transferred / total) * 100) : 0,
                  status: transferred >= total ? 'done' : 'running',
                });
              }
            },
          },
          (err) => (err ? reject(new Error(`上传 ${name} 失败：${err.message}`)) : resolve())
        );
      });
      this.emit('transfer', { sessionId, direction: 'upload', name, transferred: total, total, percent: 100, status: 'done' });
    }
    return true;
  }

  // ---------- 端口转发 ----------
  async createTunnel(sessionId, spec) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.client) throw new Error('会话未连接');
    const tunnel = {
      id: crypto.randomUUID().slice(0, 8),
      type: spec.type || 'local',
      lhost: spec.lhost || '127.0.0.1',
      lport: Number(spec.lport) || 0,
      rhost: spec.rhost || '127.0.0.1',
      rport: Number(spec.rport) || 0,
      bindHost: spec.bindHost || '127.0.0.1',
      createdAt: Date.now(),
      connections: 0,
    };

    if (tunnel.type === 'remote') {
      const actual = await new Promise((resolve, reject) => {
        session.client.forwardIn(tunnel.bindHost, tunnel.rport, (err, port) => (err ? reject(err) : resolve(port)));
      });
      tunnel.actualPort = actual;
    } else {
      const server = net.createServer((socket) => {
        tunnel.connections += 1;
        if (!tunnel.sockets) tunnel.sockets = new Set();
        tunnel.sockets.add(socket);
        socket.on('close', () => tunnel.sockets.delete(socket));
        if (tunnel.type === 'dynamic') {
          handleSocks5Connection(socket, session.client);
          return;
        }
        session.client.forwardOut(socket.remoteAddress || '127.0.0.1', socket.remotePort || 0, tunnel.rhost, tunnel.rport, (err, stream) => {
          if (err) {
            socket.destroy();
            return;
          }
          socket.pipe(stream).pipe(socket);
          stream.on('error', () => socket.destroy());
          socket.on('error', () => stream.destroy());
        });
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(tunnel.lport, tunnel.lhost, () => resolve());
      });
      tunnel.actualPort = server.address().port;
      tunnel.server = server;
    }

    session.tunnels.set(tunnel.id, tunnel);
    this.audit({ action: 'tunnel_create', name: session.hostName, detail: `${tunnel.type} ${tunnel.lhost}:${tunnel.actualPort}` });
    return this.serializeTunnel(tunnel);
  }

  serializeTunnel(t) {
    return {
      id: t.id,
      type: t.type,
      lhost: t.lhost,
      lport: t.lport,
      rhost: t.rhost,
      rport: t.rport,
      bindHost: t.bindHost,
      actualPort: t.actualPort,
      connections: t.connections || 0,
      createdAt: t.createdAt,
    };
  }

  listTunnels(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    return Array.from(session.tunnels.values()).map((t) => this.serializeTunnel(t));
  }

  async closeTunnel(sessionId, tunnelId) {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const tunnel = session.tunnels.get(tunnelId);
    if (!tunnel) return false;
    if (tunnel.server) {
      try {
        tunnel.server.close();
      } catch {}
    }
    for (const socket of tunnel.sockets || []) {
      try {
        socket.destroy();
      } catch {}
    }
    if (tunnel.type === 'remote' && session.client) {
      try {
        session.client.unforwardIn(tunnel.bindHost, tunnel.actualPort || tunnel.rport, () => {});
      } catch {}
    }
    session.tunnels.delete(tunnelId);
    return true;
  }

  // ---------- 资源监控 ----------
  startMonitor(session) {
    if (session.monitorTimer) return;
    const interval = clamp(this.settings.get('monitor.interval', 3000), 1000, 30000);
    const tick = () => this.collectMonitor(session).catch(() => {});
    session.monitorTimer = setInterval(tick, interval);
    tick();
  }

  stopMonitor(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.monitorTimer) clearInterval(session.monitorTimer);
    session.monitorTimer = null;
    return true;
  }

  async collectMonitor(session) {
    if (!session.client || session.closed) return;
    const cmd = [
      "printf '@@CPU\\n'; head -n1 /proc/stat",
      "printf '@@MEM\\n'; cat /proc/meminfo",
      "printf '@@DISK\\n'; df -kP / 2>/dev/null",
      "printf '@@LOAD\\n'; cat /proc/loadavg",
      "printf '@@UP\\n'; cat /proc/uptime",
      "printf '@@HOST\\n'; hostname",
      "printf '@@OS\\n'; uname -sr",
      "printf '@@CORES\\n'; nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null",
    ].join('; ');

    const raw = await new Promise((resolve) => {
      session.client.exec(cmd, { pty: false }, (err, stream) => {
        if (err) {
          resolve(null);
          return;
        }
        let out = '';
        stream.on('data', (d) => {
          if (out.length < 65536) out += d.toString('utf8');
        });
        stream.on('close', () => resolve(out));
        stream.on('error', () => resolve(null));
      });
    });
    if (!raw) return;

    const section = (name) => {
      const re = new RegExp(`@@${name}\\n([\\s\\S]*?)(?=@@[A-Z]+\\n|$)`);
      const m = raw.match(re);
      return m ? m[1].trim() : '';
    };

    const cpuLine = section('CPU').split('\n')[0] || '';
    const cpuNums = cpuLine.trim().split(/\s+/).slice(1).map(Number);
    let cpuPercent = null;
    if (cpuNums.length >= 4) {
      const idle = (cpuNums[3] || 0) + (cpuNums[4] || 0);
      const total = cpuNums.slice(0, 8).reduce((a, b) => a + (Number(b) || 0), 0);
      if (session.monitorPrev) {
        const dTotal = total - session.monitorPrev.total;
        const dIdle = idle - session.monitorPrev.idle;
        if (dTotal > 0) cpuPercent = Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 1000) / 10));
      }
      session.monitorPrev = { total, idle };
    }

    const memMap = {};
    for (const line of section('MEM').split('\n')) {
      const m = line.match(/^(\w+):\s+(\d+)/);
      if (m) memMap[m[1]] = Number(m[2]) * 1024;
    }
    const memTotal = memMap.MemTotal || 0;
    const memAvailable = memMap.MemAvailable !== undefined ? memMap.MemAvailable : (memMap.MemFree || 0) + (memMap.Buffers || 0) + (memMap.Cached || 0);
    const memUsed = Math.max(0, memTotal - memAvailable);
    const swapTotal = memMap.SwapTotal || 0;
    const swapUsed = Math.max(0, swapTotal - (memMap.SwapFree || 0));

    const diskLines = section('DISK').split('\n').filter(Boolean);
    let disk = null;
    if (diskLines.length >= 2) {
      const cols = diskLines[diskLines.length - 1].trim().split(/\s+/);
      if (cols.length >= 4) {
        disk = {
          fs: cols[0],
          total: Number(cols[1]) * 1024,
          used: Number(cols[2]) * 1024,
          available: Number(cols[3]) * 1024,
          percent: parseInt(String(cols[4]).replace('%', ''), 10) || 0,
          mount: cols[5] || '/',
        };
      }
    }

    const load = section('LOAD').split(/\s+/).slice(0, 3).map(Number);
    const uptime = Number((section('UP').split(/\s+/)[0] || '0')) * 1000;

    this.emit('monitor', {
      sessionId: session.id,
      data: {
        cpu: cpuPercent,
        cores: Number(section('CORES')) || 0,
        mem: { total: memTotal, used: memUsed, percent: memTotal ? Math.round((memUsed / memTotal) * 1000) / 10 : 0 },
        swap: { total: swapTotal, used: swapUsed, percent: swapTotal ? Math.round((swapUsed / swapTotal) * 1000) / 10 : 0 },
        disk,
        load: { one: load[0] || 0, five: load[1] || 0, fifteen: load[2] || 0 },
        uptime,
        hostname: section('HOST'),
        os: section('OS'),
        at: Date.now(),
      },
    });
  }

  // ---------- 会话录制 ----------
  toggleRecording(sessionId, enabled) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('会话不存在');
    if (!enabled) {
      if (session.recording) {
        try {
          session.recording.stream.end();
        } catch {}
        session.recording = null;
      }
      return { recording: false };
    }
    if (session.recording) return { recording: true, file: session.recording.file };
    const dir = this.recordingDir;
    if (!dir) throw new Error('未配置录制目录');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `session-${new Date().toISOString().replace(/[:.]/g, '-')}.cast`);
    const stream = fs.createWriteStream(file, { flags: 'a' });
    const header = { version: 2, width: 120, height: 32, timestamp: Math.floor(Date.now() / 1000), title: session.hostName };
    stream.write(`${JSON.stringify(header)}\n`);
    session.recording = { file, stream, startedAt: Date.now() };
    return { recording: true, file };
  }

  writeRecording(session, text, type = 'o') {
    if (!session.recording) return;
    const t = (Date.now() - session.recording.startedAt) / 1000;
    session.recording.stream.write(`${JSON.stringify([Number(t.toFixed(3)), type, text])}\n`);
  }

  /** 正在录制中的文件路径（设置页标记「录制中」用） */
  activeRecordingFiles() {
    const files = [];
    for (const session of this.sessions.values()) {
      if (session.recording && session.recording.file) files.push(session.recording.file);
    }
    return files;
  }

  /** 把录制流刷到磁盘，回放前确保读到最新内容 */
  flushRecordings() {
    for (const session of this.sessions.values()) {
      const rec = session.recording;
      if (!rec || !rec.stream) continue;
      try {
        if (typeof rec.stream.flush === 'function') rec.stream.flush();
        else fs.fsyncSync(rec.stream.fd);
      } catch {}
    }
  }

  // ---------- 批量执行 ----------
  async bulkExec(hosts, command, { concurrency = 4, timeout = 60000 } = {}) {
    const results = [];
    const queue = hosts.slice();
    const worker = async () => {
      while (queue.length) {
        const host = queue.shift();
        const startedAt = Date.now();
        const item = { hostId: host.id, name: host.name || host.host, host: host.host, ok: false, code: null, stdout: '', stderr: '', error: '', duration: 0 };
        let emitClient = null;
        let jumpClients = [];
        try {
          const hopHosts = Array.isArray(host.jumpHosts) ? host.jumpHosts.filter(Boolean) : [];
          let sock = null;
          if (hopHosts.length) {
            const chain = await this.connectThroughJumps(hopHosts, host, this.settings);
            jumpClients = chain.jumpClients;
            sock = chain.sock;
          }
          const cfg = buildClientConfig(host, this.settings);
          if (sock) cfg.sock = sock;
          const client = await connectOnce({ ...cfg, keepaliveInterval: 0 });
          emitClient = client;
          const out = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`执行超时（${timeout / 1000}s）`)), timeout);
            client.exec(command, { pty: false }, (err, stream) => {
              if (err) {
                clearTimeout(timer);
                reject(err);
                return;
              }
              let stdout = '';
              let stderr = '';
              stream.on('data', (d) => {
                if (stdout.length < 200000) stdout += d.toString('utf8');
              });
              stream.stderr.on('data', (d) => {
                if (stderr.length < 100000) stderr += d.toString('utf8');
              });
              stream.on('close', (code) => {
                clearTimeout(timer);
                resolve({ stdout, stderr, code });
              });
              stream.on('error', (e) => {
                clearTimeout(timer);
                reject(e);
              });
            });
          });
          item.stdout = out.stdout;
          item.stderr = out.stderr;
          item.code = out.code;
          item.ok = out.code === 0;
        } catch (err) {
          item.error = err.message;
        } finally {
          try {
            if (emitClient) emitClient.end();
          } catch {}
          for (const jump of jumpClients) {
            try {
              jump.end();
            } catch {}
          }
          item.duration = Date.now() - startedAt;
          results.push(item);
          this.emit('bulk-progress', { done: results.length, total: hosts.length, item });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, 8)) }, worker));
    this.audit({ action: 'bulk_exec', detail: `${hosts.length} 台主机` });
    return results;
  }

  disconnectAll() {
    for (const session of Array.from(this.sessions.values())) {
      this.handleClose(session, '应用退出');
    }
  }
}

module.exports = { SshManager, buildClientConfig, openProxySocket };
