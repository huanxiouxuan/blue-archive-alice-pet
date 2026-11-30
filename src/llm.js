/* LLM 客户端 —— 全项目**唯一**知道「OpenAI 兼容协议」长什么样的地方
 *
 * 设计参考 codeloom/src/app/client/llm.py，但有一处结构性差异值得说清：
 *   Python 版用 openai SDK，所以必须显式 `max_retries=0` 关掉 SDK 自带重试
 *   （SDK 的 2 次 × 自己的 2 次 = 4 次真实调用，账单和延迟都失控）。
 *   我们直接走 fetch，没有 SDK 这一层，重试次数只由本文件的 retry() 决定 ——
 *   少一个坑，但**也少了 SDK 帮我们做的兼容兜底**，所以解析要写得宽容些。
 *
 * 分层规矩（和 codeloom 一样，破了不会报错，只会烂）：
 *   - 本文件之上，任何地方都不许再出现 `fetch` + `/chat/completions` + `Bearer`
 *   - 上层只认识 LLMError 及其子类，不认识 HTTP 状态码
 *   - 想换成 GLM / 通义 / vLLM / Ollama，只改 baseUrl 和 model，不动这里
 */

'use strict';

// 记账：每一次真实调用都在这里落一次（见 _chatOnce 里的说明）。
// 放这儿而不是放调用方，是因为"调用方记得记"这件事一定会漏 ——
// agent 的工具循环、设置页的测试按钮、以后新加的入口，各有各的写法。
const usage = require('./usage');

const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_MAX_RETRIES = 2;
const MAX_ERR_BODY = 400;

/* ══════════════════════ 一、异常家族 ══════════════════════
 * 上层 `catch (e) { if (e.kind === 'auth') ... }` 就够，不必判断 HTTP 状态码。
 * kind 用字符串而不是 instanceof 判断，是因为跨模块（设置窗口、agent）传 Error
 * 时 instanceof 可能因模块实例不同而失效，kind 一定在。
 */

class LLMError extends Error {
  constructor(message, kind = 'llm') {
    super(message);
    this.name = 'LLMError';
    this.kind = kind;
  }
}

class LLMAuthError extends LLMError {
  constructor(m) { super(m, 'auth'); this.name = 'LLMAuthError'; }
}

class LLMRateLimitError extends LLMError {
  constructor(m, retryAfterMs) { super(m, 'rate_limit'); this.name = 'LLMRateLimitError'; this.retryAfterMs = retryAfterMs || 0; }
}

class LLMTimeoutError extends LLMError {
  constructor(m) { super(m, 'timeout'); this.name = 'LLMTimeoutError'; }
}

class LLMConnectionError extends LLMError {
  constructor(m) { super(m, 'connection'); this.name = 'LLMConnectionError'; }
}

class LLMBadRequestError extends LLMError {
  constructor(m) { super(m, 'bad_request'); this.name = 'LLMBadRequestError'; }
}

class LLMCancelledError extends LLMError {
  constructor(m) { super(m || '请求已取消', 'cancelled'); this.name = 'LLMCancelledError'; }
}

const RETRYABLE = new Set(['rate_limit', 'timeout', 'connection']);

/** 这类错误重试有意义吗？auth / bad_request 重试 N 次也是同样的结果，只是浪费。 */
function isRetryable(err) {
  return !!err && RETRYABLE.has(err.kind);
}

/** 给用户看的一句话（不带堆栈、不带 key、不超长）。 */
function humanMessage(err) {
  if (!err) return '未知错误';
  switch (err.kind) {
    case 'auth': return 'API Key 无效或没有权限，请在「AI 设置」里重新填写。';
    case 'rate_limit': return '请求太频繁，被服务端限流了，稍等一下再试。';
    case 'timeout': return '模型响应超时了，可能是网络慢或问题太长。';
    case 'connection': return '连不上模型服务，检查一下网络或 Base URL。';
    case 'bad_request': return '请求被服务端拒绝了（多半是模型名不对，或该模型不支持当前参数）。';
    case 'cancelled': return '请求已取消。';
    default: return String(err.message || err).slice(0, 200);
  }
}

/* ══════════════════════ 二、HTTP → 异常 ══════════════════════ */

