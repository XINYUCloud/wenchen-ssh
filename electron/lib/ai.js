'use strict';

/**
 * AI 助手底层能力：服务商预设、OpenAI 兼容的 Chat Completions、命令安全评估。
 * 不依赖第三方 SDK，直接走 fetch（Electron 33 自带 Node 20）。
 * 注意：AI 只能通过应用内的 SSH 会话操作服务器，不提供任何本机命令执行能力。
 */

const PRESETS = [
  { id: 'deepseek', label: 'DeepSeek 深度求索', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'] },
  { id: 'moonshot', label: 'Moonshot 月之暗面', baseUrl: 'https://api.moonshot.cn/v1', models: ['moonshot-v1-8k', 'moonshot-v1-32k', 'kimi-latest'] },
  { id: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-4-flash', 'glm-4-air', 'glm-4-plus'] },
  { id: 'dashscope', label: '阿里通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-plus', 'qwen-max', 'qwen-turbo'] },
  { id: 'siliconflow', label: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', models: ['Qwen/Qwen2.5-72B-Instruct', 'deepseek-ai/DeepSeek-V3'] },
  { id: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', models: [] },
];

function presetOf(id) {
  return PRESETS.find((p) => p.id === id) || null;
}

/** 解析实际使用的 baseUrl / model（用户可覆盖预设） */
function resolveEndpoint(cfg) {
  const s = cfg || {};
  const preset = presetOf(s.provider);
  const baseUrl = String(s.baseUrl || (preset && preset.baseUrl) || '').trim().replace(/\/+$/, '');
  const model = String(s.model || (preset && preset.models[0]) || '').trim();
  if (!baseUrl) throw new Error('尚未配置 AI 服务地址（设置 → AI）');
  if (!model) throw new Error('尚未配置 AI 模型（设置 → AI）');
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('AI 服务地址必须以 http(s):// 开头');
  return { baseUrl, model };
}

function errorText(status, body) {
  let msg = '';
  try {
    const json = JSON.parse(body);
    msg = (json.error && (json.error.message || json.error.code)) || json.message || json.msg || '';
  } catch {
    msg = String(body || '').slice(0, 200);
  }
  if (/invalid.*(api.?key|token)|unauthorized|401/i.test(msg) || status === 401) {
    return 'API Key 无效或已过期（HTTP ' + status + '）';
  }
  if (status === 402 || /insufficient|quota|balance/i.test(msg)) return '账户额度不足（HTTP ' + status + '）';
  if (status === 429) return '请求过于频繁或额度受限（HTTP 429）';
  if ([502, 503, 504].includes(status) && !msg) {
    return 'AI 服务网关异常（HTTP ' + status + '），请稍后重试或检查服务地址';
  }
  return 'AI 请求失败（HTTP ' + status + '）：' + (msg || '无返回内容');
}

/** 把 OpenAI 的 tool_calls 结构转成内部结构 */
function parseToolCalls(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((call, index) => {
      let args = {};
      try {
        args = JSON.parse(call.function && call.function.arguments ? call.function.arguments : '{}');
      } catch {
        args = { __raw: call.function && call.function.arguments };
      }
      return {
        id: call.id || 'call_' + index,
        name: String((call.function && call.function.name) || ''),
        args: args && typeof args === 'object' ? args : {},
      };
    })
    .filter((call) => call.name);
}

/** 仅取 baseUrl（模型列表等不需要指定模型） */
function resolveBase(cfg) {
  const s = cfg || {};
  const preset = presetOf(s.provider);
  const baseUrl = String(s.baseUrl || (preset && preset.baseUrl) || '').trim().replace(/\/+$/, '');
  if (!baseUrl) throw new Error('尚未配置 AI 服务地址（设置 → AI）');
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('AI 服务地址必须以 http(s):// 开头');
  return baseUrl;
}

/**
 * 带重试的 fetch：网络抖动/网关瞬断时自动重试一次，
 * 避免「工具或命令执行完再调模型时」因一次断线导致整轮不回复。
 * 超时（AbortError）与 HTTP 状态错误不重试。
 */
async function fetchWithRetry(url, init, tries = 2) {
  let lastErr;
  for (let i = 0; i < tries; i += 1) {
    try {
      return await fetch(url, init);
    } catch (err) {
      lastErr = err;
      if (err && err.name === 'AbortError') throw err;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 700));
    }
  }
  throw lastErr;
}

/**
 * 调用 OpenAI 兼容的 /chat/completions（非流式，用于风险判定等内部场景）。
 * 返回 { content, toolCalls: [{ id, name, args }], reasoning }
 */
async function chatCompletion({ cfg, apiKey, messages, tools, temperature = 0.3, timeoutMs = 90000 }) {
  const { baseUrl, model } = resolveEndpoint(cfg);
  if (!apiKey) throw new Error('尚未配置 API Key（设置 → AI）');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const body = { model, messages, temperature, stream: false };
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  let res;
  try {
    res = await fetchWithRetry(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey,
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('AI 请求超时，请检查网络或稍后重试');
    throw new Error('无法连接 AI 服务：' + (err && err.message ? err.message : '网络错误'));
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(errorText(res.status, text));
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('AI 返回内容无法解析（可能不是 OpenAI 兼容接口）');
  }
  const choice = (json.choices && json.choices[0]) || {};
  const message = choice.message || {};
  return {
    content: String(message.content || '').trim(),
    reasoning: String(message.reasoning_content || message.reasoning || '').trim(),
    toolCalls: parseToolCalls(message.tool_calls),
    usage: json.usage || null,
  };
}

/**
 * 流式对话（SSE）。逐段回调 onDelta / onReasoning，同时累积完整内容与工具调用。
 * 个别网关会忽略 stream:true 直接返回整包 JSON，这里做了兼容。
 */
async function chatCompletionStream({
  cfg,
  apiKey,
  messages,
  tools,
  temperature = 0.3,
  timeoutMs = 180000,
  onDelta,
  onReasoning,
  acceptPartial = false,
  idleMs = 30000,
}) {
  const { baseUrl, model } = resolveEndpoint(cfg);
  if (!apiKey) throw new Error('尚未配置 API Key（设置 → AI）');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const body = { model, messages, temperature, stream: true };
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  let res;
  try {
    res = await fetchWithRetry(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey,
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === 'AbortError') throw new Error('AI 请求超时，请检查网络或稍后重试');
    throw new Error('无法连接 AI 服务：' + (err && err.message ? err.message : '网络错误'));
  }
  try {
    if (!res.ok) {
      const text = await res.text();
      throw new Error(errorText(res.status, text));
    }
    const contentType = String(res.headers.get('content-type') || '');
    // 非 SSE（网关不支持流式）：退化为整包解析
    if (!/event-stream/i.test(contentType)) {
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error('AI 返回内容无法解析（可能不是 OpenAI 兼容接口）');
      }
      const message = (json.choices && json.choices[0] && json.choices[0].message) || {};
      const reasoning = String(message.reasoning_content || message.reasoning || '');
      const content = String(message.content || '');
      if (reasoning && onReasoning) onReasoning(reasoning);
      if (content && onDelta) onDelta(content);
      return { content, reasoning, toolCalls: parseToolCalls(message.tool_calls), usage: json.usage || null };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let reasoning = '';
    let sawDelta = false;
    let sawDone = false;
    let finishReason = '';
    let lastChunkAt = Date.now();
    let abortedByIdle = false;
    let readError = null;
    const toolAcc = new Map();
    // 流停滞看门狗：30 秒没收到任何字节就掐断并按「可重试」失败。
    // 否则半死不活的连接会让整轮挂在「仍在处理…」上直到整体超时。
    const idleWatch = setInterval(() => {
      if (Date.now() - lastChunkAt > idleMs) {
        abortedByIdle = true;
        try {
          controller.abort();
        } catch {}
      }
    }, Math.min(3000, Math.max(200, idleMs / 3)));
    try {
      for (;;) {
        const { done, value } = await reader.read();
        lastChunkAt = Date.now();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf('\n');
          if (!line || !line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            sawDone = true;
            continue;
          }
          let json;
          try {
            json = JSON.parse(payload);
          } catch {
            continue;
          }
          const choice = (json.choices && json.choices[0]) || {};
          if (choice.finish_reason) finishReason = String(choice.finish_reason);
          const delta = choice.delta || {};
          const whole = choice.message || {};
          const pieceReason = delta.reasoning_content || delta.reasoning || (!sawDelta ? whole.reasoning_content || whole.reasoning || '' : '');
          if (pieceReason) {
            reasoning += pieceReason;
            if (onReasoning) onReasoning(pieceReason);
          }
          // 有的网关把整段内容放在 message 里重发一遍，或在分片里发「累积快照」：
          // 直接累加会让同一段回答在气泡里出现两次，这里统一识别成增量
          let piece = '';
          if (typeof delta.content === 'string' && delta.content) {
            piece = delta.content;
          } else if (!sawDelta && typeof whole.content === 'string' && whole.content) {
            piece = whole.content;
          }
          if (piece) {
            sawDelta = true;
            if (content && piece.length > 8 && piece.startsWith(content)) {
              const addition = piece.slice(content.length);
              content = piece;
              if (addition && onDelta) onDelta(addition);
            } else {
              content += piece;
              if (onDelta) onDelta(piece);
            }
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              const index = call.index == null ? 0 : call.index;
              const cur = toolAcc.get(index) || { id: '', name: '', argsText: '' };
              if (call.id) cur.id = call.id;
              if (call.function && call.function.name) cur.name = call.function.name;
              if (call.function && typeof call.function.arguments === 'string') cur.argsText += call.function.arguments;
              toolAcc.set(index, cur);
            }
          }
        }
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        readError = abortedByIdle
          ? Object.assign(new Error('AI 响应停滞（' + Math.round(idleMs / 1000) + ' 秒没有数据）'), { retryable: true })
          : new Error('AI 请求超时，请检查网络或稍后重试');
      } else {
        // 读取中途连接被对端掐断（undici: terminated 等）——按可重试处理
        readError = Object.assign(new Error('AI 响应连接被中断' + (err && err.message ? '（' + err.message + '）' : '')), { retryable: true });
      }
    } finally {
      clearInterval(idleWatch);
    }
    const toolCalls = Array.from(toolAcc.keys())
      .sort((a, b) => a - b)
      .map((index) => {
        const item = toolAcc.get(index);
        let args = {};
        try {
          args = item.argsText ? JSON.parse(item.argsText) : {};
        } catch {
          args = { __raw: item.argsText };
        }
        return { id: item.id || 'call_' + index, name: String(item.name || ''), args: args && typeof args === 'object' ? args : {} };
      })
      .filter((call) => call.name);
    // 完整性判定：干净结束 = 收到 [DONE] 或 finish_reason；
    // 流被掐断时（都没收到）抛可重试错误，由上层重来一次（acceptPartial 时接受残缺结果）
    if (readError && !(acceptPartial && (content || reasoning || toolCalls.length))) throw readError;
    const cleanEnd = sawDone || Boolean(finishReason) || toolCalls.length > 0;
    if (!content && !reasoning && !toolCalls.length && !acceptPartial) {
      // 干净结束却什么都没返回，多半是网关抽风——按可重试处理
      throw Object.assign(new Error('AI 返回为空（连接可能被中断）'), { retryable: true });
    }
    if (!cleanEnd && !acceptPartial) {
      if (!content && !reasoning) {
        throw Object.assign(new Error('AI 返回为空（连接可能被中断）'), { retryable: true });
      }
      throw Object.assign(new Error('AI 响应在中途被截断'), { retryable: true, partial: true });
    }
    return { content, reasoning, toolCalls, finishReason };
  } finally {
    clearTimeout(timer);
    try {
      if (res.body && !res.body.locked) res.body.cancel().catch(() => {});
    } catch {}
  }
}

