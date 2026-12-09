/* 脚本生成能力的自测（不需要 electron、不碰真脚本目录）
 *
 *   node tools/scriptgen-test.js
 *
 * 全程在临时目录里跑：自己造 脚本/生成/ 和 scripts/registry.json，
 * 最后把临时目录删掉 —— 绝不会动老师真正的脚本。
 */
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

const scriptgen = require('../src/scriptgen');
const { createCapabilities } = require('../src/capabilities');

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${extra ? '  → ' + extra : ''}`);
  }
}

function section(t) {
  console.log('\n' + t);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-scriptgen-'));

function setup() {
  fs.mkdirSync(path.join(TMP, '脚本', '生成'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'scripts', 'registry.json'), JSON.stringify({
    _说明: '测试清单',
    scripts: [{
      id: 'hello',
      name: '示例',
      triggers: ['运行示例'],
      kind: 'node',
      target: 'scripts/hello.js',
      background: false
    }]
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(TMP, 'scripts', 'hello.js'), "console.log('hi from hello');\n", 'utf8');
}

async function main() {
  setup();

  section('一、文件名清洗');
  ok('没扩展名补 .js', scriptgen.sanitizeName('备份文档').name === '备份文档.js');
  ok('带路径只取文件名', scriptgen.sanitizeName('生成/../x.js').name === 'x.js');
  ok('拒绝 .exe', !!scriptgen.sanitizeName('evil.exe').error);
  ok('拒绝以点开头', !!scriptgen.sanitizeName('.env').error);
  ok('拒绝 Windows 保留名', !!scriptgen.sanitizeName('con.js').error);
  ok('接受 .py', scriptgen.sanitizeName('抓数据.py').kind === 'py');

  section('二、语法闸');
  ok('语法错被拦下', !!scriptgen.jsSyntaxError('function ( {', 'a.js'));
  ok('正常代码通过', scriptgen.jsSyntaxError("const a = 1; console.log(a);", 'a.js') === '');

  section('三、写入');
  const bad = scriptgen.write(TMP, { name: '坏的.js', code: 'if (' });
  ok('语法错不落盘', bad.ok === false && !fs.existsSync(path.join(TMP, scriptgen.GEN_DIR, '坏的.js')), bad.error);

  const w1 = scriptgen.write(TMP, {
    name: '计数.js',
    purpose: '测试用',
    code: "let n = 0; for (const f of [1,2,3]) n += f; console.log('合计', n);\n"
  });
  ok('写进 脚本/生成/', w1.ok === true && w1.rel === '脚本/生成/计数.js', w1.error);
  const text = fs.readFileSync(w1.abs, 'utf8');
  ok('带文件头注释', text.startsWith('// 由爱丽丝生成'));
  ok('内容完整', text.includes("console.log('合计', n)"));

  const w2 = scriptgen.write(TMP, { name: '计数.js', code: 'console.log(1)' });
  ok('同名不覆盖', w2.ok === false && w2.exists === true);

  const w3 = scriptgen.write(TMP, { name: '计数.js', code: "console.log('合计', 6);", overwrite: true });
  ok('overwrite=true 才能覆盖', w3.ok === true && w3.overwritten === true);

  const bat = scriptgen.write(TMP, { name: '说你好.bat', code: 'echo 你好\n' });
  const batText = fs.readFileSync(bat.abs, 'utf8');
  ok('bat 自动补 chcp 65001', /\r\nchcp 65001 >nul\r\n/.test(batText));
  ok('bat 用 CRLF', batText.includes('\r\n'));

  const warn = scriptgen.write(TMP, {
    name: '危险.js',
    code: "const fs = require('fs');\nfs.rmSync('D:/tmp', { recursive: true, force: true });\n"
  });
  ok('危险操作给出提醒', warn.ok === true && warn.warnings.length > 0, JSON.stringify(warn.warnings));

  section('四、路径边界');
  // ★ 2026-12-04 起：启动器可以启动「脚本文件夹外」的脚本，所以不锁目录了，
  //   只锁两件事 —— 必须是脚本扩展名、文件必须真的存在。
  ok('拒绝 exe（只认脚本）', !!scriptgen.resolve(TMP, 'C:/Windows/system32/calc.exe').error);
  ok('拒绝找不到的绝对路径', !!scriptgen.resolve(TMP, 'C:/nope/x.js').error);
  ok('拒绝非白名单扩展名', !!scriptgen.resolve(TMP, '脚本/生成/x.txt').error);
  ok('找不到时报错', !!scriptgen.resolve(TMP, '脚本/生成/没有这个.js').error);
  ok('接受 生成/ 里的文件', scriptgen.resolve(TMP, '脚本/生成/计数.js').kind === 'node');
  ok('接受 scripts/ 里的启动器', scriptgen.resolve(TMP, 'scripts/hello.js').kind === 'node');
  ok('只给文件名也能找到（脚本/生成/）', scriptgen.resolve(TMP, '计数.js').fromGen === true);

  const outside = path.join(os.tmpdir(), 'alice-outside-' + Date.now() + '.js');
  fs.writeFileSync(outside, "console.log('外部脚本跑起来了');\n", 'utf8');
  ok('接受脚本文件夹外的绝对路径', scriptgen.resolve(TMP, outside).abs === outside, outside);

  section('五、执行 + 确认闸');
  const caps = createCapabilities({
    ROOT: TMP,
    getWin: () => null,
    shell: {},
    loadConfig: () => ({ chat: { allowScripts: true } }),
    dbg: () => {}
  });

  // 未登记的脚本：先返回 pending，不执行
  const pend = await caps.run({ type: 'script', file: '脚本/生成/计数.js' });
  ok('未登记脚本先问人', pend.ok === false && pend.pending === true);
  ok('询问里带代码预览', /合计/.test(pend.ask || ''), pend.ask);

  const yes = await caps.answerPending('运行');
  ok('回「运行」才真的跑', !!yes && /合计 6/.test(yes.text), yes && yes.text);

  const no = await (async () => {
    await caps.run({ type: 'script', file: '脚本/生成/计数.js' });
    return caps.answerPending('不用');
  })();
  ok('回「不用」就不跑', !!no && /不跑/.test(no.text), no && no.text);

  const inFlight = await (async () => {
    await caps.run({ type: 'script', file: '脚本/生成/计数.js' });
    return caps.answerPending('顺便帮我打开记事本');
  })();
  ok('答非所问不算同意', inFlight === null);

  // 脚本文件夹外的脚本：同一套确认闸，确认后照样跑得了
  const outPend = await caps.run({ type: 'script', file: outside });
  ok('外部脚本也先问人', outPend.ok === false && outPend.pending === true);
  const outYes = await caps.answerPending('运行');
  ok('外部脚本确认后能跑', !!outYes && /外部脚本跑起来了/.test(outYes.text), outYes && outYes.text);

  // 通用启动器 scripts/run.js：同一套"怎么跑"的规则，能启动外部脚本
  const launcher = path.join(__dirname, '..', 'scripts', 'run.js');
  if (fs.existsSync(launcher)) {
    const cp = require('child_process');
    const out = cp.execFileSync(process.execPath, [launcher, outside], { encoding: 'utf8' });
    ok('scripts/run.js 能启动外部脚本', /外部脚本跑起来了/.test(out), out.trim());
  }

  // 清单里登记过的脚本：直接跑，不弹确认
  const direct = await caps.run({ type: 'script', file: 'scripts/hello.js' });
  ok('已登记脚本直接跑', direct.ok === true && /hi from hello/.test(direct.out || ''), JSON.stringify(direct));

  const byId = await caps.run({ type: 'script', id: 'hello' });
  ok('按 id 也能跑', byId.ok === true);

  const off = createCapabilities({
    ROOT: TMP,
    getWin: () => null,
    shell: {},
    loadConfig: () => ({ chat: { allowScripts: false } }),
    dbg: () => {}
  });
  const blocked = await off.run({ type: 'script', file: 'scripts/hello.js' });
  ok('开关关掉就不跑', blocked.ok === false && /没有打开/.test(blocked.reason || ''));

  section('六、清单');
  const listed = await caps.run({ type: 'list-scripts' });
  ok('列得出脚本', listed.ok === true && listed.entries.length >= 4, String(listed.entries.length));
  ok('标出哪些是生成的', listed.entries.some((e) => e.generated && e.rel.includes('计数.js')));
  ok('标出清单登记状态', listed.entries.some((e) => e.registered && e.registered.id === 'hello'));

  section('七、登记');
  const reg = await caps.run({
    type: 'register-script',
    file: '脚本/生成/计数.js',
    triggers: ['数一下', '算个合计'],
    name: '计数',
    say: '好的老师～'
  });
  ok('登记成功', reg.ok === true && !!reg.id, reg.error);
  const regJson = JSON.parse(fs.readFileSync(path.join(TMP, 'scripts', 'registry.json'), 'utf8'));
  ok('清单里多了一条', regJson.scripts.some((s) => s.target === '脚本/生成/计数.js' && s.triggers.includes('数一下')));
  ok('保留原有条目和说明', regJson.scripts.length === 2 && !!regJson['_说明']);

  const reg2 = await caps.run({
    type: 'register-script',
    file: '脚本/生成/计数.js',
    triggers: ['数一下'],
    name: '计数'
  });
  ok('重复登记是更新不是新增', reg2.ok === true && reg2.updated === true &&
    JSON.parse(fs.readFileSync(path.join(TMP, 'scripts', 'registry.json'), 'utf8')).scripts.length === 2);

  const afterReg = await caps.run({ type: 'script', file: '脚本/生成/计数.js' });
  ok('登记后不再逐次确认', afterReg.ok === true && /合计 6/.test(afterReg.out || ''), JSON.stringify(afterReg));

  console.log(`\n${fail ? '✗' : '✓'} ${pass} 通过 / ${fail} 失败`);
  return fail === 0;
}

main()
  .then((done) => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
    process.exit(done ? 0 : 1);
  })
  .catch((e) => {
    console.error('测试崩了：', e);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (err) {}
    process.exit(1);
  });