/** 从错误响应体里挖一句人话。各家格式不同（OpenAI / DeepSeek / GLM），能挖到就挖。 */
function pickMessage(bodyText) {
  try {
    const j = JSON.parse(bodyText);
    const m = (j.error && j.error.message) || j.message || j.msg || j.detail;
    if (m) return String(m).slice(0, MAX_ERR_BODY);
  } catch (e) {
    // 不是 JSON（网关返回的 HTML 错误页），退化成原文截断
  }
  return String(bodyText || '').replace(/\s+/g, ' ').trim().slice(0, MAX_ERR_BODY);
}

function errFromStatus(status, bodyText, retryAfter) {
  const detail = pickMessage(bodyText);
  const tail = detail ? `：${detail}` : '';
  if (status === 401 || status === 403) return new LLMAuthError(`HTTP ${status}${tail}`);
  if (status === 429) return new LLMRateLimitError(`HTTP 429${tail}`, parseRetryAfter(retryAfter));
  if (status === 408 || status === 504) return new LLMTimeoutError(`HTTP ${status}${tail}`);
  if (status === 400 || status === 404 || status === 422) return new LLMBadRequestError(`HTTP ${status}${tail}`);
  if (status >= 500) return new LLMError(`上游服务错误 HTTP ${status}${tail}`, 'upstream');
  return new LLMError(`HTTP ${status}${tail}`);
}

function parseRetryAfter(v) {
  if (!v) return 0;
  const n = Number(v);
  if (Number.isFinite(n)) return n * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : 0;
}

/* ══════════════════════ 三、客户端 ══════════════════════ */

class OpenAICompatClient {
  /**
   * @param {{apiKey:string, baseUrl:string, model:string, thinking?:boolean, timeoutMs?:number, maxRetries?:number, prices?:object}} cfg
   *   prices 是自定义单价表（元/百万 token），透传给记账用；见 usage.js
   */
  constructor(cfg) {
    const c = cfg || {};
    this.apiKey = String(c.apiKey || '').trim();
    this.baseUrl = normalizeBaseUrl(c.baseUrl);
    this.model = String(c.model || 'deepseek-flash').trim();
    this.thinking = !!c.thinking;
    this.prices = (c.prices && typeof c.prices === 'object') ? c.prices : null;
    this.timeoutMs = Number(c.timeoutMs) > 0 ? Number(c.timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.maxRetries = Number.isFinite(Number(c.maxRetries)) ? Math.max(0, Number(c.maxRetries)) : DEFAULT_MAX_RETRIES;
  }

  /** 端点地址。baseUrl 结尾的斜杠先剥掉，避免拼出 //chat/completions。 */
  endpoint() {
    return this.baseUrl + '/chat/completions';
  }

  /**
   * 思考模式的开关。
   * ★ 只对 deepseek 系模型发：别的端点收到不认识的顶层字段可能直接 400，
   *   而 400 是「重试也没用」的那类错误，用户会以为是自己 key 填错了。
   * ★ 关闭时也要显式发 disabled，不能靠「不传」——不传只是走服务端默认，
   *   而服务端默认值会变（codeloom 实测：同一任务开/关思考输出 token 77 → 12）。
   */
  extraBody() {
    if (!/deepseek/i.test(this.model)) return {};
    return { thinking: { type: this.thinking ? 'enabled' : 'disabled' } };
  }

  _headers() {
    return {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + this.apiKey
    };
  }

  /**
   * 发一次 POST。只负责「拿到 response」，body 由调用方消费 ——
   * 因为流式和非流式对超时的要求不一样（见 stream() 注释）。
   */
  async _send(payload, { signal, timeoutMs } = {}) {
    const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.timeoutMs;
    const ctrl = new AbortController();
    const state = { timedOut: false };
    const timer = setTimeout(() => { state.timedOut = true; ctrl.abort(); }, ms);
    const onAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) { clearTimeout(timer); throw new LLMCancelledError(); }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const release = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    let res;
    try {
      res = await fetch(this.endpoint(), {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify(payload),
        signal: ctrl.signal
      });
    } catch (e) {
      release();
      throw wrapFetchError(e, state, ms);
    }
    return { res, release, state };
  }

