/* 进程的"看"和"杀" —— 只管这两件事，不碰窗口、不 require electron。
 *
 * 设计约束（都是踩出来的）：
 *  1. **枚举只能用 PowerShell**：tasklist 拿不到窗口标题，而"边狱巴士"这种中文名
 *     只有标题里才有；进程名是 aalc.exe，用户根本不会那么说。
 *  2. **中文会变问号**：Windows PowerShell 5.1 往管道输出时默认用 ANSI 代码页，
 *     必须在 PowerShell 里显式把 OutputEncoding 设成 UTF-8，否则标题全是 "???"。
 *  3. **杀进程有红线**：System / csrss / winlogon 这类杀一个就直接蓝屏或掉会话，
 *     宠物自己也不能杀（等于让用户失去唯一能"撤销"的入口）。红线在下面 refuse() 里。
 *  4. **杀完要复核**：taskkill 返回 0 不代表进程真的没了（权限、时序都会骗人）。
 *     这一层必须自己去再列一次，否则又是一种"假成功"。
 */

'use strict';

const { execFile } = require('child_process');

const PS_TIMEOUT = 8000;
const MAX_BUFFER = 4 * 1024 * 1024;

/* 枚举脚本：一次拿全，别按名字一个个查（每次都要起一个 PowerShell，200ms 起步） */
const PS_LIST = [
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  'try { $ps = @(Get-Process -ErrorAction Stop) } catch { $ps = @() }',
  '$out = foreach ($p in $ps) {',
  '  if ($p.Id -le 4) { continue }',
  '  [pscustomobject]@{',
  '    pid = $p.Id',
  '    name = $p.ProcessName',
  '    title = [string]$p.MainWindowTitle',
  '    mem = [int64]$p.WorkingSet64',
  '  }',
  '}',
  'ConvertTo-Json -InputObject @($out) -Compress -Depth 3'
].join('\r\n');

/* ── 红线：这些进程一律不杀 ──────────────────────────
 * CORE：杀掉会蓝屏 / 直接掉会话 / 系统立即不可用
 * SHELL：杀掉桌面、任务栏、输入法会消失（explorer 单独放行，见 SOFT_WARN）
 * SELF：宠物自己。杀了它，用户就再也没有"确认框"这一层保护了
 */
const CORE = new Set([
  'system', 'idle', 'registry', 'memory compression', 'secure system',
  'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'lsaiso',
  'svchost', 'fontdrvhost', 'audiodg', 'dwm', 'sgrmbroker', 'spoolsv',
  'securityhealthservice', 'wudfhost', 'trustedinstaller'
]);

const SHELL = new Set([
  'sihost', 'ctfmon', 'textinputhost', 'startmenuexperiencehost',
  'shellexperiencehost', 'searchhost', 'searchapp', 'runtimebroker',
  'taskhostw', 'applicationframehost', 'lockapp', 'logonui'
]);

/* 杀它是合法的，但会让桌面和任务栏消失几秒（Windows 一般会自动拉起来） */
const SOFT_WARN = new Set(['explorer']);

/* 宠物自己（Electron 主进程就叫 electron.exe） */
const SELF = new Set(['electron']);

function stripExe(name) {
  return String(name || '').trim().toLowerCase().replace(/\.exe$/, '');
}

function normalizeProc(p) {
  return {
    pid: Number(p && p.pid) || 0,
    name: String((p && p.name) || '').trim(),
    title: String((p && p.title) || '').trim(),
    mem: Number((p && p.mem) || 0)
  };
}

/** 枚举全部进程。失败返回 { ok:false, reason }，绝不抛。
 *
 * ★ 带 3 秒缓存：一次要起 PowerShell、读 400+ 进程，实测 1.3~1.5 秒。
 *   模型一轮里可能连问两次（先找、再确认），没必要重复付这个钱。
 *   要真实结果（杀完复核）就传 fresh=true。
 */
let cache = { at: 0, data: null };
const CACHE_MS = 3000;

