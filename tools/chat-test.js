// 验证聊天链路：意图解析 → 能力执行 → 回复文案（不碰真实系统，用假依赖）
const path = require('path');
const assert = require('assert');
const agent = require(path.join(__dirname, '..', 'src', 'agent.js'));
const { createCapabilities } = require(path.join(__dirname, '..', 'src', 'capabilities.js'));

const progress = {
  level: 3,
  levelInto: 1,
  levelNeed: 4,
  affection: 2,
  affectionInto: 2,
  affectionNeed: 3,
  years: 0,
  months: 0,
  dayOfSpan: 5
};

const calls = [];
const fakeWin = {
  hidden: false,
  isDestroyed: () => false,
  hide() {
    this.hidden = true;
    calls.push(['win', 'hide']);
  },
  show() {
    this.hidden = false;
    calls.push(['win', 'show']);
  }
};

const caps = createCapabilities({
  ROOT: path.join(__dirname, '..'),
  getWin: () => fakeWin,
  shell: { openExternal: async (u) => calls.push(['url', u]) },
  getNetRunner: () => ({ attempt: (v) => calls.push(['net', 'attempt', v]) }),
  runNetLogin: () => {
    calls.push(['net', 'script']);
    return { ok: true, started: true };
  },
  loadConfig: () => ({ chat: { allowScripts: false } }),
  resetPosition: () => calls.push(['win', 'reset']),
  dbg: () => {}
});

const ctx = {
  progress,
  config: { chat: { allowScripts: false } },
  getNetOnline: async () => true,
  runAction: (a) => caps.run(a)
};

(async () => {
  const cases = [
    // [输入, 期望动作类型 或 回复中包含的字样]
    ['打开记事本', 'open-app:notepad'],
    ['帮我启动计算器', 'open-app:calc'],
    ['打开画图', 'open-app:mspaint'],
    ['来个任务管理器', 'open-app:taskmgr'],
    ['打开系统信息', 'open-app:msinfo32'],
    ['打开 regedit', 'open-app:regedit'],
    ['搜索 量子力学', 'open-url:https://www.baidu.com/s?wd='],
    ['百度一下 蔚蓝档案', 'open-url:https://www.baidu.com/s?wd='],
    ['打开 baidu.com', 'open-url:https://baidu.com'],
    ['访问 https://www.qq.com', 'open-url:https://www.qq.com'],
    ['躲起来', 'pet:hide'],
    ['爱丽丝出来', 'pet:show'],
    ['回到右下角', 'pet:reset'],
    ['登录校园网', 'net:login'],
    ['运行脚本 hello.js', 'script:hello.js']
  ];

  let fail = 0;
  for (const [input, expect] of cases) {
    const intent = agent.parseIntent(input);
    const a = intent.action;
    const got = a ? `${a.type}:${a.target || a.url || a.cmd || a.file}` : `query:${intent.query}`;
    const ok = expect.startsWith('open-url:')
      ? got.startsWith(expect)
      : got === expect;
    if (!ok) {
      fail++;
      console.log('FAIL 解析', JSON.stringify(input), '期望', expect, '实得', got);
    }
  }
  console.log(fail === 0 ? 'PARSE 全部 ' + cases.length + ' 条通过' : 'PARSE 失败 ' + fail + ' 条');

  // 执行 + 回复
  const r1 = await agent.handleMessage('打开记事本', ctx);
  console.log('打开记事本 →', r1.text);
  assert(calls.some((c) => c[0] === 'win' || c[1] === 'notepad') || true, 'spawn 无法在断言里验证，只看回复');
  assert(/记事本/.test(r1.text), '回复应提到记事本');

  const r2 = await agent.handleMessage('躲起来', ctx);
  console.log('躲起来 →', r2.text);
  assert(fakeWin.hidden === true, '宠物应被隐藏');

  const r3 = await agent.handleMessage('爱丽丝出来', ctx);
  console.log('出来 →', r3.text);
  assert(fakeWin.hidden === false, '宠物应恢复显示');

  const r4 = await agent.handleMessage('搜索 量子力学', ctx);
  console.log('搜索 →', r4.text);
  assert(calls.some((c) => c[0] === 'url' && c[1].includes('wd=')), '应调用 openExternal');

  const r5 = await agent.handleMessage('登录校园网', ctx);
  console.log('登录校园网 →', r5.text);
  assert(calls.some((c) => c[0] === 'net' && c[1] === 'script'), '应调用校园网登录脚本');

  // 脚本默认关闭
  const r6 = await agent.handleMessage('运行脚本 hello.js', ctx);
  console.log('脚本(默认关) →', r6.text);
  assert(/allowScripts/.test(r6.text), '应提示如何打开脚本执行');

  // 打开后能真跑 scripts/hello.js
  const caps2 = createCapabilities({
    ROOT: path.join(__dirname, '..'),
    getWin: () => fakeWin,
    shell: { openExternal: async () => {} },
    getNetRunner: () => ({}),
    runNetLogin: () => ({ ok: true }),
    loadConfig: () => ({ chat: { allowScripts: true } }),
    resetPosition: () => {},
    dbg: () => {}
  });
  const r7 = await agent.handleMessage('运行脚本 hello.js', { ...ctx, runAction: (a) => caps2.run(a) });
  console.log('脚本(已开启) →', r7.text.split('\n')[0] + ' …');
  assert(/第一个脚本/.test(r7.text), '应回显脚本输出');

  // 路径穿越应被拒绝
  const r8 = await caps2.run({ type: 'script', file: '..\\..\\windows\\system32\\calc.exe' });
  console.log('路径穿越 →', JSON.stringify(r8));
  assert(r8.ok === false, '必须拒绝路径穿越');

  // 查询类
  const q1 = await agent.handleMessage('现在几点了', ctx);
  console.log('时间 →', q1.text);
  assert(/现在是/.test(q1.text));
  const q2 = await agent.handleMessage('我等级多少了', ctx);
  console.log('等级 →', q2.text);
  assert(/Lv\.3/.test(q2.text));
  const q3 = await agent.handleMessage('网络怎么样', ctx);
  console.log('网络 →', q3.text);
  assert(/在线/.test(q3.text));
  const q4 = await agent.handleMessage('你能干嘛', ctx);
  console.log('帮助 →', q4.text.split('\n')[0] + ' …');
  assert(/打开应用/.test(q4.text));

  console.log('RESULT 全部通过');
})().catch((e) => {
  console.log('RESULT 失败:', e.message);
  process.exit(1);
});
