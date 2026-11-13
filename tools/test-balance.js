/* 余额查询的单元验证。
 *
 * 不启真服务器，而是把一个假的 fetch 挂到 globalThis 上 ——
 * llm.js 里用的是裸 fetch（运行时查全局），所以能被替换。
 * 这样能精确断言「打到哪个 URL」，这是本功能最容易错的地方
 * （DeepSeek 的余额接口不带 /v1，用户却常把 baseUrl 填成 .../v1）。
 */

'use strict';

const assert = require('assert');
const llm = require('../src/llm');

const realFetch = globalThis.fetch;
let calls = [];
let responder = null;

globalThis.fetch = async (url, opts) => {
  calls.push({ url: String(url), auth: (opts && opts.headers && opts.headers.Authorization) || '' });
  return responder(String(url));
};

function json(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body)
  };
}

let pass = 0;
let fail = 0;

async function check(label, fn) {
  calls = [];
  try {
    await fn();
    pass++;
    console.log('  ok   ' + label);
  } catch (e) {
    fail++;
    console.log('  FAIL ' + label + '\n       ' + String((e && e.message) || e).replace(/\n/g, '\n       '));
  }
}

(async () => {
  /* ── 1. DeepSeek：baseUrl 带 /v1 也必须打到 origin + /user/balance ── */
  responder = () => json(200, {
    is_available: true,
    balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }]
  });

  await check('DeepSeek（baseUrl 不带 /v1）', async () => {
    const r = await llm.queryBalance({ apiKey: 'sk-abc', baseUrl: 'https://api.deepseek.com' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(calls[0].url, 'https://api.deepseek.com/user/balance');
    assert.strictEqual(calls[0].auth, 'Bearer sk-abc');
    assert.strictEqual(r.provider, 'deepseek');
    assert.strictEqual(r.available, true);
    assert.strictEqual(r.items[0].currency, 'CNY');
    assert.strictEqual(r.items[0].total, 110);
    assert.strictEqual(r.items[0].granted, 10);
    assert.strictEqual(r.items[0].cash, 100);
  });

  await check('DeepSeek（baseUrl 带 /v1，不能拼成 /v1/user/balance）', async () => {
    const r = await llm.queryBalance({ apiKey: 'sk-abc', baseUrl: 'https://api.deepseek.com/v1/' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(calls[0].url, 'https://api.deepseek.com/user/balance');
  });

  await check('DeepSeek 余额为 0 且 is_available=false', async () => {
    responder = () => json(200, {
      is_available: false,
      balance_infos: [{ currency: 'CNY', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' }]
    });
    const r = await llm.queryBalance({ apiKey: 'sk-abc', baseUrl: 'https://api.deepseek.com' });
    assert.strictEqual(r.available, false);
    assert.strictEqual(r.items[0].total, 0, '0 是合法余额，不能被当成空值丢掉');
  });

  await check('DeepSeek 双币种（CNY + USD 都返回）', async () => {
    responder = () => json(200, {
      is_available: true,
      balance_infos: [
        { currency: 'CNY', total_balance: '20.00', granted_balance: '0.00', topped_up_balance: '20.00' },
        { currency: 'USD', total_balance: '3.50', granted_balance: '1.50', topped_up_balance: '2.00' }
      ]
    });
    const r = await llm.queryBalance({ apiKey: 'sk-abc', baseUrl: 'https://api.deepseek.com' });
    assert.strictEqual(r.items.length, 2);
    assert.strictEqual(r.items[1].currency, 'USD');
    assert.strictEqual(r.items[1].total, 3.5);
  });

  /* ── 2. Moonshot ── */
  responder = () => json(200, {
    code: 0,
    status: true,
    data: { available_balance: 49.58894, voucher_balance: 46.58893, cash_balance: 3.00001 }
  });

  await check('Moonshot（.cn 记 CNY）', async () => {
    const r = await llm.queryBalance({ apiKey: 'sk-moon', baseUrl: 'https://api.moonshot.cn/v1' });
    assert.strictEqual(calls[0].url, 'https://api.moonshot.cn/v1/users/me/balance');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.provider, 'moonshot');
    assert.strictEqual(r.items[0].currency, 'CNY');
    assert.strictEqual(r.items[0].total, 49.58894);
    assert.strictEqual(r.items[0].granted, 46.58893);
    assert.strictEqual(r.items[0].cash, 3.00001);
  });

  await check('Moonshot（.ai 记 USD）', async () => {
    const r = await llm.queryBalance({ apiKey: 'sk-moon', baseUrl: 'https://api.moonshot.ai' });
    assert.strictEqual(calls[0].url, 'https://api.moonshot.ai/v1/users/me/balance');
    assert.strictEqual(r.items[0].currency, 'USD');
  });

  /* ── 3. 硅基流动 ── */
  responder = () => json(200, { code: 20000, status: true, data: { balance: '0.88', chargeBalance: '0.00', totalBalance: '0.88' } });

  await check('硅基流动（字符串金额要转数字）', async () => {
    const r = await llm.queryBalance({ apiKey: 'sk-sf', baseUrl: 'https://api.siliconflow.cn' });
    assert.strictEqual(calls[0].url, 'https://api.siliconflow.cn/v1/user/info');
    assert.strictEqual(r.provider, 'siliconflow');
    assert.strictEqual(r.items[0].total, 0.88);
    assert.strictEqual(typeof r.items[0].total, 'number');
  });

  /* ── 4. 失败路径 ── */
  responder = () => json(401, { error: { message: 'Authentication Fails' } });

  await check('401 返回人话，不外抛', async () => {
    const r = await llm.queryBalance({ apiKey: 'sk-bad', baseUrl: 'https://api.deepseek.com' });
    assert.strictEqual(r.ok, false);
    assert.ok(/API Key 无效/.test(r.error), '应给出 key 无效的提示，实际：' + r.error);
    assert.strictEqual(r.providerName, 'DeepSeek');
  });

  responder = () => json(403, { error: { message: 'forbidden' } });

  await check('403 额外提示「需要主账号 Key」', async () => {
    const r = await llm.queryBalance({ apiKey: 'sk-x', baseUrl: 'https://api.siliconflow.cn' });
    assert.strictEqual(r.ok, false);
    assert.ok(/主账号/.test(r.error), '应提示主账号，实际：' + r.error);
  });

  responder = () => json(200, { unexpected: true });

  await check('字段对不上时报「响应里没有…」而不是崩', async () => {
    const r = await llm.queryBalance({ apiKey: 'sk-x', baseUrl: 'https://api.deepseek.com' });
    assert.strictEqual(r.ok, false);
    assert.ok(/balance_infos/.test(r.error), '实际：' + r.error);
  });

  await check('空 key 不发请求', async () => {
    const r = await llm.queryBalance({ apiKey: '   ', baseUrl: 'https://api.deepseek.com' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(calls.length, 0, '空 key 不该产生网络请求');
    assert.ok(/API Key/.test(r.error));
  });

  await check('非法 Base URL', async () => {
    const r = await llm.queryBalance({ apiKey: 'sk-x', baseUrl: 'not a url' });
    assert.strictEqual(r.ok, false);
    assert.ok(/Base URL/.test(r.error), '实际：' + r.error);
    assert.strictEqual(calls.length, 0);
  });

  await check('认不出的 host 明确说「查不了」', async () => {
    const r = await llm.queryBalance({ apiKey: 'sk-x', baseUrl: 'https://api.openai.com/v1' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.unsupported, true);
    assert.strictEqual(calls.length, 0, '不支持的厂商不该乱发请求');
    assert.ok(/没有公开的余额/.test(r.error));
  });

  globalThis.fetch = realFetch;
  console.log('\n通过 ' + pass + ' / ' + (pass + fail) + (fail ? '  ❌ 有 ' + fail + ' 条失败' : '  ✅'));
  process.exit(fail ? 1 : 0);
})();
