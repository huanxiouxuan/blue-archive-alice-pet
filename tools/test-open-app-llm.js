/* 验证「不靠预设、靠模型自己判断」打开程序的整条链路。
 *
 * 三种情况分开测：
 *   ① 本地正则能命中（"打开记事本"）→ 应该 0 次模型请求，秒开
 *   ② 本地正则命中不了（"帮我把加速器开起来"）→ 走模型，模型调 open_app
 *   ③ 模型给了白名单里没有的程序 → 派发层拒绝，模型下一轮改口（不能瞎开）
 *
 * 跑法：node tools/test-open-app-llm.js
 */

'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-openapp-'));

let mode = 'tool'; // tool = 模型要求调工具；bad = 模型给一个不存在的 target
const requests = [];

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    requests.push(j);
    res.setHeader('Content-Type', 'application/json');

    const msgs = j.messages || [];
    const hasToolMsg = msgs.some((m) => m.role === 'tool');

    // 第一次调用 → 让模型"要求开程序"；已经拿到工具结果 → 给最终回答
    if (!hasToolMsg) {
      const target = mode === 'bad' ? 'chrome' : 'uu';
      res.end(JSON.stringify({
        model: 'mock',
        choices: [{
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: 'call_x1',
              type: 'function',
              function: { name: 'open_app', arguments: JSON.stringify({ target }) }
            }]
          },
          finish_reason: 'tool_calls'
        }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
      }));
      return;
    }

    // 看工具返回了什么，据此"改口"
    const toolMsg = msgs.filter((m) => m.role === 'tool').pop() || {};
    const out = String(toolMsg.content || '');
    const failed = out.includes('"ok":false');
    res.end(JSON.stringify({
      model: 'mock',
      choices: [{
        message: {
          role: 'assistant',
          content: failed ? '老师，那个程序不在我能开的名单里，要不要先去预设里加一下？' : '好的老师，加速器开好了。'
        },
        finish_reason: 'stop'
      }],
      usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 }
    }));
  });
});

server.listen(18092, '127.0.0.1', async () => {
  const agent = require(path.join(ROOT, 'src', 'agent.js'));
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'pet.config.json'), 'utf8'));

  // 测试自己带上被测数据，不依赖用户配置里有没有加过某个程序 ——
  // 否则换一台机器（配置里没装 UU）这条测试就必然失败，看起来像功能坏了。
  const APPS = [
    { key: 'notepad', name: '记事本', exe: 'notepad.exe', words: ['记事本', 'notepad'] },
    { key: 'uu', name: 'UU加速器', exe: 'uu_launcher.exe', words: ['uu加速器', '加速器', 'uu'] }
  ];

  const actions = [];
  const ctx = {
    root: tmpRoot,
    progress: {},
    config: Object.assign({}, config, {
      apps: APPS,
      presets: [],
      llm: { enabled: true, apiKey: 'sk-mock-1234567890', baseUrl: 'http://127.0.0.1:18092', model: 'mock', maxTokens: 200 }
    }),
    runAction: async (a) => {
      actions.push(a);
      return { ok: true, name: { uu: 'UU加速器', notepad: '记事本' }[a.target] || a.target };
    },
    runScript: async () => ({ ok: true }),
    dbg: (t, m) => console.log('    [dbg]', t, m)
  };

  const problems = [];

  console.log('=== ① 本地正则能命中（应当 0 次模型请求）===');
  const before1 = requests.length;
  const r1 = await agent.handleMessage('打开记事本', ctx);
  console.log('  ←', r1.text);
  console.log('  模型请求 +' + (requests.length - before1), '| 动作:', JSON.stringify(actions));
  if (requests.length !== before1) problems.push('本地能命中的说法不该走模型');
  if (!actions.some((a) => a.target === 'notepad')) problems.push('本地没打开记事本');

  console.log('\n=== ② 本地命不中，靠模型判断（"帮我把加速器开起来"）===');
  mode = 'tool';
  const before2 = requests.length;
  const r2 = await agent.handleMessage('帮我把加速器开起来', ctx);
  console.log('  ←', r2.text);
  console.log('  模型请求 +' + (requests.length - before2));
  console.log('  动作:', JSON.stringify(actions.slice(-1)));
  const lastReq = requests[requests.length - 1];
  const toolsInReq = (requests[0] || {}).tools || [];
  const openAppTool = toolsInReq.find((t) => t.function && t.function.name === 'open_app');
  console.log('  第一轮带 open_app 工具:', openAppTool ? '是' : '否');
  console.log('  它的 enum:', JSON.stringify(openAppTool && openAppTool.function.parameters.properties.target.enum));
  if (!actions.some((a) => a.target === 'uu')) problems.push('模型调 open_app 后没真的打开 uu');

  console.log('\n=== ③ 模型给一个白名单里没有的程序 ===');
  mode = 'bad';
  const before3 = requests.length;
  const r3 = await agent.handleMessage('帮我开一下 chrome 浏览器', ctx);
  console.log('  ←', r3.text);
  console.log('  模型请求 +' + (requests.length - before3));
  console.log('  动作（不该多出 chrome）:', JSON.stringify(actions.map((a) => a.target)));
  if (actions.some((a) => a.target === 'chrome')) problems.push('白名单外的程序居然被执行了');
  const badToolMsg = ((requests[requests.length - 1] || {}).messages || []).filter((m) => m.role === 'tool').pop();
  console.log('  工具层返回:', String((badToolMsg || {}).content || '').slice(0, 120));

  console.log('\n=== ④ 没配 key 时（本地命不中就开不了）===');
  const noBrain = Object.assign({}, ctx, { config: Object.assign({}, ctx.config, { llm: { enabled: true, apiKey: '' } }) });
  const r4 = await agent.handleMessage('帮我把加速器开起来', noBrain);
  console.log('  ←', r4.text);
  if (!r4.text.includes('AI 设置')) problems.push('没配 key 时没提示去设置');

  console.log('\n结果:', problems.length ? '❌ ' + problems.join(' / ') : '✅ 全部通过');
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  server.close();
  process.exit(problems.length ? 1 : 0);
});