  /**
   * 非流式一轮调用（**自带重试**）。
   *
   * ★ 重试放在这里而不是让调用方包一层，是因为「调用方忘了包」和
   *   「包了两层」都会出问题：前者 429 直接失败，后者 3×3=9 次真实调用、
   *   账单和等待时间都翻倍 —— 这正是 codeloom 里 SDK 重试叠乘的同一个坑。
   *   收进内部之后，重试次数只有一个来源：配置里的 maxRetries。
   *
   * @returns {Promise<{text:string, toolCalls:Array<{id:string,name:string,arguments:string}>, usage:Object, finishReason:string|null, latencyMs:number, model:string}>}
   */
  async chat(opts = {}) {
    const attempts = Number.isFinite(opts.retries) ? Math.max(0, opts.retries) : this.maxRetries;
    let last = null;
    for (let i = 0; i <= attempts; i++) {
      try {
        return await this._chatOnce(opts);
      } catch (e) {
        last = ensureLLMError(e);
        if (!isRetryable(last) || i === attempts) break;
        if (opts.signal && opts.signal.aborted) break;
        const wait = last.kind === 'rate_limit' && last.retryAfterMs
          ? Math.min(last.retryAfterMs, 8000)
          : Math.min(400 * Math.pow(2, i), 4000);
        await sleep(wait, opts.signal);
      }
    }
    throw last;
  }

  async _chatOnce({ messages, tools, maxTokens, temperature, signal, timeoutMs } = {}) {
    const started = Date.now();
    const payload = this._payload({ messages, tools, maxTokens, temperature });
    const { res, release } = await this._send(payload, { signal, timeoutMs });
    try {
      const raw = await res.text();
      if (!res.ok) throw errFromStatus(res.status, raw, res.headers.get('retry-after'));
      let data;
      try {
        data = JSON.parse(raw);
      } catch (e) {
        throw new LLMError('响应不是合法 JSON：' + String(raw).slice(0, 200), 'bad_response');
      }
      const parsed = this._parse(data, Date.now() - started);
      /* ★ 记账点：**只有走到这里才算一次真实花钱的调用**。
       *   放在 _chatOnce 而不是 chat() 的外面，是因为 chat() 自带重试 ——
       *   每一次重试都是服务端真收的钱，记在最内层才一笔不漏。
       *   （放在 chat() 外层的话，重试 2 次的调用只会记 1 次，账会少一半。）
       * ★ 记账失败绝不影响聊天：try 住，宁可贵不了，也不能让用户发不出消息。 */
      try {
        usage.record({
          model: parsed.model,
          promptTokens: parsed.usage.promptTokens,
          completionTokens: parsed.usage.completionTokens,
          cfg: { prices: this.prices }
        });
      } catch (e) { /* 记账是旁路，坏了就当没这功能 */ }
      return parsed;
    } catch (e) {
      throw ensureLLMError(e);
    } finally {
      release();
    }
  }

