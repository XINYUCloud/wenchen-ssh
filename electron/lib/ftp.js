'use strict';

/**
 * 轻量 FTP / FTPS 客户端（无第三方依赖）。
 * 支持：PWD / CWD / MKD / RMD / DELE / RNFR+RNTO / LIST(MLSD 优先) / RETR / STOR
 * 安全：默认明码 FTP；可选显式（AUTH TLS）或隐式（990）FTPS。
 *
 * 响应解析要点（踩过的坑）：
 * 服务器常把「150 开始传输」和「226 传输完成」写进同一个 TCP 包，
 * 早期实现把整个缓冲区当成一个响应（取最后一行），于是 150 被 226 覆盖，
 * MLSD 被误判为失败 → 再用已被消耗的数据连接发 LIST → 永久挂起。
 * 现在改为按行状态机解析，每个响应独立入队，命令与响应严格一一配对。
 */

const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_TIMEOUT = 20000;
const DEFAULT_DATA_TIMEOUT = 120000;

/** 带 FTP 响应码的错误，便于区分「命令不支持」与真实失败 */
class FtpReplyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FtpReplyError';
    this.code = code;
  }
}

function replyText(reply) {
  const text = String((reply && reply.message) || '')
    .replace(/^\d{3}[- ]?/gm, '')
    .trim();
  return text.slice(0, 200) || '未知错误';
}

class FtpClient {
  constructor(config) {
    const cfg = config || {};
    this.host = String(cfg.host || '').trim();
    this.port = Number(cfg.port) || 21;
    this.user = String(cfg.user || 'anonymous').trim() || 'anonymous';
    this.password = String(cfg.password || '');
    this.secure = ['none', 'explicit', 'implicit'].includes(cfg.secure) ? cfg.secure : 'none';
    this.timeout = Number(cfg.timeout) || DEFAULT_TIMEOUT;
    this.dataTimeout = Number(cfg.dataTimeout) || DEFAULT_DATA_TIMEOUT;
    this.socket = null;
    this.buffer = '';
    this.queue = [];
    this.waiter = null;
    this.multi = null;
    if (!this.host) throw new Error('FTP 地址不能为空');
  }

