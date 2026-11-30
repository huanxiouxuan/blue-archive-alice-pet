'use strict';
/**
 * 今日花费记账。
 *
 * 为什么自己记：DeepSeek / OpenAI 这类端点**没有「今日消费」接口**，余额接口只给
 * 余额总额，倒推不出今天花了多少。而 token 用量在响应里是当场就有的
 * （`usage.prompt_tokens / completion_tokens`），所以按天累加 token、再乘单价，
 * 就能得到一个够用的估算值。
 *
 * ★ 这是**估算**，不是账单。缓存命中价、阶梯价、活动价、汇率都会让实际扣费偏离，
 *   界面上必须标「估算」，别让人拿它去核对发票。
 * ★ 单价默认表只覆盖几家常见的，且随时可能变。用户可以在 pet.config.json 的
 *   `llm.prices` 里自己覆盖：{ "模型前缀": { "in": 元/百万, "out": 元/百万 } }
 *
 * 存储：项目根目录下的 `.pet-usage.json`，只留最近 40 天（一年也就几十 KB，
 * 但没必要无限长——没人会去翻三个月前的「今日花费」）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LEDGER = path.join(ROOT, '.pet-usage.json');
const KEEP_DAYS = 40;

/**
 * 默认单价表，单位「元 / 百万 token」。
 * 顺序敏感：先匹配到的生效，所以推理模型要排在通用模型前面。
 * 没覆盖到的模型不瞎猜——只显示 token 数，并提示可以在配置里补单价。
 */
const DEFAULT_PRICES = [
  { re: /deepseek-reasoner|deepseek-r1/i, in: 4, out: 16 },
  { re: /deepseek/i, in: 2, out: 8 },
  { re: /gpt-4o-mini/i, in: 1.1, out: 4.3 },
  { re: /gpt-4o/i, in: 18, out: 72 },
  { re: /qwen-plus/i, in: 0.8, out: 2 },
  { re: /qwen-turbo/i, in: 0.3, out: 0.6 }
];

let cache = null; // { v, days }

function todayKey(d) {
  const t = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

function load() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
    cache = raw && typeof raw === 'object' && raw.days ? raw : { v: 1, days: {} };
  } catch (e) {
    cache = { v: 1, days: {} };
  }
  if (!cache.days || typeof cache.days !== 'object') cache.days = {};
  return cache;
}

let saveTimer = null;
let dirty = false;
const SAVE_DEBOUNCE_MS = 400;

// 写盘用短延时合并：一次对话可能连着好几个工具轮，没必要每轮都写一次文件。
// ★ unref() 让这个定时器不拖住进程退出 —— 所以 main.js 退出前会调 flush()，
//   把最后几百毫秒的账补进去，否则"聊完一句立刻退出"那笔就丢了。
function scheduleSave() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (!dirty) return;
    dirty = false;
    flush();
  }, SAVE_DEBOUNCE_MS);
  if (saveTimer.unref) saveTimer.unref();
}

/** 立即把内存里的账写盘（退出前调用）。 */
function flush() {
  saveTimer = null;
  dirty = false;
  try {
    const data = load();
    // 顺手剪掉过期的天，避免文件无限长
    const keys = Object.keys(data.days).sort();
    if (keys.length > KEEP_DAYS) {
      for (const k of keys.slice(0, keys.length - KEEP_DAYS)) delete data.days[k];
    }
    const tmp = LEDGER + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, LEDGER);
  } catch (e) {
    // 记账失败绝不能让一次聊天失败
  }
}

/** 按配置覆盖 + 默认表解析单价；返回 null 表示「这家没单价，算不了钱」 */
function resolvePrice(model, cfg) {
  const name = String(model || '');
  const overrides = (cfg && cfg.prices) || null;
  if (overrides && typeof overrides === 'object') {
    for (const key of Object.keys(overrides)) {
      if (!key) continue;
      if (name.toLowerCase().indexOf(key.toLowerCase()) !== -1) {
        const v = overrides[key] || {};
        const pin = Number(v.in);
        const pout = Number(v.out);
        if (Number.isFinite(pin) && Number.isFinite(pout)) {
          return { in: pin, out: pout, currency: 'CNY', source: 'config' };
        }
      }
    }
  }
  for (const p of DEFAULT_PRICES) {
    if (p.re.test(name)) return { in: p.in, out: p.out, currency: 'CNY', source: 'default' };
  }
  return null;
}