  _payload({ messages, tools, maxTokens, temperature }) {
    const body = { model: this.model, messages, ...this.extraBody() };
    if (maxTokens) body.max_tokens = maxTokens;
    if (temperature != null) body.temperature = temperature;
    // ★ tools 是请求的**顶层参数**，不在 messages 里，所以每一轮都要传。
    //   少传一轮，模型那一轮就像忘了自己会用工具。
    // ★ 空数组不能传：部分 provider 见 tools=[] 直接 400。
    if (Array.isArray(tools) && tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    return body;
  }

  _parse(data, latencyMs) {
    const choice = (data.choices && data.choices[0]) || {};
    const msg = choice.message || {};
    const usage = data.usage || {};
    return {
      text: typeof msg.content === 'string' ? msg.content : '',
      // ★ arguments 是 JSON **字符串**，不是对象。SDK 原样给的就是字符串，
      //   「解析 + 校验」是 tools.dispatch 的职责，不是这一层的。
      toolCalls: (msg.tool_calls || []).map((tc) => ({
        id: String(tc.id || ''),
        name: String((tc.function && tc.function.name) || ''),
        arguments: (tc.function && tc.function.arguments) || '{}'
      })),
      usage: {
        promptTokens: Number(usage.prompt_tokens) || 0,
        completionTokens: Number(usage.completion_tokens) || 0,
        totalTokens: Number(usage.total_tokens) || 0
      },
      finishReason: choice.finish_reason || null,
      latencyMs,
      model: data.model || this.model
    };
  }

  /**
   * 流式调用：逐块产出正文增量。
   *
   * ★ 这里**不记账**：非流式的 _chatOnce 才记（见那里的说明）。
   *   流式的 token 数藏在最后的 usage 帧里，各家放的位置还不一样，
   *   而本项目目前没有任何地方用流式 —— 真要用了，先把这块补上。
   *
   * ★ 为什么超时不能只覆盖「拿到响应头」：
   *   非流式请求的响应头是在**模型生成完之后**才回来的，所以 header 级超时
   *   约等于整体超时；但流式的响应头立刻返回，body 一点点挤出来 ——
   *   只给 header 计时等于没有超时，上游卡住时这里会永远等下去。
   *   所以本方法自己接管计时器，直到流真正读完才算结束。
   *
   * @returns {AsyncGenerator<string>}
   */
  async *stream({ messages, maxTokens, temperature, signal, timeoutMs } = {}) {
    const started = Date.now();
    const payload = this._payload({ messages, maxTokens, temperature });
    const { res, release } = await this._send(payload, { signal, timeoutMs });
    let reader = null;
    try {
      if (!res.ok) {
        const raw = await res.text();
        throw errFromStatus(res.status, raw, res.headers.get('retry-after'));
      }
      if (!res.body) throw new LLMError('该运行时不支持流式响应（没有 response.body）', 'unsupported');

      reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        // SSE 以空行分帧；块边界可能正好切在 \n\n 中间，所以留着残余继续拼
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const delta = parseSSEFrame(frame);
          if (delta === DONE) return;
          if (delta) yield delta;
        }
      }
      // 流结束但还有残余（有些网关最后一帧不带空行）
      const tail = parseSSEFrame(buf);
      if (tail && tail !== DONE) yield tail;
    } catch (e) {
      throw ensureLLMError(e);
    } finally {
      // ★ 必须显式关 reader：调用方中途 break（比如宠物窗口被关了）时，
      //   for-await 不会自动取消，上游连接会泄漏，而且模型还在继续生成 —— 白花钱。
      if (reader) {
        try { await reader.cancel(); } catch (e) { /* 关流失败不影响主流程 */ }
      }
      release();
      void started;
    }
  }

  /**
   * 带退避重试的封装。只重试「重试有意义」的那几类错误（限流 / 超时 / 连不上）。
   * 401 重试 3 次还是 401，只会让用户多等几秒 —— 所以立刻抛。
   */
  async withRetry(fn, { signal } = {}) {
    let last = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await fn();
      } catch (e) {
        last = ensureLLMError(e);
        if (!isRetryable(last) || attempt === this.maxRetries) break;
        if (signal && signal.aborted) break;
        const wait = last.kind === 'rate_limit' && last.retryAfterMs
          ? Math.min(last.retryAfterMs, 8000)
          : Math.min(400 * Math.pow(2, attempt), 4000);
        await sleep(wait, signal);
      }
    }
    throw last;
  }
}

/* ══════════════════════ 四、工具函数 ══════════════════════ */

const DONE = Symbol('done');

function parseSSEFrame(frame) {
  const lines = String(frame).split('\n');
  const parts = [];
  let sawDone = false;
  for (const line of lines) {
    if (!line.startsWith('data:')) continue; // 注释帧 `: ping` 直接跳过
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === '[DONE]') { sawDone = true; break; }
    try {
      const j = JSON.parse(data);
      const ch = (j.choices && j.choices[0]) || {};
      const d = ch.delta || {};
      if (typeof d.content === 'string' && d.content) parts.push(d.content);
    } catch (e) {
      // 半帧或非 JSON 心跳，丢掉即可
    }
  }
  if (sawDone) return DONE;
  return parts.join('');
}

