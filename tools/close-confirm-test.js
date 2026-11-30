/* 关闭程序的「对话式确认」测试（自带被关目标，不碰任何真实程序）
 *
 * 用法：node tools/close-confirm-test.js
 * 它 spawn 一个只空转的 node 子进程当靶子，走一遍：
 *   问 → 无关的话 → 再问 → 取消 → 再问 → 确认 → 过期
 * 全程只用 pids 精确指定，不会误伤别的进程。
 */
const path = require('path');
const { spawn } = require('child_process');
const { createCapabilities } = require('../src/capabilities');
const { answerOf } = require('../src/text-intent');

const ROOT = path.join(__dirname, '..');
let fails = 0;
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  <- ' + (extra || '')}`);
  if (!cond) fails++;
}

function dummy() {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  return child;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  /* ── 一、answerOf 的边界 ───────────────────────────── */
  const yes = ['关闭', '关', '关掉吧', '好', '好的', '确认', '确定', '可以', '嗯嗯', 'OK', '来吧', '好的。'];
  const no = ['不用', '取消', '算了', '先不', '别关', '等一下'];
  const neither = ['关闭边狱巴士', '好的，顺便打开记事本', '你好', '现在几点', '帮我关掉边狱巴士'];
  for (const t of yes) check(`answerOf("${t}") = yes`, answerOf(t) === 'yes', String(answerOf(t)));
  for (const t of no) check(`answerOf("${t}") = no`, answerOf(t) === 'no', String(answerOf(t)));
  for (const t of neither) check(`answerOf("${t}") = null`, answerOf(t) === null, String(answerOf(t)));

  /* ── 二、完整流程 ──────────────────────────────────── */
  const cap = createCapabilities({
    ROOT,
    getWin: () => null,
    shell: {},
    loadConfig: () => ({}),
    dbg: (...a) => console.log('    [dbg]', ...a)
  });

  const c1 = dummy();
  await sleep(800);

  // 1) 问：应该只问不做
  let r = await cap.run({ type: 'close-app', pids: [c1.pid], reason: '测试一下' });
  check('close-app 返回 pending', r && r.pending === true, JSON.stringify(r));
  check('询问里带 PID', String(r.ask || '').includes(String(c1.pid)), r.ask);
  check('问完程序还活着', alive(c1.pid));
  check('pendingAsk 拿得到原文', cap.pendingAsk() === r.ask);
  console.log('---- 询问原文 ----\n' + r.ask + '\n-----------------');

  // 2) 说了别的事 → 当作没回答，pending 丢弃
  let a = await cap.answerPending('帮我打开记事本');
  check('无关的话 → null', a === null, JSON.stringify(a));
  check('无关的话 → pending 已清', cap.pendingAsk() === '' && cap.pendingInfo() === null);
  check('无关的话 → 程序还活着', alive(c1.pid));

  // 3) 再问一次，然后取消
  r = await cap.run({ type: 'close-app', pids: [c1.pid] });
  check('第二次询问 pending', !!(r && r.pending));
  a = await cap.answerPending('不用');
  check('取消 → 有回复', !!(a && a.text), JSON.stringify(a));
  check('取消 → 程序还活着', alive(c1.pid));
  console.log('    取消回复：' + (a && a.text));

  // 4) 再问一次，确认关闭
  r = await cap.run({ type: 'close-app', pids: [c1.pid] });
  check('第三次询问 pending', !!(r && r.pending));
  a = await cap.answerPending('关闭');
  check('确认 → 有回复', !!(a && a.text), JSON.stringify(a));
  console.log('    关闭回复：' + (a && a.text));
  check('确认 → 程序被关掉', !alive(c1.pid), '这个 pid 还活着');

  // 5) 过期：问完 4 分钟后再回「关闭」，不能动手
  const c2 = dummy();
  await sleep(800);
  r = await cap.run({ type: 'close-app', pids: [c2.pid] });
  check('第四次询问 pending', !!(r && r.pending));
  const realNow = Date.now;
  Date.now = () => realNow() + 4 * 60 * 1000;
  a = await cap.answerPending('关闭');
  Date.now = realNow;
  check('过期 → 有回复且提到过期', !!(a && /过期/.test(a.text)), JSON.stringify(a));
  check('过期 → 程序没被关', alive(c2.pid));
  console.log('    过期回复：' + (a && a.text));

  try { process.kill(c2.pid); } catch (e) {}

  console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
  process.exit(fails ? 1 : 0);
}

main().catch((e) => {
  console.error('测试崩了：', e);
  process.exit(1);
});