/** 从服务商的 /models 端点读取可用模型 */
async function listModels({ cfg, apiKey, timeoutMs = 20000 }) {
  const baseUrl = resolveBase(cfg);
  if (!apiKey) throw new Error('尚未配置 API Key（设置 → AI）');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchWithRetry(baseUrl + '/models', {
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === 'AbortError') throw new Error('读取模型列表超时');
    throw new Error('无法读取模型列表：' + (err && err.message ? err.message : '网络错误'));
  }
  clearTimeout(timer);
  const text = await res.text();
  if (!res.ok) throw new Error(errorText(res.status, text));
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('模型列表返回无法解析');
  }
  const rows = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
  const ids = rows.map((row) => String((row && (row.id || row.name || row.model)) || '')).filter(Boolean);
  const unique = Array.from(new Set(ids)).sort((a, b) => a.localeCompare(b));
  return { models: unique, count: unique.length };
}

/** 轻量连通性测试：一次最小对话 */
async function testConfig({ cfg, apiKey }) {
  const started = Date.now();
  const res = await chatCompletion({
    cfg,
    apiKey,
    messages: [
      { role: 'system', content: '你是连通性测试助手，请只回复“ok”。' },
      { role: 'user', content: 'ping' },
    ],
    temperature: 0,
    timeoutMs: 30000,
  });
  const { model } = resolveEndpoint(cfg);
  return { ok: true, model, ms: Date.now() - started, reply: res.content.slice(0, 80) };
}

