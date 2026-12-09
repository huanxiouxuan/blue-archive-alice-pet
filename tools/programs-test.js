/* 「打开任意程序 / 关闭任意程序」的解析测试（只读索引，不真的开游戏）
 *
 * 用法：node tools/programs-test.js
 * 覆盖：程序索引（开始菜单/商店/注册表）→ 名字匹配 → 意图解析 → capabilities 报错/启动
 * 唯一真的启动一次的是 node.exe 自己（无参数、无 stdin，起来就退出），不留窗口。
 */
const path = require('path');
const programs = require('../src/programs');
const agent = require('../src/agent');
const { createCapabilities } = require('../src/capabilities');
const { normalizeApps } = require('../src/capabilities');

const ROOT = path.join(__dirname, '..');
let fails = 0;
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  <- ' + (extra || '')}`);
  if (!cond) fails++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  /* ── 一、索引 ──────────────────────────────────────── */
  programs.init(ROOT);
  const t0 = Date.now();
  const r = await programs.ensure({ root: ROOT });
  const ms = Date.now() - t0;
  check('索引可用', !!(r && r.ok), JSON.stringify(r));
  const st = programs.stats();
  console.log(`    索引：${st.count} 个可启动程序（本次 ${ms}ms）`);
  check('索引条目够多（>50）', st.count > 50, String(st.count));

  const kinds = new Set(programs.all().map((e) => e.kind));
  console.log('    条目类型：' + Array.from(kinds).join(', '));

  const f1 = programs.find('计算器', 3);
  check('能按中文名找到「计算器」', f1.length > 0 && f1[0].name.includes('计算器'), JSON.stringify(f1[0]));
  const f2 = programs.find('steam', 3);
  check('能按英文名找到 Steam', f2.length > 0 && /steam/i.test(f2[0].name), JSON.stringify(f2[0]));
  check('乱码名字查不到', programs.find('绝对不存在的程序xyz', 3).length === 0);

  const exeHit = programs.all().find((e) => e.kind === 'exe' && e.exe);
  if (exeHit) {
    check('hasPath 认得出索引里的 exe', programs.hasPath(exeHit.exe), exeHit.exe);
  }
  check('hasPath 拒绝索引外的 exe', !programs.hasPath('C:\\Windows\\System32\\notepad.exe'));

  /* ── 二、意图解析 ───────────────────────────────────── */
  const apps = normalizeApps([]);
  const closeTargets = [
    { key: 'limbus', name: '边狱巴士', words: ['边狱巴士', '巴士'], names: ['AALC.exe'] }
  ];
  const fakeFind = (q) => programs.find(q, 1);
  const P = (t) => agent.parseIntent(t, apps, closeTargets, fakeFind);

  let it = P('打开计算器');
  check('「打开计算器」→ 白名单 key', it.action && it.action.type === 'open-app' && it.action.target === 'calc', JSON.stringify(it));

  it = P('打开 Keil uVision5');
  check('「打开 Keil uVision5」→ 查索引按名字开', it.action && it.action.type === 'open-app' && !!it.action.name, JSON.stringify(it));

  it = P('打开 D:\\Tools\\demo.exe');
  check('「打开 <路径>」→ 直接按路径', it.action && it.action.path === 'D:\\Tools\\demo.exe', JSON.stringify(it));

  it = P('关闭边狱巴士');
  check('「关闭边狱巴士」→ 配置里的进程名', it.action && it.action.type === 'close-app' && it.action.names[0] === 'AALC.exe', JSON.stringify(it));

  it = P('关闭微信');
  check('「关闭微信」→ 本地抠名字（不再需要配置）', it.action && it.action.type === 'close-app' && it.action.names[0] === '微信', JSON.stringify(it));

  it = P('把浏览器关了');
  check('「把浏览器关了」→ 抠出「浏览器」', it.action && it.action.type === 'close-app' && it.action.names[0] === '浏览器', JSON.stringify(it));

  it = P('关闭');
  check('只说「关闭」→ 不当命令', !it.action, JSON.stringify(it));
  it = P('关闭所有程序');
  check('「关闭所有程序」→ 不瞎猜', !it.action, JSON.stringify(it));
  it = P('别打开记事本');
  check('「别打开记事本」→ 不打开', !it.action, JSON.stringify(it));

  /* ── 三、capabilities ──────────────────────────────── */
  const cap = createCapabilities({
    ROOT,
    getWin: () => null,
    shell: { openPath: async () => '' },
    loadConfig: () => ({}),
    dbg: (...a) => console.log('    [dbg]', ...a)
  });

  let res = await cap.run({ type: 'open-app', name: '绝对不存在的程序xyz' });
  check('开不存在的程序 → 明确报错', res.ok === false && /没找到|找不到/.test(res.reason), JSON.stringify(res));

  res = await cap.run({ type: 'open-app', path: path.join(ROOT, '没有这个文件.exe') });
  check('开不存在的路径 → 明确报错', res.ok === false && /找不到/.test(res.reason), JSON.stringify(res));

  res = await cap.run({ type: 'open-app', path: path.join(ROOT, 'run.bat') });
  check('.bat 仍然拒绝', res.ok === false && /只允许/.test(res.reason), JSON.stringify(res));

  // 真的启动一次 node.exe（无参数，起来就退出，不留窗口）
  res = await cap.run({ type: 'open-app', path: process.execPath });
  check('能按绝对路径启动真实 exe', res.ok === true && res.name, JSON.stringify(res));
  await sleep(400);

  console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
  process.exit(fails ? 1 : 0);
}

main().catch((e) => {
  console.error('测试崩了：', e);
  process.exit(1);
});
