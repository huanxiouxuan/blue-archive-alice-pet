/* 陪伴模式「联网搜索」的端到端验证。
 *
 * 假的 LLM 服务扮演一个"会调搜索的模型"：
 *   第 1 轮返回 tool_calls: web_search
 *   第 2 轮看到 role:tool 的结果后，返回一句总结
 * 这样能验证**真的**走完了 FC 循环，而不是只检查 schema 里有没有这个名字。
 *
 * ★ 搜索这一步是**真联网**（打 cn.bing.com）。断网时本测试会标记 SKIP 而不是假装通过 ——
 *   一个永远绿的测试比没有测试更危险。
 *
 * 跑法：node tools/test-companion-search.js
 */

'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-comp-search-'));
const PORT = 18096;

const requests = [];
let round = 0;

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    requests.push(j);
    round += 1;

    res.setHeader('Content-Type', 'application/json');

    // 第一轮：模型决定搜一下
    if (round === 1) {
      return res.end(JSON.stringify({
        model: 'mock',
        choices: [{
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: 'call_search_1',
              type: 'function',
              function: { name: 'web_search', arguments: JSON.stringify({ query: '今天天气', count: 3 }) }
            }]
          },
          finish_reason: 'tool_calls'
        }],
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 }
      }));
    }

    // 第二轮：看到工具结果后收尾
    return res.end(JSON.stringify({
      model: 'mock',
      choices: [{ message: { role: 'assistant', content: '老师，查到了，今天多云。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 }
    }));
  });
});

server.listen(PORT, '127.0.0.1', async () => {
  const agent = require(path.join(ROOT, 'src', 'agent.js'));
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'pet.config.json'), 'utf8'));

  const actions = [];
  const ctx = {
    root: tmpRoot,
    progress: { level: 3 },
    config: Object.assign({}, config, {
      llm: { enabled: true, apiKey: 'sk-mock-1234567890', baseUrl: 'http://127.0.0.1:' + PORT, model: 'mock-model', maxTokens: 200 },
      search: { enabled: true }
    }),
    // 陪伴模式绝不该碰这个 —— 一旦被调用就说明边界破了
    runAction: async (a) => { actions.push(a); return { ok: true, name: a.target }; },
    runScript: async (id) => { actions.push({ type: 'script', id }); return { ok: true, text: 'ok' }; },
    dbg: (t, m) => console.log('    [dbg]', t, m)
  };

  const problems = [];
  let skipped = 0;

  console.log('=== 1. 进入陪伴模式 ===');
  const enter = await agent.handleMessage('你好，爱丽丝', ctx);
  console.log('    ←', enter.text, '| 状态:', JSON.stringify(agent.companionState()));
  if (agent.companionState().active !== true) problems.push('没能进入陪伴模式');

  console.log('\n=== 2. 说一句需要搜索的话 ===');
  const reply = await agent.handleMessage('今天天气怎么样', ctx);
  console.log('    ←', reply.text);
  console.log('    模型请求数:', requests.length, '(应为 2：调工具 + 总结)');

  /* ── 判定 ── */
  if (requests.length !== 2) problems.push(`FC 循环次数不对（${requests.length} 次，期望 2）`);

  const first = requests[0] || {};
  const firstTools = (Array.isArray(first.tools) ? first.tools : []).map((t) => t.function && t.function.name);
  console.log('    第 1 轮带的工具:', JSON.stringify(firstTools));
  if (firstTools.length !== 1 || firstTools[0] !== 'web_search') {
    problems.push('第 1 轮工具清单不是「只有 web_search」：' + JSON.stringify(firstTools));
  }

  const second = requests[1] || {};
  const msgs = Array.isArray(second.messages) ? second.messages : [];
  const toolMsgs = msgs.filter((m) => m.role === 'tool');
  console.log('    第 2 轮的 tool 消息数:', toolMsgs.length);
  if (toolMsgs.length !== 1) problems.push('第 2 轮没有 tool 结果消息');
  else {
    const content = String(toolMsgs[0].content || '');
    const parsed = (() => { try { return JSON.parse(content); } catch (e) { return null; } })();
    console.log('    工具返回是否 ok:', parsed ? parsed.ok : '(不是 JSON)');
    const text = parsed && parsed.ok ? String(parsed.result || '') : content;
    console.log('    工具返回前 160 字:', text.replace(/\n/g, ' / ').slice(0, 160));

    if (parsed && parsed.ok === false) {
      // 搜索本身失败（多半是断网），不算功能坏，但要如实报，不能假装通过
      if (/连不上|超时/.test(text + content)) { skipped += 1; console.log('    → 网络不可达，这一步标记 SKIP'); }
      else problems.push('搜索失败：' + content.slice(0, 120));
    } else {
      if (!/搜索「今天天气」/.test(text)) problems.push('工具返回里没有搜索结果摘要');
      if (!/https?:\/\//.test(text)) problems.push('工具返回里没有链接');
      // tool_call_id 必须配对，否则上游会 400
      const asst = msgs.filter((m) => m.role === 'assistant' && m.tool_calls);
      const ids = asst.length ? asst[asst.length - 1].tool_calls.map((t) => t.id) : [];
      console.log('    tool_call_id 配对:', JSON.stringify(ids), 'vs', toolMsgs[0].tool_call_id);
      if (ids[0] !== toolMsgs[0].tool_call_id) problems.push('tool_call_id 没配上');
    }
  }

  console.log('\n=== 3. 边界：全程没碰系统 ===');
  console.log('    执行过的动作:', JSON.stringify(actions), '(必须是空数组)');
  if (actions.length) problems.push('陪伴模式里执行了系统动作：' + JSON.stringify(actions));

  console.log('\n=== 4. 记忆落盘 ===');
  const memDir = path.join(tmpRoot, '桌面宠物记忆');
  const files = fs.existsSync(memDir) ? fs.readdirSync(memDir) : [];
  console.log('    文件:', JSON.stringify(files));
  if (!files.length) problems.push('陪伴记忆没落盘');
  if (fs.existsSync(path.join(tmpRoot, '.pet-chat.json'))) problems.push('陪伴模式的对话污染了正常历史');

  console.log('\n=== 5. 退出 ===');
  const bye = await agent.handleMessage('再见', ctx);
  console.log('    ←', bye.text, '| 状态:', JSON.stringify(agent.companionState()));
  if (agent.companionState().active) problems.push('「再见」没能退出陪伴模式');

  console.log('\n结果:', problems.length
    ? '❌ ' + problems.join(' / ')
    : ('✅ 全部通过' + (skipped ? '（其中搜索链路的网络部分 SKIP）' : '，含真实联网搜索')));

  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  server.close();
  process.exit(problems.length ? 1 : 0);
});
