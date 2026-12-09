/* 脚本管理：用 scripts/registry.json 声明「哪句话 → 跑哪个脚本」。
 *
 * 设计要点：
 *  - 清单由用户维护，只有清单里声明过的脚本才能被对话框触发（比"任意脚本都能跑"安全）
 *  - 只允许项目目录内的脚本，按 kind 用固定解释器启动（不拼 shell 字符串）
 *  - background: true  → 后台跑，立刻返回（适合启动器这种不等结果的脚本）
 *    background: false → 前台跑，捕获输出回给对话框（默认）
 *  - timeout: 前台脚本的超时毫秒数（默认 30 秒；启动外部程序那种给大一点）
 *
 * 这个模块不 require electron，便于单测。
 */
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');
const { intentDirection, CLOSE_RE } = require('./text-intent');

const REGISTRY_REL = path.join('scripts', 'registry.json');

function registryPath(root) {
  return path.join(root || process.cwd(), REGISTRY_REL);
}

function normalize(raw) {
  if (!raw || !raw.id || !raw.target) return null;
  const triggers = (Array.isArray(raw.triggers) ? raw.triggers : [])
    .map((t) => String(t).trim())
    .filter(Boolean);
  if (!triggers.length) return null;
  return {
    id: String(raw.id),
    name: String(raw.name || raw.id),
    desc: String(raw.desc || ''),
    triggers,
    kind: String(raw.kind || 'node').toLowerCase(),
    target: String(raw.target),
    args: Array.isArray(raw.args) ? raw.args.map(String) : [],
    background: raw.background === true, // 默认前台（能拿到输出）
    timeout: Number(raw.timeout) > 0 ? Math.round(Number(raw.timeout)) : 0, // 0 = 用默认超时
    say: raw.say ? String(raw.say) : ''
  };
}

// 读清单：语法错误也要让人看得出来，不能静默失效
function loadRegistry(root) {
  const file = registryPath(root);
  if (!fs.existsSync(file)) return { scripts: [], error: `还没有 ${REGISTRY_REL}`, file };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { scripts: [], error: `registry.json 语法错误：${e.message}`, file };
  }
  const list = Array.isArray(data.scripts) ? data.scripts : [];
  const scripts = list.map(normalize).filter(Boolean);
  return { scripts, error: '', file };
}

// 一句话里命中哪个脚本（取最长的触发词，最具体的优先）
//
// ★ 这里是"子串包含"，不是"整句相等" —— 好处是"帮我打开一下边狱巴士吧"能命中，
//   代价是"关闭边狱巴士"里也含 "边狱巴士"，会被当成启动指令真的把游戏开出来。
//   所以命中之后必须再问一次方向：句子在让某个东西**停下**时，不跑启动类脚本。
//   例外是触发词自己就带关闭语义（"关闭边狱巴士" 将来真做成脚本时），那种仍然命中。
function match(text, registry) {
  const t = String(text || '').replace(/\s+/g, '');
  if (!t || !registry || !registry.scripts) return null;
  const dir = intentDirection(t);
  let best = null;
  for (const s of registry.scripts) {
    for (const trig of s.triggers) {
      const k = trig.replace(/\s+/g, '');
      if (k && t.indexOf(k) >= 0 && (!best || k.length > best.len)) best = { entry: s, len: k.length, key: k };
    }
  }
  if (!best) return null;
  // ★ stop  = "让它停下"；mixed = "关掉再打开"（要重启，本地只开不关是错的）
  //   两种都不跑启动类脚本，交给上层。触发词自身带关闭语义的仍然命中。
  if ((dir === 'stop' || dir === 'mixed') && !CLOSE_RE.test(best.key)) return null;
  return best.entry;
}