function wrapFetchError(e, state, ms) {
  const name = e && e.name;
  if (state && state.timedOut) return new LLMTimeoutError(`请求超过 ${Math.round(ms / 1000)} 秒没有响应`);
  if (name === 'AbortError') return new LLMCancelledError();
  const cause = (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || String(e);
  return new LLMConnectionError('网络请求失败：' + String(cause).slice(0, 200));
}

function ensureLLMError(e) {
  if (e instanceof LLMError) return e;
  if (e && e.name === 'AbortError') return new LLMCancelledError();
  return new LLMError(String((e && e.message) || e).slice(0, 300), 'unknown');
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new LLMCancelledError());
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => { clearTimeout(t); reject(new LLMCancelledError()); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/* ══════════════════════ 五、余额查询 ══════════════════════
 * 余额**不是** OpenAI 标准接口 —— 它没有统一的 /balance，
 * 每家的路径、字段、币种都不一样，所以这里按 host 选适配器。
 * 认不出的 host 直接说"查不了"，而不是猜一个路径去打：
 * 猜错会拿到 404，用户会以为是自己 key 填坏了，白折腾一圈。
 *
 * 已知端点（2026-11 从各家官方文档核实）：
 *   DeepSeek       GET {origin}/user/balance            ★ 注意不带 /v1
 *   Moonshot/Kimi  GET {origin}/v1/users/me/balance
 *   SiliconFlow    GET {origin}/v1/user/info
 *
 * 用 origin 拼而不是接在 baseUrl 后面，是因为用户很可能把 baseUrl 填成
 * https://api.deepseek.com/v1 —— 那样再拼 /user/balance 就成了 /v1/user/balance（404）。
 *
 * 余额查询**不重试**：它是「点一下马上要结果」的交互，失败就让用户重试，
 * 而不是让按钮卡 20 秒（chat 那边才需要退避重试）。
 */

const BALANCE_TIMEOUT_MS = 8000;

/** 把 "110.00" / 110 / "￥1,234.50" 统一成数字；拿不到就 null（0 是合法余额，不能当成空） */
function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^\d.+-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

const BALANCE_ADAPTERS = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    test: /(^|\.)api\.deepseek\.com$/i,
    path: '/user/balance',
    parse(j) {
      const infos = Array.isArray(j.balance_infos) ? j.balance_infos : [];
      if (!infos.length) throw new LLMError('响应里没有 balance_infos（这个账号可能还没有任何余额记录）', 'bad_response');
      return {
        available: j.is_available !== false,
        items: infos.map((b) => ({
          currency: String(b.currency || 'CNY').toUpperCase(),
          total: toNum(b.total_balance),
          granted: toNum(b.granted_balance),
          cash: toNum(b.topped_up_balance)
        }))
      };
    }
  },
  {
    id: 'moonshot',
    name: 'Kimi（月之暗面）',
    test: /(^|\.)(api\.moonshot\.(cn|ai)|api\.kimi\.ai)$/i,
    path: '/v1/users/me/balance',
    parse(j, ctx) {
      const d = j.data || {};
      const total = toNum(d.available_balance);
      if (total === null) throw new LLMError('响应里没有 data.available_balance', 'bad_response');
      return {
        available: total > 0,
        items: [{
          currency: /\.ai$|kimi\.ai$/i.test(ctx.host) ? 'USD' : 'CNY',
          total,
          granted: toNum(d.voucher_balance),
          cash: toNum(d.cash_balance)
        }]
      };
    }
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    test: /(^|\.)api\.siliconflow\.(cn|com)$/i,
    path: '/v1/user/info',
    // 这家不同接口版本给过 balance / totalBalance / chargeBalance，取到哪个算哪个
    parse(j, ctx) {
      const d = j.data || {};
      const total = toNum(d.totalBalance) ?? toNum(d.balance);
      if (total === null) throw new LLMError('响应里没有可用的余额字段', 'bad_response');
      return {
        available: total > 0,
        items: [{
          currency: /\.com$/i.test(ctx.host) ? 'USD' : 'CNY',
          total,
          granted: null,
          cash: toNum(d.chargeBalance)
        }]
      };
    }
  }
];

function balanceFail(error, providerName) {
  return { ok: false, providerName: providerName || '', items: [], error };
}

