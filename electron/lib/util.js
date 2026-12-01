'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

/** 读取 JSON，文件不存在或损坏时返回 fallback */
async function readJson(file, fallback = null) {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function readJsonSync(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 原子写入：先写临时文件再 rename，避免断电/崩溃产生半截 JSON */
async function writeJsonAtomic(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const body = JSON.stringify(value, null, 2);
  await fsp.writeFile(tmp, body, { mode: 0o600 });
  await fsp.rename(tmp, file);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function randomId(prefix = '') {
  return `${prefix}${crypto.randomBytes(9).toString('hex')}`;
}

function clamp(n, min, max) {
  const v = Number(n);
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

function toBool(v, fallback = false) {
  if (typeof v === 'boolean') return v;
  if (v === '1' || v === 1 || v === 'true') return true;
  if (v === '0' || v === 0 || v === 'false') return false;
  return fallback;
}

function sanitizeText(v, max = 200) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, max);
}

/** 简易 semver 比较，支持 v 前缀与预发布后缀；返回 1 / 0 / -1 */
function compareVersions(a, b) {
  const parse = (v) => {
    const clean = String(v || '').trim().replace(/^v/i, '').split('+', 1)[0];
    const [core, pre] = clean.split('-', 2);
    const nums = core.split('.').map((x) => parseInt(x, 10) || 0);
    while (nums.length < 3) nums.push(0);
    return { nums: nums.slice(0, 3), pre: pre || '' };
  };
  /** 预发布标识逐段比较：数字段按数值比较，避免 beta.10 被当成小于 beta.2 */
  const comparePre = (a, b) => {
    if (!a && !b) return 0;
    if (!a) return 1;
    if (!b) return -1;
    const pa = a.split('.');
    const pb = b.split('.');
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
      const left = pa[i];
      const right = pb[i];
      if (left === undefined) return -1;
      if (right === undefined) return 1;
      if (left === right) continue;
      const ln = /^\d+$/.test(left);
      const rn = /^\d+$/.test(right);
      if (ln && rn) return Number(left) > Number(right) ? 1 : -1;
      if (ln) return -1;
      if (rn) return 1;
      return left > right ? 1 : -1;
    }
    return 0;
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] > pb.nums[i]) return 1;
    if (pa.nums[i] < pb.nums[i]) return -1;
  }
  return comparePre(pa.pre, pb.pre);
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  if (!base || typeof base !== 'object' || Array.isArray(base)) return patch;
  const out = { ...base };
  for (const key of Object.keys(patch)) {
    const pv = patch[key];
    if (pv && typeof pv === 'object' && !Array.isArray(pv) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = deepMerge(base[key], pv);
    } else if (pv !== undefined) {
      out[key] = pv;
    }
  }
  return out;
}

/** 串行互斥：用于 refresh_token 单飞、保险库写入等场景 */
function createMutex() {
  let chain = Promise.resolve();
  return function run(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
}

function truncate(str, max = 120) {
  const s = String(str || '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function isValidPort(port) {
  const p = Number(port);
  return Number.isInteger(p) && p >= 1 && p <= 65535;
}

module.exports = {
  readJson,
  readJsonSync,
  writeJsonAtomic,
  clone,
  randomId,
  clamp,
  toBool,
  sanitizeText,
  compareVersions,
  deepMerge,
  createMutex,
  truncate,
  isValidPort,
};