/**
 * 记一次真实调用。
 * @param {{model?:string, promptTokens?:number, completionTokens?:number, cfg?:object}} info
 */
function record(info) {
  const it = info || {};
  const prompt = Math.max(0, Number(it.promptTokens) || 0);
  const completion = Math.max(0, Number(it.completionTokens) || 0);
  const model = String(it.model || 'unknown');

  const data = load();
  const key = todayKey();
  const day = data.days[key] || { calls: 0, prompt: 0, completion: 0, cost: 0, models: {} };
  day.calls += 1;
  day.prompt += prompt;
  day.completion += completion;

  const price = resolvePrice(model, it.cfg);
  const cost = price ? (prompt / 1e6) * price.in + (completion / 1e6) * price.out : 0;
  day.cost = (Number(day.cost) || 0) + cost;

  const m = day.models[model] || { calls: 0, prompt: 0, completion: 0, cost: 0 };
  m.calls += 1;
  m.prompt += prompt;
  m.completion += completion;
  m.cost = (Number(m.cost) || 0) + cost;
  day.models[model] = m;

  data.days[key] = day;
  scheduleSave();
  return { model, prompt, completion, cost, priced: !!price };
}

/** 按**当前**单价表算一笔的钱。没单价返回 0（调用方负责提示"算不了"）。 */
function costOf(model, prompt, completion, cfg) {
  const p = resolvePrice(model, cfg);
  if (!p) return 0;
  return (prompt / 1e6) * p.in + (completion / 1e6) * p.out;
}

/**
 * 今日汇总。给设置页显示用。
 * @param {object} cfg llm 段配置（用来取自定义单价）
 */
function today(cfg) {
  const data = load();
  const key = todayKey();
  const day = data.days[key] || { calls: 0, prompt: 0, completion: 0, cost: 0, models: {} };

  /* ★ 花费按**当前**单价表重算，不直接用记账那一刻存下来的值。
   *   为什么：用户常常是先用着，下午才在 pet.config.json 里补单价。
   *   若用存下来的值，上午那些调用会永远是 0，而"没有单价"的警告又因为
   *   现在查得到价而消失 —— 界面就成了"警告没了、数字还是 0"，自相矛盾。
   *   代价：同一天里改单价，总数反映"按今天的价一共多少"。这是估算，认这个口径。 */
  const models = Object.keys(day.models || {}).map((name) => {
    const m = day.models[name];
    const prompt = Number(m.prompt) || 0;
    const completion = Number(m.completion) || 0;
    return {
      model: name,
      calls: Number(m.calls) || 0,
      promptTokens: prompt,
      completionTokens: completion,
      cost: Math.round(costOf(name, prompt, completion, cfg) * 1e4) / 1e4,
      priced: !!resolvePrice(name, cfg)
    };
  });
  const total = models.reduce((s, m) => s + m.cost, 0);

  return {
    ok: true,
    date: key,
    calls: day.calls || 0,
    promptTokens: day.prompt || 0,
    completionTokens: day.completion || 0,
    totalTokens: (day.prompt || 0) + (day.completion || 0),
    // 留 4 位小数：一次轻量对话可能就只有 ¥0.003，四舍五入到分就看不出变化了
    cost: Math.round(total * 1e4) / 1e4,
    currency: 'CNY',
    // 有任一模型算不出价，就要在界面上提示「部分模型没单价」
    unpriced: models.filter((m) => !m.priced).map((m) => m.model),
    models
  };
}

/** 清空全部记录（设置页没有入口，留给手动排错） */
function reset() {
  cache = { v: 1, days: {} };
  flush();
}

module.exports = { record, today, reset, flush, resolvePrice, costOf, todayKey, DEFAULT_PRICES, LEDGER };