  _attach(socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => this._fail(this._netError(err)));
    socket.on('close', () => this._fail(new Error('连接已关闭')));
  }

  _netError(err) {
    const code = err && err.code;
    if (code === 'ECONNREFUSED') return new Error('连接被拒绝，请检查地址与端口');
    if (code === 'ENOTFOUND') return new Error('域名解析失败');
    if (code === 'ETIMEDOUT') return new Error('连接超时');
    if (code === 'ECONNRESET') return new Error('连接被服务器重置');
    return new Error(err && err.message ? err.message : '网络错误');
  }

  // ------------------------------------------------------------ 响应解析
  _onData(chunk) {
    this.buffer += chunk;
    this._parseReplies();
  }

  /** 逐行解析：单行「123 文本」/ 多行「123-…」…「123 结束」各自成为一个完整响应 */
  _parseReplies() {
    let guard = 0;
    while (guard < 2000) {
      guard += 1;
      const nl = this.buffer.indexOf('\n');
      if (nl < 0) return;
      let line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) continue;
      const m = /^(\d{3})([- ])/.exec(line);
      if (this.multi) {
        this.multi.lines.push(line);
        // 多行响应的结束行：同一码值 + 空格
        if (m && Number(m[1]) === this.multi.code && m[2] === ' ') {
          const reply = { code: this.multi.code, message: this.multi.lines.join('\n') };
          this.multi = null;
          this._push(reply);
        }
        continue;
      }
      if (!m) continue; // 个别服务器会插入无码文本行，忽略
      if (m[2] === '-') {
        this.multi = { code: Number(m[1]), lines: [line] };
        continue;
      }
      this._push({ code: Number(m[1]), message: line });
    }
  }

  _push(reply) {
    this.queue.push(reply);
    this._pump();
  }

  _pump() {
    if (!this.waiter || !this.queue.length) return;
    const waiter = this.waiter;
    this.waiter = null;
    clearTimeout(waiter.timer);
    waiter.resolve(this.queue.shift());
  }

  _fail(err) {
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  /** 丢弃残留响应，用于数据连接异常后的状态重同步 */
  _drainReplies() {
    this.queue = [];
    this.multi = null;
    this.buffer = this.buffer.includes('\r\n') ? '' : this.buffer;
  }

  _readReply(timeout = this.timeout) {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = null;
          reject(new Error('FTP 响应超时'));
        }
      }, timeout);
      this.waiter = { resolve, reject, timer };
    });
  }

  async _expect(codes, timeout) {
    const reply = await this._readReply(timeout);
    const list = Array.isArray(codes) ? codes : [codes];
    if (!list.includes(reply.code)) {
      throw new FtpReplyError(reply.code, 'FTP 错误（' + reply.code + '）：' + replyText(reply));
    }
    return reply;
  }

  async _command(cmd, codes, timeout) {
    if (!this.socket) throw new Error('FTP 未连接');
    this.socket.write(cmd + '\r\n');
    return this._expect(codes, timeout);
  }

  // ------------------------------------------------------------ 连接
  async connect() {
    await new Promise((resolve, reject) => {
      const socketFactory = () =>
        this.secure === 'implicit'
          ? tls.connect({ host: this.host, port: this.port, rejectUnauthorized: false })
          : net.connect({ host: this.host, port: this.port });
      let socket;
      try {
        socket = socketFactory();
      } catch (err) {
        reject(this._netError(err));
        return;
      }
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('连接 FTP 超时'));
      }, this.timeout);
      socket.once('connect', () => {
        clearTimeout(timer);
        this._attach(socket);
        resolve();
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(this._netError(err));
      });
    });

    await this._expect(220);
    if (this.secure === 'explicit') {
      await this._command('AUTH TLS', 234);
      const plain = this.socket;
      this.buffer = '';
      this.queue = [];
      this.multi = null;
      const secured = await new Promise((resolve, reject) => {
        const socket = tls.connect({ socket: plain, rejectUnauthorized: false }, () => resolve(socket));
        socket.once('error', (err) => reject(this._netError(err)));
      });
      plain.removeAllListeners('data');
      plain.removeAllListeners('error');
      this._attach(secured);
      // 数据连接同样加密（部分服务器拒绝 PBSZ/PROT，失败时不阻断）
      try {
        await this._command('PBSZ 0', 200);
        await this._command('PROT P', 200);
      } catch {}
    }

    const userReply = await this._command('USER ' + this.user, [230, 331]);
    if (userReply.code === 331) await this._command('PASS ' + this.password, [230, 202]);
    await this._command('TYPE I', 200);
    return true;
  }

  // ------------------------------------------------------------ 数据连接
  async _passive() {
    try {
      const reply = await this._command('PASV', 227);
      const match = /\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/.exec(reply.message);
      if (!match) throw new Error('bad pasv');
      return { host: this.host, port: Number(match[5]) * 256 + Number(match[6]) };
    } catch (err) {
      // PASV 被拒（部分服务器只开放 EPSV）
      const reply = await this._command('EPSV', 229);
      const match = /\(\|\|\|(\d+)\|\)/.exec(reply.message);
      if (!match) throw err instanceof FtpReplyError ? err : new Error('服务器不支持被动模式');
      return { host: this.host, port: Number(match[1]) };
    }
  }

  _dataConnect({ host, port }) {
    return new Promise((resolve, reject) => {
      const socket =
        this.secure === 'none'
          ? net.connect({ host, port })
          : tls.connect({ host, port, rejectUnauthorized: false });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('数据连接超时'));
      }, this.timeout);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.setTimeout(0);
        resolve(socket);
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(this._netError(err));
      });
    });
  }

  /**
   * 建立被动数据连接并发送传输命令，等待 125/150 预备响应。
   * 失败时立刻销毁数据连接，避免占用端口导致后续命令串台。
   */
  async _beginData(command) {
    const passive = await this._passive();
    const dataSocket = await this._dataConnect(passive);
    if (!this.socket) {
      dataSocket.destroy();
      throw new Error('FTP 未连接');
    }
    this.socket.write(command + '\r\n');
    const reply = await this._readReply();
    if (reply.code !== 125 && reply.code !== 150) {
      dataSocket.destroy();
      this._drainReplies();
      throw new FtpReplyError(reply.code, 'FTP 错误（' + reply.code + '）：' + replyText(reply));
    }
    return dataSocket;
  }

  /** 等最终响应（226/250 等）；数据已收到时超时不致命 */
  async _finishTransfer(codes = [226, 250]) {
    let reply;
    try {
      reply = await this._readReply(Math.min(this.timeout, 10000));
    } catch {
      return null;
    }
    if (!codes.includes(reply.code)) {
      if (reply.code >= 400) {
        throw new FtpReplyError(reply.code, 'FTP 错误（' + reply.code + '）：' + replyText(reply));
      }
    }
    return reply;
  }

  // ------------------------------------------------------------ 目录与文件
  async pwd() {
    const reply = await this._command('PWD', 257);
    const match = /"([^"]*)"/.exec(reply.message);
    return match ? match[1] : '/';
  }

  async cwd(dir) {
    await this._command('CWD ' + dir, 250);
    return this.pwd();
  }

  async mkdir(name) {
    await this._command('MKD ' + name, 257);
    return true;
  }

  /**
   * 删除文件或目录，返回 { removed }（删除的文件/目录数量）。
   * FTP 的 RMD 只能删空目录，非空时服务器返回 550；显式递归时先清空内容再删目录。
   */
  async remove(name, isDir, recursive = false) {
    const target = String(name || '');
    if (!isDir) {
      await this._command('DELE ' + target, [250, 200]);
      return { removed: 1 };
    }
    try {
      await this._command('RMD ' + target, [250, 200]);
      return { removed: 1 };
    } catch (err) {
      // 只有「非空」这类 550 才值得递归；权限不足等错误直接抛出
      if (!recursive || !(err instanceof FtpReplyError) || err.code !== 550) throw err;
    }

    const base = await this.pwd();
    let rows = [];
    try {
      rows = await this.list(target);
    } finally {
      // list 的 CWD 回退会改变服务器当前目录，恢复后再用相对路径递归
      if (base) await this.cwd(base).catch(() => {});
    }

    let removed = 0;
    for (const row of rows) {
      if (!row || !row.name) continue;
      const sub = target.replace(/\/+$/, '') + '/' + row.name;
      const result = await this.remove(sub, Boolean(row.dir), true);
      removed += result.removed || 1;
      if (base) await this.cwd(base).catch(() => {});
    }
    await this._command('RMD ' + target, [250, 200]);
    return { removed: removed + 1 };
  }

  /** SITE CHMOD（部分服务器禁用了该命令，会返回 5xx） */
  async chmod(pathName, mode) {
    const modeStr = String(mode || '').trim();
    if (!/^[0-7]{3,4}$/.test(modeStr)) throw new Error('权限格式应为三位或四位八进制，如 644 / 755');
    await this._command('SITE CHMOD ' + modeStr + ' ' + pathName, [200, 250]);
    return true;
  }

  async rename(from, to) {
    await this._command('RNFR ' + from, 350);
    await this._command('RNTO ' + to, 250);
    return true;
  }

  /** 取一次目录列表文本（每次都是全新的 PASV + 数据连接） */
  async _listing(command, dir) {
    const dataSocket = await this._beginData(command + (dir ? ' ' + dir : ''));
    const chunks = [];
    dataSocket.setEncoding('utf8');
    dataSocket.on('data', (chunk) => chunks.push(chunk));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        dataSocket.destroy();
        reject(new Error('读取目录数据超时'));
      }, this.timeout);
      const done = (err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      dataSocket.once('end', () => done());
      dataSocket.once('close', () => done());
      dataSocket.once('error', (err) => done(err));
    });
    await this._finishTransfer();
    return chunks.join('');
  }

  /**
   * 列目录：MLSD → LIST → CWD+LIST 三级回退。
   * 每级都重新建立被动连接，任一级失败不影响下一级。
   */
  async list(dir) {
    const attempts = [];
    const run = async (label, fn) => {
      try {
        return await fn();
      } catch (err) {
        attempts.push(label + '：' + err.message);
        this._drainReplies();
        return null;
      }
    };

    // 空目录的数据连接只返回 0 字节，此时 text 为空串——它是合法结果，不能当成"该级失败"。
    // 1) MLSD：带 type/size/modify，最准确
    let text = await run('MLSD', () => this._listing('MLSD', dir));
    if (text != null) {
      const rows = this._parseListing(text);
      if (rows.length || !String(text).trim()) return rows;
    }

    // 2) LIST：老服务器只支持 LIST
    text = await run('LIST', () => this._listing('LIST', dir));
    if (text != null) {
      const rows = this._parseListing(text);
      if (rows.length || !String(text).trim()) return rows;
    }

    // 3) CWD + LIST：不接受带路径参数的服务器
    if (dir) {
      const ok = await run('CWD', () => this._command('CWD ' + dir, 250));
      if (ok) {
        text = await run('LIST', () => this._listing('LIST', ''));
        if (text != null) return this._parseListing(text);
      }
    }

    throw new Error('无法读取目录列表（' + (attempts[attempts.length - 1] || '未知原因') + '）');
  }

  _parseListing(text) {
    const rows = [];
    for (const line of String(text || '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      // MLSD: type=file;size=123;modify=20260101120000; name
      if (line.includes('type=')) {
        const semi = line.indexOf(' ');
        if (semi < 0) continue;
        const facts = line.slice(0, semi);
        const name = line.slice(semi + 1).trim();
        if (!name || name === '.' || name === '..') continue;
        const type = /type=([^;]+)/.exec(facts);
        const size = /size=(\d+)/.exec(facts);
        const modify = /modify=(\d{8,14})/.exec(facts);
        rows.push({
          name,
          dir: type ? /dir/i.test(type[1]) : false,
          size: size ? Number(size[1]) : 0,
          modified: modify ? modify[1] : '',
        });
        continue;
      }
      // UNIX ls -l
      const unix = /^([\-dl])[rwxsStT\-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\w{3}\s+\d{1,2}\s+[\d:]{4,5}\s+(.+)$/.exec(line);
      if (unix) {
        const name = unix[3].trim();
        if (name === '.' || name === '..') continue;
        rows.push({ name, dir: unix[1] === 'd', size: Number(unix[2]) || 0, modified: '' });
        continue;
      }
      // Windows / IIS
      const win = /^(\d{2}-\d{2}-\d{2,4})\s+\d{1,2}:\d{2}[AP]M\s+(<DIR>|\d+)\s+(.+)$/i.exec(line);
      if (win) {
        const name = win[3].trim();
        if (name === '.' || name === '..') continue;
        rows.push({ name, dir: /<DIR>/i.test(win[2]), size: /<DIR>/i.test(win[2]) ? 0 : Number(win[2]) || 0, modified: '' });
      }
    }
    rows.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    return rows;
  }

  async download(remotePath, localPath) {
    const dataSocket = await this._beginData('RETR ' + remotePath);
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(localPath);
      const timer = setTimeout(() => {
        dataSocket.destroy();
        reject(new Error('下载超时'));
      }, this.dataTimeout);
      const done = (err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      dataSocket.pipe(out);
      out.on('finish', () => done());
      out.on('error', (err) => done(err));
      dataSocket.on('error', (err) => done(err));
    });
    await this._finishTransfer();
    return localPath;
  }

  /** 读取远端文件到内存（在线编辑用），超过 maxBytes 直接中断 */
  async readFile(remotePath, maxBytes = 4 * 1024 * 1024) {
    const limit = Number(maxBytes) || 4 * 1024 * 1024;
    const dataSocket = await this._beginData('RETR ' + remotePath);
    const chunks = [];
    let size = 0;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        dataSocket.destroy();
        reject(new Error('读取文件超时'));
      }, this.dataTimeout);
      const done = (err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      dataSocket.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          dataSocket.destroy();
          done(new Error('文件超过 ' + Math.round(limit / 1024 / 1024) + ' MB，请先下载再编辑'));
          return;
        }
        chunks.push(chunk);
      });
      dataSocket.once('end', () => done());
      dataSocket.once('close', () => done());
      dataSocket.once('error', (err) => done(err));
    });
    await this._finishTransfer();
    return Buffer.concat(chunks);
  }

  /** 用内存内容覆盖远端文件（保存编辑结果） */
  async writeFile(remotePath, content) {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
    if (body.length > 8 * 1024 * 1024) throw new Error('内容过大，无法在线保存');
    const dataSocket = await this._beginData('STOR ' + remotePath);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        dataSocket.destroy();
        reject(new Error('保存超时'));
      }, this.dataTimeout);
      const done = (err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      dataSocket.once('error', (err) => done(err));
      dataSocket.end(body, () => done());
    });
    await this._finishTransfer();
    return body.length;
  }

  async upload(localPath, remoteName) {
    const dataSocket = await this._beginData('STOR ' + (remoteName || path.basename(localPath)));
    await new Promise((resolve, reject) => {
      const input = fs.createReadStream(localPath);
      const timer = setTimeout(() => {
        input.destroy();
        dataSocket.destroy();
        reject(new Error('上传超时'));
      }, this.dataTimeout);
      const done = (err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      input.on('error', (err) => done(err));
      dataSocket.once('error', (err) => done(err));
      input.on('end', () => done());
      input.pipe(dataSocket);
    });
    await this._finishTransfer();
    return true;
  }

  async quit() {
    try {
      await this._command('QUIT', 221, 1500);
    } catch {}
    this.destroy();
  }

  destroy() {
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {}
      this.socket = null;
    }
  }
}

module.exports = { FtpClient, FtpReplyError };
