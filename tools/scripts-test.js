// 脚本管理自测：清单解析、触发词匹配、路径边界、前台/后台执行
const path = require('path');
const fs = require('fs');
const os = require('os');
const S = require('../src/scripts');

const ROOT = path.join(__dirname, '..');
let fail = 0;
function check(cond, msg) {
  console.log((cond ? 'OK   ' : 'FAIL ') + msg);
  if (!cond) fail++;
}

(async () => {
  // 1) 清单元数据
  const reg = S.loadRegistry(ROOT);
  check(!reg.error, '清单能读出来' + (reg.error ? '：' + reg.error : ''));
  check(reg.scripts.length >= 2, `清单里有 ${reg.scripts.length} 个脚本`);
  const net = reg.scripts.find((s) => s.id === 'netlogin');
  check(!!net, '清单里有校园网登录');
  check(net && net.kind === 'electron' && net.background === true, '校园网登录 = electron + 后台运行');
  const limbus = reg.scripts.find((s) => s.id === 'limbus');
  check(!!limbus, '清单里有打开边狱巴士');
  check(limbus && limbus.kind === 'py' && limbus.background === false, '边狱巴士 = py + 前台（要回话）');
  check(limbus && limbus.timeout === 150000, '边狱巴士超时放宽到 150 秒（含 UAC 等待）');
  if (limbus) {
    const b = S.buildCommand(ROOT, limbus);
    check(!b.error && /py(\.exe)?$|python/i.test(b.cmd), 'py 脚本走 python 解释器：' + (b.error || b.cmd));
    check(!b.error && b.args.some((a) => /limbus\.py$/.test(a)), '参数里有 limbus.py');
  }

  // 2) 触发词匹配
  const cases = [
    ['连接校园网', 'netlogin'],
    ['登录校园网', 'netlogin'],
    ['帮我连一下校园网', 'netlogin'],
    ['连接 校园网', 'netlogin'],
    ['帮我联网', 'netlogin'],
    ['运行示例脚本', 'hello'],
    ['打开边狱巴士', 'limbus'],
    ['帮我启动边狱巴士', 'limbus'],
    ['边狱巴士开一下', 'limbus'],
    ['校园网现在怎么样', null],
    ['今天几点', null],
    ['打开记事本', null]
  ];
  for (const [input, expect] of cases) {
    const hit = S.match(input, reg);
    const got = hit ? hit.id : null;
    check(got === expect, `"${input}" → ${got || '不触发'}（期望 ${expect || '不触发'}）`);
  }

  // 3) 路径边界：不许跑项目外的脚本
  const bad = { id: 'x', name: 'x', kind: 'node', target: '../outside.js', args: [], triggers: ['x'], background: false };
  const b1 = S.buildCommand(ROOT, bad);
  check(!!b1.error, '项目外的脚本被拒绝：' + (b1.error || ''));

  const missing = { id: 'y', name: 'y', kind: 'node', target: 'scripts/__nope__.js', args: [], triggers: ['y'], background: false };
  const b2 = S.buildCommand(ROOT, missing);
  check(!!b2.error && /找不到/.test(b2.error), '不存在的脚本被拒绝：' + (b2.error || ''));

  const weird = { id: 'z', name: 'z', kind: 'ruby', target: 'scripts/hello.js', args: [], triggers: ['z'], background: false };
  const b3 = S.buildCommand(ROOT, weird);
  check(!!b3.error, '不支持的类型被拒绝：' + (b3.error || ''));

  // 4) 前台执行：拿得到输出
  const hello = reg.scripts.find((s) => s.id === 'hello');
  if (hello) {
    const r = await S.runEntry(ROOT, hello, {});
    check(r.ok && !!r.out, '示例脚本前台执行并回传输出：' + JSON.stringify(r).slice(0, 100));
  }

  // 5) 回话模板
  check(/这就去办/.test(S.replyText({ name: '校园网登录' })), '默认回话有"这就去办"');
  check(S.replyText({ name: 'x', say: '自定义回话' }) === '自定义回话', '自定义回话生效');

  // 6) 清单语法错误要能被看见
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-'));
  fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'scripts', 'registry.json'), '{ 坏掉的 json', 'utf8');
  const badReg = S.loadRegistry(tmp);
  check(/语法错误/.test(badReg.error || ''), '清单语法错误会报出来：' + (badReg.error || ''));

  console.log(fail ? `\n${fail} 项失败` : '\n全部通过');
  process.exit(fail ? 1 : 0);
})();