function listProcesses(fresh) {
  if (!fresh && cache.data && Date.now() - cache.at < CACHE_MS) {
    return Promise.resolve(cache.data);
  }
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_LIST],
      { windowsHide: true, timeout: PS_TIMEOUT, maxBuffer: MAX_BUFFER, encoding: 'utf8' },
      (err, stdout) => {
        if (err && !String(stdout || '').trim()) {
          return resolve({ ok: false, reason: `列进程失败：${(err && err.message) || err}`, procs: [] });
        }
        let raw = String(stdout || '').trim();
        if (!raw) return resolve({ ok: true, procs: [] });
        let data;
        try {
          data = JSON.parse(raw);
        } catch (e) {
          return resolve({ ok: false, reason: '进程列表解析失败（PowerShell 输出不是 JSON）', procs: [] });
        }
        const list = (Array.isArray(data) ? data : [data]).map(normalizeProc).filter((p) => p.pid > 4 && p.name);
        const out = { ok: true, procs: list };
        cache = { at: Date.now(), data: out };
        resolve(out);
      }
    );
  });
}

/** 给模型看的筛选：keyword 匹配进程名或窗口标题（大小写不敏感）。 */
function filterProcs(procs, keyword) {
  const k = stripExe(keyword);
  if (!k) return procs.slice();
  return procs.filter(
    (p) => p.name.toLowerCase().includes(k) || p.title.toLowerCase().includes(k)
  );
}

/**
 * 按"人名/进程名"或 PID 找出真正要杀的进程。
 *
 * 匹配顺序（宽进严出：先找全，让人在确认框里看清楚）：
 *   1. PID 精确命中
 *   2. 进程名完全相等（忽略 .exe / 大小写）
 *   3. 进程名包含关键词（"AALC" 命中 "aalc"）
 *   4. 窗口标题包含关键词（用户说"边狱巴士"，进程名是 aalc.exe）
 *
 * @returns {{ targets:Array, refused:Array<{name:string,why:string}>, missing:string[] }}
 */
function resolveTargets(procs, query, opts) {
  const q = query || {};
  const o = opts || {};
  const protectPids = new Set((o.protectPids || []).map(Number).filter(Boolean));

  const targets = [];
  const refused = [];
  const missing = [];
  const seen = new Set();

  const denyWhy = (p) => {
    const n = stripExe(p.name);
    if (protectPids.has(p.pid) || SELF.has(n)) return '这是爱丽丝自己，关掉就没人能帮你确认了';
    if (CORE.has(n)) return '系统核心进程，关掉 Windows 会直接瘫痪或蓝屏';
    // 商店应用（UWP）的窗口标题挂在宿主上，按标题关会把所有商店应用一起关掉。
    // 真正的应用进程（CalculatorApp.exe 这种）没有被拒绝，说它的进程名就能关。
    if (n === 'applicationframehost') return '商店应用的窗口宿主，按标题关会连带关掉别的商店应用（说进程名才准，例如 CalculatorApp）';
    if (SHELL.has(n)) return '桌面环境进程，关掉图标/输入法会全部消失';
    return '';
  };

  const take = (p) => {
    if (!p || seen.has(p.pid)) return;
    seen.add(p.pid);
    const why = denyWhy(p);
    if (why) {
      // 同一个进程名往往有十几个实例（chrome、svchost），拒绝理由只需要说一遍
      if (!refused.some((r) => stripExe(r.name) === stripExe(p.name))) {
        refused.push({ pid: p.pid, name: p.name, title: p.title, why });
      }
    } else {
      targets.push(p);
    }
  };

  const byPid = new Set((Array.isArray(q.pids) ? q.pids : []).map((n) => Number(n)).filter(Boolean));
  for (const p of procs) if (byPid.has(p.pid)) take(p);

  const names = (Array.isArray(q.names) ? q.names : [q.names])
    .map(stripExe)
    .filter(Boolean);
  for (const name of names) {
    const exact = procs.filter((p) => stripExe(p.name) === name);
    if (exact.length) {
      exact.forEach(take);
      continue;
    }
    const loose = procs.filter(
      (p) => stripExe(p.name).includes(name) || p.title.toLowerCase().includes(name)
    );
    if (loose.length) loose.forEach(take);
    else if (!missing.includes(name)) missing.push(name);
  }

  return { targets, refused, missing };
}