/** 明显危险、即使在「助手审批」下也强制人工确认的模式 */
const DANGEROUS = [
  /rm\s+(-[a-z]*\s+)*-?[a-z]*r[a-z]*f?\s+\/(\s|$)/i,
  /\bmkfs(\.|\s)/i,
  /\bdd\s+if=/i,
  /\bformat\s+[a-z]:/i,
  /\b(shutdown|reboot|halt|poweroff)\b/i,
  /\binit\s+0\b/i,
  /:\(\)\s*\{/,
  />\s*\/dev\/sd/i,
  /\bdel\s+\/[sfq]\b/i,
  /\brd\s+\/s\b/i,
  /\breg\s+delete\b/i,
  /\b(userdel|drop\s+database|drop\s+table|truncate\s+table)\b/i,
  /\bchmod\s+-R\s+777\s+\//i,
  /\bgit\s+push\s+--force\b/i,
];

function isDangerous(command) {
  const cmd = String(command || '');
  return DANGEROUS.some((re) => re.test(cmd));
}

/**
 * 「助手审批」模式：让模型判断命令风险。
 * 只返回 allow=true 表示可以自动执行；任何异常/解析失败一律交回人工。
 */
async function judgeCommand({ cfg, apiKey, command, explanation, scope }) {
  if (isDangerous(command)) return { allow: false, reason: '命中高危命令规则，需人工确认' };
  try {
    const res = await chatCompletion({
      cfg,
      apiKey,
      temperature: 0,
      timeoutMs: 25000,
      messages: [
        {
          role: 'system',
          content:
            '你是命令安全审查器。判断给定命令是否可以「无人值守」直接执行：' +
            '只读查询、查看状态、日志、磁盘/内存信息、网络诊断等可以放行；' +
            '安装/卸载软件包、修改系统配置、删除或覆盖文件、重启服务、变更权限、写数据库、对外发送数据等一律不放行。' +
            '只输出一行 JSON：{"allow":true|false,"reason":"不超过30字的中文理由"}，不要输出其他内容。',
        },
        { role: 'user', content: '执行位置：' + scope + '\n命令：' + String(command || '').slice(0, 600) + '\n用途：' + String(explanation || '').slice(0, 300) },
      ],
    });
    const text = res.content || '';
    const match = /\{[\s\S]*\}/.exec(text);
    if (!match) return { allow: false, reason: '风险判断无有效结果' };
    const json = JSON.parse(match[0]);
    return { allow: json.allow === true, reason: String(json.reason || '').slice(0, 80) };
  } catch (err) {
    return { allow: false, reason: '风险判断失败：' + (err && err.message ? err.message : '未知错误') };
  }
}

module.exports = {
  PRESETS,
  presetOf,
  resolveEndpoint,
  resolveBase,
  chatCompletion,
  chatCompletionStream,
  listModels,
  testConfig,
  judgeCommand,
  isDangerous,
};
