/* 临时的假 LLM 服务：只为了验证 agent 的 Function Calling 循环结构对不对。
 * 第一轮返回"要调计算器"，第二轮检查消息结构后返回最终答案。
 */
const http = require('http');
const path = require('path');

let n = 0;
const seen = [];
const problems = [];

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(body); } catch (e) { problems.push('请求体不是 JSON'); }
    seen.push({ path: req.url, headers: req.headers, body: j });
    res.setHeader('Content-Type', 'application/json');
    n++;

    if (n === 1) {
      res.end(JSON.stringify({
        model: 'mock',
        choices: [{
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: 'call_abc',
              type: 'function',
              function: { name: 'calculator', arguments: '{"expression":"(12+5)*3"}' }
            }]
          },
          finish_reason: 'tool_calls'
        }],
        usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 }
      }));
      return;
    }

    // 第二轮的请求体必须是：system + user + assistant(tool_calls) + tool
    const msgs = j.messages || [];
    const asst = msgs.filter((m) => m.role === 'assistant');
    const toolMsgs = msgs.filter((m) => m.role === 'tool');
    if (!asst.length) problems.push('第二轮没有 assistant 消息');
    if (asst.length && !asst[asst.length - 1].tool_calls) problems.push('assistant 消息缺 tool_calls');
    if (!toolMsgs.length) problems.push('第二轮没有 tool 消息');
    if (toolMsgs.length && toolMsgs[0].tool_call_id !== 'call_abc') problems.push('tool_call_id 没有配对');
    if (toolMsgs.length && !String(toolMsgs[0].content).includes('51')) problems.push('工具结果没传对');
    if (!j.tools || !j.tools.length) problems.push('第二轮丢了 tools 参数');

    res.end(JSON.stringify({
      model: 'mock',
      choices: [{ message: { role: 'assistant', content: '老师，(12+5)×3 等于 51。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 }
    }));
  });
});

server.listen(18080, '127.0.0.1', () => {
  const agent = require(path.join(__dirname, '..', 'src', 'agent.js'));
  const ctx = {
    progress: { level: 3 },
    config: { chat: { allowScripts: false }, llm: { apiKey: 'sk-mock-test-key', baseUrl: 'http://127.0.0.1:18080', model: 'mock-model', maxTokens: 300 } },
    runAction: async () => ({ ok: true }),
    dbg: (tag, msg) => console.log('  [dbg]', tag, msg)
  };
  (async () => {
    const r = await agent.handleMessage('帮我算一下 (12+5) 乘以 3', ctx);
    console.log('\n最终回复:', r.text, r.error ? ('[error: ' + r.error + ']') : '');

    console.log('\n请求次数:', seen.length);
    const first = seen[0] || { body: {} };
    console.log('第一轮带 tools:', !!(first.body.tools && first.body.tools.length), '→', (first.body.tools || []).map((t) => t.function.name).join(','));
    console.log('第一轮 tool_choice:', first.body.tool_choice);
    console.log('Authorization 头:', (first.headers && first.headers.authorization) || '(无)');
    console.log('history 条数:', agent.getHistory().length, '→', JSON.stringify(agent.getHistory().map((m) => m.role)));
    console.log('\n结构问题:', problems.length ? problems : '无');

    server.close();
    process.exit(problems.length ? 1 : 0);
  })();
});