/** taskkill 一批 PID。返回原始的 ok/失败清单，不含"关掉没有"的判断。 */
function killPids(pids) {
  const list = (Array.isArray(pids) ? pids : []).map(Number).filter((n) => n > 4);
  if (!list.length) return Promise.resolve({ ok: false, reason: '没有有效的 PID' });
  const args = [];
  for (const pid of list) args.push('/PID', String(pid));
  args.push('/T', '/F'); // /T 连子进程一起，/F 强制（不弹"是否结束"）
  return new Promise((resolve) => {
    execFile('taskkill', args, { windowsHide: true, timeout: 15000, encoding: 'utf8' }, (err) => {
      // taskkill 的中文输出在不同代码页下是乱码，只信退出码；具体哪个没关掉由复核决定
      resolve({ ok: !err, reason: err ? String((err && err.message) || err) : '' });
    });
  });
}

/**
 * 只查这几个 PID 还在不在。
 *
 * ★ 用 process.kill(pid, 0)：这是"发一个 0 号信号"，只探测存在性、不真的动手，
 *   完全在进程内完成（0 毫秒）。原来这里是再起一次 PowerShell 查（1.1 秒）——
 *   关完程序到气泡回话之间只差这一下，用户能直接感觉到卡。
 * ★ EPERM 也算"还活着"：进程存在但当前权限杀不动（比如更高级别的服务）。
 * ★ 唯一的理论风险是 Windows 的 PID 复用（刚关掉就被别的进程占用），
 *   概率极低，而且真发生了也只是复核结果偏保守。
 */
function alivePids(pids) {
  const list = (Array.isArray(pids) ? pids : []).map(Number).filter((n) => n > 4);
  const alive = new Set();
  for (const pid of list) {
    try {
      process.kill(pid, 0);
      alive.add(pid);
    } catch (e) {
      if (e && e.code === 'EPERM') alive.add(pid);
    }
  }
  return Promise.resolve(alive);
}

/**
 * 杀掉并复核：等一小会儿再确认这些 PID 还在不在。
 * ★ 不信 taskkill 的返回值 —— 权限不足时它可能报错但部分成功，反过来也可能报成功却没关掉。
 * @param {number[]} pids
 * @param {{known?:Array, waitMs?:number}} opts
 *   known 传调用方已经列到的那几条进程记录，省一次 1.4 秒的全表枚举
 * @returns {{ ok:boolean, killed:Array, alive:Array }}
 */
async function killAndVerify(pids, opts) {
  const list = (Array.isArray(pids) ? pids : []).map(Number).filter((n) => n > 4);
  if (!list.length) return { ok: false, killed: [], alive: [] };
  const o = opts || {};

  let known = Array.isArray(o.known) && o.known.length ? o.known.filter((p) => list.includes(p.pid)) : null;
  if (!known || !known.length) {
    const before = await listProcesses(true);
    known = before.ok
      ? list.map((pid) => before.procs.find((p) => p.pid === pid)).filter(Boolean)
      : list.map((pid) => ({ pid, name: '', title: '', mem: 0 }));
  }

  const r = await killPids(list);

  // 轮询而不是死等：taskkill /F 之后进程通常 100~200ms 内就没了，
  // 固定 sleep 800ms 是白等；真关不掉的才走满上限（默认 1.5 秒）
  const maxWait = Number(o.waitMs) >= 0 ? Number(o.waitMs) : 1500;
  let stillAlive = await alivePids(list);
  for (let waited = 0; waited < maxWait && stillAlive.size; waited += 100) {
    await new Promise((res) => setTimeout(res, 100));
    stillAlive = await alivePids(list);
  }

  const alive = known.filter((p) => stillAlive.has(p.pid));
  const killed = known.filter((p) => !stillAlive.has(p.pid));

  return {
    ok: alive.length === 0,
    reason: r.ok ? '' : r.reason,
    killed,
    alive
  };
}

module.exports = {
  listProcesses,
  alivePids,
  filterProcs,
  resolveTargets,
  killPids,
  killAndVerify,
  stripExe,
  // 给设置界面/测试用
  CORE,
  SHELL,
  SOFT_WARN,
  SELF
};