// 把清单条目翻译成实际命令；任何非法项都退化成明确错误，不抛异常
function buildCommand(root, entry) {
  const base = root || process.cwd();
  const abs = path.resolve(base, entry.target);
  const rel = path.relative(base, abs);
  const outside = !rel || rel.startsWith('..') || path.isAbsolute(rel);
  // 清单里登记的脚本必须在项目内；但「启动器」这条路允许跑脚本文件夹外的文件
  // （老师明确要的：scripts/ 是启动器目录，可以启动别处的脚本）——
  // 由 scriptgen.resolve 负责校验存在性与扩展名，这里只按 allowOutside 放行。
  if (outside && entry.allowOutside !== true) return { error: '脚本必须放在项目目录里' };
  if (!fs.existsSync(abs)) return { error: `找不到脚本 ${entry.target}` };

  if (entry.kind === 'electron') {
    const exe = path.join(base, 'node_modules', 'electron', 'dist', 'electron.exe');
    if (!fs.existsSync(exe)) return { error: '找不到 electron 可执行文件' };
    return { cmd: exe, args: [abs].concat(entry.args), cwd: base };
  }
  if (entry.kind === 'node') {
    return { cmd: 'node', args: [abs].concat(entry.args), cwd: base };
  }
  if (entry.kind === 'py' || entry.kind === 'python') {
    // 优先用 Windows 自带的 py 启动器：不依赖 PATH 里的 python 是哪一版
    const launcher = path.join(process.env.SystemRoot || 'C:\\Windows', 'py.exe');
    if (fs.existsSync(launcher)) return { cmd: launcher, args: ['-3', abs].concat(entry.args), cwd: path.dirname(abs) };
    return { cmd: 'python', args: [abs].concat(entry.args), cwd: path.dirname(abs) };
  }
  if (entry.kind === 'bat' || entry.kind === 'cmd') {
    // .bat/.cmd 必须经 cmd.exe 启动；路径加引号，防止以后放到带空格的目录
    return { cmd: 'cmd.exe', args: ['/c', `"${abs}"`].concat(entry.args), cwd: path.dirname(abs) };
  }
  if (entry.kind === 'ps1') {
    return {
      cmd: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', abs].concat(entry.args),
      cwd: path.dirname(abs)
    };
  }
  return { error: `不认识的脚本类型：${entry.kind}` };
}

function runEntry(root, entry, opts) {
  const o = opts || {};
  const b = buildCommand(root, entry);
  if (b.error) return Promise.resolve({ ok: false, reason: b.error });
  // 额外环境变量：脚本自己需要（Python 的 UTF-8 输出）时由调用方传进来
  const env = o.env ? Object.assign({}, process.env, o.env) : undefined;

  if (entry.background || o.background) {
    try {
      const child = spawn(b.cmd, b.args, {
        cwd: b.cwd || root,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env
      });
      child.on('error', (e) => o.dbg && o.dbg('SCRIPT-ERR', String(e && e.message)));
      child.unref();
      return Promise.resolve({ ok: true, started: true });
    } catch (e) {
      return Promise.resolve({ ok: false, reason: String((e && e.message) || e) });
    }
  }

  return new Promise((resolve) => {
    execFile(
      b.cmd,
      b.args,
      { cwd: b.cwd || root, windowsHide: true, timeout: o.timeout || entry.timeout || 30000, maxBuffer: 1024 * 1024, env },
      (err, stdout, stderr) => {
        const out = (String(stdout || '') + (stderr ? (String(stdout || '') ? '\n' : '') + stderr : '')).trim();
        if (err && err.killed) return resolve({ ok: false, reason: `脚本超时（${Math.round((o.timeout || entry.timeout || 30000) / 1000)} 秒）`, out });
        if (err && !out) return resolve({ ok: false, reason: String(err.message || err) });
        resolve({ ok: true, out });
      }
    );
  });
}

// 给对话框用的默认回话
function replyText(entry) {
  if (entry && entry.say) return entry.say;
  return `好的老师，「${(entry && entry.name) || '脚本'}」这就去办～`;
}

module.exports = {
  REGISTRY_REL,
  registryPath,
  loadRegistry,
  match,
  buildCommand,
  runEntry,
  replyText
};