/**
 * 查账户余额。
 * ★ 故意不抛异常，统一返回 {ok, ...}：调用方是 UI，它只想知道"显示什么"，
 *   不想为"这家不支持"和"网络挂了"写两套 catch。
 *
 * @returns {Promise<{ok:boolean, unsupported?:boolean, provider?:string, providerName:string,
 *   available?:boolean|null, items:Array<{currency:string,total:number|null,granted:number|null,cash:number|null}>,
 *   fetchedAt?:string, error?:string}>}
 */
async function queryBalance(cfg) {
  const c = cfg || {};
  const apiKey = String(c.apiKey || '').trim();
  const baseUrl = normalizeBaseUrl(c.baseUrl);

  let u;
  try {
    u = new URL(baseUrl);
  } catch (e) {
    return balanceFail('Base URL 不是合法网址，先把它填对');
  }

  const host = u.hostname.toLowerCase();
  const adapter = BALANCE_ADAPTERS.find((a) => a.test.test(host));
  if (!adapter) {
    return {
      ok: false,
      unsupported: true,
      providerName: host,
      items: [],
      error: `${host} 没有公开的余额查询接口（OpenAI、Claude 官方都没有），只能去它的控制台看。换 DeepSeek / Kimi / 硅基流动的端点才能在这里查。`
    };
  }
  if (!apiKey) return balanceFail('还没填 API Key', adapter.name);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), BALANCE_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(u.origin + adapter.path, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
      signal: ctrl.signal
    });
  } catch (e) {
    clearTimeout(timer);
    const aborted = (e && e.name === 'AbortError') || /abort/i.test(String((e && e.message) || ''));
    return balanceFail(
      aborted
        ? `查余额超时（${BALANCE_TIMEOUT_MS / 1000} 秒没响应）`
        : `连不上 ${host}，检查一下网络`,
      adapter.name
    );
  }
  clearTimeout(timer);

  let text = '';
  try { text = await res.text(); } catch (e) { /* 读不到 body 就按空处理，下面照样能报状态码 */ }

  if (!res.ok) {
    const err = errFromStatus(res.status, text, res.headers.get('retry-after'));
    // 403 在这个场景有特殊含义：不少平台只允许主账号 / 管理员 Key 查余额
    const extra = res.status === 403 ? '（很多平台只允许主账号的 Key 查余额）' : '';
    return balanceFail(humanMessage(err) + extra, adapter.name);
  }

  let j;
  try {
    j = JSON.parse(text);
  } catch (e) {
    return balanceFail('响应不是合法 JSON，可能被网关拦了', adapter.name);
  }

  let parsed;
  try {
    parsed = adapter.parse(j, { host });
  } catch (e) {
    return balanceFail(String((e && e.message) || e), adapter.name);
  }

  return {
    ok: true,
    provider: adapter.id,
    providerName: adapter.name,
    available: parsed.available,
    items: parsed.items,
    fetchedAt: new Date().toISOString()
  };
}

function normalizeBaseUrl(v) {
  const s = String(v || '').trim().replace(/\/+$/, '');
  return s || 'https://api.deepseek.com';
}

/**
 * key 看起来能不能用。排除模板占位符 ——
 * 否则用户忘了改 `.env.example` 里的 `sk-xxxx`，会得到 401 而不是「你还没填」。
 */
function hasUsableKey(cfg) {
  const k = String((cfg && cfg.apiKey) || '').trim();
  if (!k) return false;
  const low = k.toLowerCase();
  return !['placeholder', 'your-key', 'your_key', 'xxx', 'sk-test', 'sk-...'].some((w) => low.includes(w));
}

/** 脱敏：界面和日志只露后 4 位。 */
function maskKey(k) {
  const s = String(k || '');
  if (!s) return '';
  if (s.length <= 8) return '****';
  return s.slice(0, 3) + '****' + s.slice(-4);
}

function buildClient(cfg) {
  return new OpenAICompatClient(cfg);
}

module.exports = {
  LLMError,
  LLMAuthError,
  LLMRateLimitError,
  LLMTimeoutError,
  LLMConnectionError,
  LLMBadRequestError,
  LLMCancelledError,
  OpenAICompatClient,
  buildClient,
  hasUsableKey,
  maskKey,
  humanMessage,
  isRetryable,
  normalizeBaseUrl,
  queryBalance,
  BALANCE_ADAPTERS,
  DEFAULT_TIMEOUT_MS
};
