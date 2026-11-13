/* 预设对话 + 陪伴模式的端到端验证。
 *
 * 用假的 LLM 服务 + 临时目录，验证四件事：
 *   1. 预设对话命中时直接开程序，不走模型（零 token）
 *   2. 「你好，爱丽丝」进陪伴模式；没配 key 时不进（避免卡在哑巴模式）
 *   3. 陪伴模式的请求里 **tools 字段不存在** —— 模型看不到工具就不可能去操作系统
 *   4. 记忆写到「桌面宠物记忆/」，且正常模式的历史文件不受影响
 *   5. 「再见」退出，之后恢复本地指令能力
 *
 * 跑法：node tools/test-companion.js
 */

'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-companion-'));

const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    requests.push(j);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      model: 'mock',
      choices: [{ message: { role: 'assistant', content: '嗯嗯，爱丽丝在听呢。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }));
  });
});

server.listen(18090, '127.0.0.1', async () => {
  const agent = require(path.join(ROOT, 'src', 'agent.js'));
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'pet.config.json'), 'utf8'));

  const actions = [];
  const scripts = [];
  const ctx = {
    root: tmpRoot,
    progress: { level: 3 },
    config: Object.assign({}, config, {
      // 被测数据由测试自己提供：配置里有没有加过 UU，不该影响这套测试的结果
      apps: [
        { key: 'notepad', name: '记事本', exe: 'notepad.exe', words: ['记事本', 'notepad'] },
        { key: 'uu', name: 'UU加速器', exe: 'uu_launcher.exe', words: ['uu加速器', '加速器', 'uu'] }
      ],
      llm: { enabled: true, apiKey: 'sk-mock-1234567890', baseUrl: 'http://127.0.0.1:18090', model: 'mock-model', maxTokens: 200 },
      presets: [
        { id: 'p-uu', triggers: ['打开uu加速器'], kind: 'app', target: 'uu' },
        // 真机上"运行示例脚本"由 main.js 的 scriptMgr 先拦；这里直接测 preset 的 script 分支
        { id: 'p-hello', triggers: ['运行示例脚本'], kind: 'script', target: 'hello' }
      ]
    }),
    runAction: async (a) => {
      actions.push(a);
      const name = { uu: 'UU加速器', notepad: '记事本' }[a.target] || a.target;
      return { ok: true, name };
    },
    runScript: async (id) => { scripts.push(id); return { ok: true, text: `脚本 ${id} 跑完了` }; },
    dbg: (t, m) => console.log('    [dbg]', t, m)
  };

  const say = async (text, c) => {
    const r = await agent.handleMessage(text, c || ctx);
    console.log(`  > ${text}`);
    console.log(`    ← ${r.text}${r.mode ? '  [mode=' + r.mode + ']' : ''}${r.error ? '  [err=' + r.error + ']' : ''}`);
    return r;
  };

  console.log('=== 1. 预设对话 ===');
  await say('打开uu加速器');
  console.log('    动作:', JSON.stringify(actions), '| 模型请求数:', requests.length, '(应为 0)');

  await say('运行示例脚本');
  console.log('    脚本:', JSON.stringify(scripts), '| 模型请求数:', requests.length, '(仍应为 0)');

  console.log('\n=== 2. 没配 key 时不进陪伴模式 ===');
  const noBrain = Object.assign({}, ctx, { config: Object.assign({}, ctx.config, { llm: { enabled: true, apiKey: '' } }) });
  await say('你好，爱丽丝', noBrain);
  console.log('    陪伴状态:', JSON.stringify(agent.companionState()));

  console.log('\n=== 3. 进入陪伴模式 ===');
  await say('你好，爱丽丝');
  console.log('    陪伴状态:', JSON.stringify(agent.companionState()));

  console.log('\n=== 4. 陪伴模式里说话（工具只能有联网搜索）===');
  const before = requests.length;
  await say('帮我打开记事本');
  const lastReq = requests[requests.length - 1];
  console.log('    请求数 +' + (requests.length - before));
  const toolNames = (Array.isArray(lastReq.tools) ? lastReq.tools : [])
    .map((t) => (t && t.function && t.function.name) || '')
    .filter(Boolean);
  console.log('    请求里带的工具:', JSON.stringify(toolNames));
  console.log('    system 里含「陪伴模式」:', String((lastReq.messages || [])[0] && lastReq.messages[0].content || '').includes('陪伴模式') ? '是' : '否');
  console.log('    动作列表仍是:', JSON.stringify(actions), '(陪伴模式不该新开程序)');

  console.log('\n=== 5. 记忆落盘 ===');
  const memDir = path.join(tmpRoot, '桌面宠物记忆');
  const files = fs.existsSync(memDir) ? fs.readdirSync(memDir) : [];
  console.log('    目录:', memDir);
  console.log('    文件:', JSON.stringify(files));
  if (files.length) {
    const data = JSON.parse(fs.readFileSync(path.join(memDir, files[0]), 'utf8'));
    console.log('    条数:', (data.entries || []).length);
    console.log('    最后一条:', JSON.stringify((data.entries || []).slice(-1)[0]));
  }
  console.log('    正常模式历史里有几条:', (() => {
    try { return JSON.parse(fs.readFileSync(path.join(tmpRoot, '.pet-chat.json'), 'utf8')).length; } catch (e) { return 0; }
  })());
  // 关键检查：陪伴模式的回复**不能**出现在正常模式历史里
  let normalHistoryText = '';
  try { normalHistoryText = fs.readFileSync(path.join(tmpRoot, '.pet-chat.json'), 'utf8'); } catch (e) {}
  console.log('    正常历史里含陪伴回复「嗯嗯，爱丽丝在听呢」:', normalHistoryText.includes('嗯嗯，爱丽丝在听呢') ? '有（不对！）' : '没有（正确）');

  console.log('\n=== 6. 退出陪伴模式 ===');
  await say('再见');
  console.log('    陪伴状态:', JSON.stringify(agent.companionState()));

  console.log('\n=== 7. 退出后本地指令恢复 ===');
  await say('打开记事本');
  console.log('    动作:', JSON.stringify(actions));

  /* ── 8. 第二道闸：光"不给说明书"不够，模型幻觉出 open_app 也必须调不动 ── */
  console.log('\n=== 8. dispatch 层的模式闸（不看 schemas，直接硬调）===');
  const tools = require('../src/tools');
  const probe = [];
  const probeCtx = {
    config: ctx.config,
    runAction: async (a) => { probe.push(a); return { ok: true, name: a.target }; }
  };
  const safeSchemas = tools.schemas(Object.assign({}, probeCtx, { toolScope: 'safe' }))
    .map((s) => s.function.name);
  console.log('    safe 模式下能看见的工具:', JSON.stringify(safeSchemas));
  const blocked = await tools.dispatch('open_app', '{"target":"notepad"}', Object.assign({}, probeCtx, { toolScope: 'safe' }));
  console.log('    safe 模式硬调 open_app →', blocked);
  console.log('    实际执行了几个动作:', probe.length, '(必须是 0)');
  const passed = await tools.dispatch('open_app', '{"target":"notepad"}', probeCtx);
  console.log('    正常模式调 open_app →', passed, '| 执行动作数:', probe.length, '(必须是 1)');
  const scopeRejected =
    safeSchemas.length === 1 && safeSchemas[0] === 'web_search' &&
    /"ok":false/.test(blocked) && /不可用/.test(blocked) &&
    /"ok":true/.test(passed) &&
    probe.length === 1; // 只有正常模式那一次真的执行了，safe 那一次没落地

  /* ── 判定 ── */
  const problems = [];
  if (!actions.some((a) => a.target === 'uu')) problems.push('预设没打开 UU 加速器');
  if (scripts[0] !== 'hello') problems.push('脚本预设没跑 hello');
  if (agent.companionState().active) problems.push('退出后仍在陪伴模式');
  const companionReq = requests.find((r) => Array.isArray(r.messages) && String(r.messages[0].content).includes('陪伴模式'));
  if (!companionReq) {
    problems.push('没有发出陪伴模式的请求');
  } else {
    // 陪伴模式**只能**看见联网搜索：多一个都不行（开程序、跑脚本、查校园网全在 system 侧）
    const names = (Array.isArray(companionReq.tools) ? companionReq.tools : [])
      .map((t) => (t && t.function && t.function.name) || '')
      .filter(Boolean);
    if (!names.includes('web_search')) problems.push('陪伴模式没给联网搜索工具');
    const leaked = names.filter((n) => n !== 'web_search');
    if (leaked.length) problems.push('陪伴模式漏了系统工具：' + leaked.join(','));
  }
  if (!files.length) problems.push('陪伴记忆没落盘');
  if (normalHistoryText.includes('嗯嗯，爱丽丝在听呢')) problems.push('陪伴模式的对话写进了正常历史');
  if (!scopeRejected) problems.push('陪伴模式下 dispatch 没拦住 open_app（第二道闸失效）');

  console.log('\n结果:', problems.length ? '❌ ' + problems.join(' / ') : '✅ 全部通过');
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  server.close();
  process.exit(problems.length ? 1 : 0);
});
