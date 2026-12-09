/* 脚本生成 + 运行。
 *
 * ★ 两个目录的分工（老师 2026-12-04 定的，别改回去）：
 *     脚本/生成/  —— **脚本本体**只写这里。这是唯一真身，要改脚本就改这个文件。
 *     scripts/    —— **启动器**住的地方：`scripts/run.js` 是通用的"启动脚本的脚本"，
 *                    清单 registry.json 也在这里。它是"怎么跑"，不是"跑什么"。
 *
 * ★ 启动器可以启动**脚本文件夹外**的脚本（老师明确要的）。所以运行侧
 *   不把路径锁死在这两个目录里：绝对路径、项目内任意相对路径都认。
 *   安全靠三条，不靠锁目录：
 *     ① 只认脚本扩展名（.js/.py/.ps1/.bat/.cmd），永不执行 .exe；
 *     ② 未在清单里登记过的脚本，**必须老师在聊天里回一句「运行」**才动手
 *        （确认闸在 capabilities.js：模型不能把"生成"和"运行"连成一步）；
 *     ③ 解释器固定、参数走数组，不拼 shell 字符串。
 *
 * ★ 写仍然是收着的：只允许落在 脚本/生成/，不许覆盖老师手写的（netlogin / 智慧交大），
 *   不许写到项目外，同名默认不覆盖。
 *
 * ★ 零依赖：语法检查用 vm.Script（只编译不执行），不引 eslint / acorn。
 * ★ 不 require electron，测试见 tools/scriptgen-test.js（写临时目录，不碰真脚本）。
 */
'use strict';

const path = require('path');
const fs = require('fs');
const vm = require('vm');
const scriptMgr = require('./scripts');

/* 生成物固定落在这里：脚本/生成/ 。
 * 和老师手写的脚本分开放，"哪些是爱丽丝生成的"一眼可见，清理也只删一个目录。 */
const GEN_DIR = '脚本/生成';

/* 启动器目录（"启动脚本的脚本"、清单都在这里） */
const RUNTIME_DIR = 'scripts';

const EXT_KIND = {
  '.js': 'node',
  '.ps1': 'ps1',
  '.bat': 'bat',
  '.cmd': 'cmd',
  '.py': 'py'
};

const MAX_BYTES = 64 * 1024;
const MAX_NAME_BASE = 40;

// Windows 保留名：写成 con.js 之后连删都删不掉（老坑）
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/* ── 危险动作扫描 ─────────────────────────────────────────────
 * ★ 不拦、只提示：这些操作有时正是老师要的（"帮我清一下临时目录"），
 *   但模型必须知道自己在写什么，并且要**在聊天里说出来**再让老师点运行。
 *   真正拦住它的是"未登记脚本必须人工确认"那道闸，不是这个正则表。
 */
const DANGER_RULES = [
  [/rm\s+-rf|rmdir\s+\/s|rd\s+\/s|del\s+\/[fsq]|Remove-Item[^\n]*(-Recurse|-Force)/i, '会批量删除文件'],
  [/(rmSync|rmdirSync|unlinkSync)\s*\(|fs\.(rm|rmdir|unlink)\s*\(/i, '会删除本机文件'],
  [/format\s+[a-z]:|Format-Volume/i, '会格式化磁盘'],
  [/reg(\.exe)?\s+(add|delete)|Set-ItemProperty[^\n]*HK(LM|CU)/i, '会改注册表'],
  [/shutdown|Restart-Computer|Stop-Computer|注销|重启电脑/i, '会关机或重启电脑'],
  [/taskkill[^\n]*\/f[^\n]*(explorer|winlogon|csrss|lsass)/i, '会结束系统关键进程'],
  [/Set-ExecutionPolicy|Set-MpPreference|Add-MpPreference/i, '会改系统安全策略'],
  [/Start-Process[^\n]*-Verb\s+RunAs|runas\s+\//i, '会提权启动其它程序'],
  [/net\s+user\s+\S+\s+\S+\s+\/add|net\s+localgroup\s+administrators/i, '会新建账号或改管理员组']
];

function dangerNotes(code) {
  const s = String(code || '');
  const out = [];
  for (const [re, why] of DANGER_RULES) {
    const m = re.exec(s);
    if (!m) continue;
    const line = s.slice(0, m.index).split('\n').length;
    out.push(`${why}（第 ${line} 行：${String(m[0]).slice(0, 40)}）`);
  }
  return out;
}

/* ── 文件名 ────────────────────────────────────────────────── */

/**
 * 洗文件名。**路径一律丢掉**：模型给 生成/x.js 还是 x.js，最终都落在 脚本/生成/x.js。
 * 想写到别处？不可能 —— 这里不接受目录，写死的目标目录才是真的边界。
 * @returns {{name:string,kind:string,ext:string}|{error:string}}
 */
function sanitizeName(raw) {
  let s = String(raw == null ? '' : raw).trim().replace(/\\/g, '/');
  s = s.split('/').pop() || '';
  s = s.replace(/[\u0000-\u001f<>:"|?*]/g, '').trim();
  if (!s) return { error: '文件名是空的' };

  let ext = path.extname(s).toLowerCase();
  if (!ext) {
    s += '.js';
    ext = '.js';
  }
  if (!EXT_KIND[ext]) return { error: '只支持 .js / .ps1 / .bat / .cmd / .py（没写扩展名默认 .js）' };

  const base = s.slice(0, s.length - ext.length);
  if (!base) return { error: '文件名只有扩展名' };
  if (/^\./.test(base)) return { error: '文件名不能以点开头' };
  if (/[. ]$/.test(base)) return { error: '文件名不能以点或空格结尾' };
  if (base.length > MAX_NAME_BASE) return { error: `文件名太长（主干最多 ${MAX_NAME_BASE} 个字符）` };
  if (RESERVED.test(base)) return { error: `「${base}」是 Windows 保留名，换一个` };
  return { name: base + ext, kind: EXT_KIND[ext], ext };
}

/* ── 语法闸：语法错的文件根本不落盘 ───────────────────────────
 * 让模型先改好再写，比"写进去了、跑起来报错、再写一遍"省一整轮对话。
 * 只对 .js 做：ps1/py/bat 没有零依赖的检查器，硬查反而会误杀。
 */
function jsSyntaxError(code, filename) {
  try {
    // vm.Script 只**编译**不执行 —— 不会有副作用
    new vm.Script(String(code), { filename: filename || 'script.js' });
    return '';
  } catch (e) {
    const msg = String((e && e.message) || e);
    const line = e && e.lineNumber ? `（第 ${e.lineNumber} 行附近）` : '';
    return msg + line;
  }
}

/* ── 写 ───────────────────────────────────────────────────── */

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

function oneLine(s, max) {
  const t = String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').trim();
  return t.length > (max || 120) ? t.slice(0, max || 120) + '…' : t;
}

function headerLine(kind, purpose) {
  const d = new Date();
  const stamp = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const note = `由爱丽丝生成 · ${stamp}${purpose ? ' · ' + oneLine(purpose, 100) : ''}`;
  if (kind === 'node') return `// ${note}`;
  if (kind === 'bat' || kind === 'cmd') return `:: ${note}`;
  return `# ${note}`; // ps1 / py
}

/** 拼出最终写盘内容：文件头注释 + 必要的兼容处理 + 平台行尾 */
function composeText(kind, code, purpose) {
  const head = headerLine(kind, purpose);
  const body = String(code).replace(/\r\n/g, '\n').replace(/^\uFEFF/, '');

  if (kind === 'bat' || kind === 'cmd') {
    // ★ .bat 里带中文就必须先 chcp 65001：cmd.exe 按当前代码页解码批处理文件，
    //   不设的话 echo 出来的中文全是乱码（宠物读回来就是"锟斤拷"）。
    //   我们只能写 UTF-8（Node 没有 GBK 编码器），所以这行是配套的必需品。
    let lines = body.split('\n');
    if (!/^\s*@?echo\s+off\b/i.test(lines[0] || '')) lines.unshift('@echo off');
    if (!lines.some((l) => /^\s*chcp\b/i.test(l))) lines.splice(1, 0, 'chcp 65001 >nul');
    return [head, ...lines].join('\r\n').replace(/\r\n+$/, '') + '\r\n';
  }

  const text = [head, body].join('\n').replace(/\n+$/, '');
  return text + '\n';
}

/**
 * 写一个脚本到 脚本/生成/。
 * @param {string} root 项目根
 * @param {{name:string, code:string, overwrite?:boolean, purpose?:string}} spec
 */
function write(root, spec) {
  const s = spec || {};
  const n = sanitizeName(s.name);
  if (n.error) return { ok: false, error: n.error };

  const code = String(s.code == null ? '' : s.code);
  if (!code.trim()) return { ok: false, error: '脚本内容是空的' };
  if (Buffer.byteLength(code, 'utf8') > MAX_BYTES) {
    return { ok: false, error: `脚本太大（上限 ${Math.round(MAX_BYTES / 1024)}KB），拆成小一点的` };
  }

  if (n.kind === 'node') {
    const err = jsSyntaxError(code, n.name);
    if (err) return { ok: false, error: '语法有问题，先改好再写：' + err, syntax: true };
  }

  const dir = path.join(root || process.cwd(), GEN_DIR);
  const abs = path.join(dir, n.name);
  const exists = fs.existsSync(abs);
  if (exists && s.overwrite !== true) {
    return {
      ok: false,
      error: `${GEN_DIR}/${n.name} 已经存在。要覆盖就带 overwrite=true，并且先跟老师说清会替换掉旧版本`,
      exists: true,
      rel: `${GEN_DIR}/${n.name}`
    };
  }

  const text = composeText(n.kind, code, s.purpose);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(abs, text, 'utf8');
  } catch (e) {
    return { ok: false, error: `写不进去：${String((e && e.message) || e)}` };
  }

  const reg = scriptMgr.loadRegistry(root);
  const rel = `${GEN_DIR}/${n.name}`;
  const entry = reg.scripts.find((x) => path.resolve(root, x.target) === abs);

  return {
    ok: true,
    rel,
    abs,
    name: n.name,
    kind: n.kind,
    lines: text.split(/\r?\n/).length,
    bytes: Buffer.byteLength(text, 'utf8'),
    overwritten: exists,
    registered: entry ? entry.id : '',
    warnings: dangerNotes(code)
  };
}

/* ── 读 ───────────────────────────────────────────────────── */

/** 代码预览：跳过我自己加的文件头，取前几行真正干活的代码（确认清单里给老师看） */
function preview(abs, maxLines) {
  const n = maxLines || 5;
  try {
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    const out = [];
    for (const raw of lines) {
      const t = raw.trim();
      if (!t) continue;
      if (/^(\/\/|#|::|@echo off|chcp\b)/i.test(t)) continue;
      out.push(t.length > 70 ? t.slice(0, 70) + '…' : t);
      if (out.length >= n) break;
    }
    return out;
  } catch (e) {
    return [];
  }
}

function walk(dir, root, out, depth) {
  if (depth > 3) return;
  let items;
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (const it of items) {
    if (out.length >= 300) return;
    if (it.name.startsWith('.')) continue;
    const abs = path.join(dir, it.name);
    if (it.isDirectory()) {
      walk(abs, root, out, depth + 1);
      continue;
    }
    const kind = EXT_KIND[path.extname(it.name).toLowerCase()];
    if (!kind) continue;
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    let st;
    try {
      st = fs.statSync(abs);
    } catch (e) {
      continue;
    }
    out.push({
      rel,
      name: it.name,
      kind,
      size: st.size,
      mtime: st.mtimeMs,
      generated: rel.startsWith(GEN_DIR + '/')
    });
  }
}

/** 列出现有脚本：本体（脚本/生成/）+ 老师手写的（脚本/ 其它子目录、scripts/） */
function list(root) {
  const base = root || process.cwd();
  const entries = [];
  for (const r of ['脚本', RUNTIME_DIR]) {
    const dir = path.join(base, r);
    if (fs.existsSync(dir)) walk(dir, base, entries, 0);
  }
  entries.sort((a, b) => (b.mtime - a.mtime) || a.rel.localeCompare(b.rel, 'zh'));

  const reg = scriptMgr.loadRegistry(base);
  const byAbs = new Map();
  for (const s of reg.scripts) byAbs.set(path.resolve(base, s.target), s);
  for (const e of entries) {
    const hit = byAbs.get(path.resolve(base, e.rel));
    if (hit) e.registered = hit;
  }
  const missing = reg.scripts.filter((s) => !fs.existsSync(path.resolve(base, s.target)));
  return { ok: true, entries, registry: reg.scripts, registryError: reg.error, missing };
}

/* ── 登记到清单（scripts/registry.json）──────────────────────
 * 登记之后老师一句话就能触发（走 chat:send 的触发词匹配），
 * 而且不再逐次确认 —— 这一步等于"老师授权这个脚本长期可用"。
 * 所以只有老师明确说"以后我说 XX 就跑它"时才该登记，模型不该自作主张。
 */
function slugId(name) {
  const base = String(name || '').replace(/\.[^.]+$/, '');
  const ascii = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (ascii && /^[a-z]/.test(ascii)) return ascii.slice(0, 24);
  return 'gen-' + Date.now().toString(36);
}

/**
 * @param {string} root
 * @param {{file:string, triggers:string[]|string, id?:string, name?:string, say?:string,
 *          background?:boolean, timeout?:number}} spec
 */
function register(root, spec) {
  const s = spec || {};
  const base = root || process.cwd();
  const r = resolve(base, s.file);
  if (r.error) return { ok: false, error: r.error };

  const triggers = (Array.isArray(s.triggers) ? s.triggers : [s.triggers])
    .map((t) => String(t == null ? '' : t).trim()).filter(Boolean).slice(0, 12);
  if (!triggers.length) return { ok: false, error: '至少给一个触发词（老师以后说这句话就能跑）' };

  if (s.id != null && String(s.id).trim() && !/^[A-Za-z0-9_-]{1,32}$/.test(String(s.id).trim())) {
    return { ok: false, error: 'id 只能用字母、数字、下划线、连字符' };
  }

  const file = scriptMgr.registryPath(base);
  let data = { scripts: [] };
  if (fs.existsSync(file)) {
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    } catch (e) {
      // 清单坏了就别动它：这里覆盖一次，老师手写的条目全没了
      return { ok: false, error: 'registry.json 现在语法有错，先修好再登记：' + String((e && e.message) || e) };
    }
  }
  if (!Array.isArray(data.scripts)) data.scripts = [];

  // 同一个文件重复登记 → 更新那一条（保留它的 id 与原描述），不要加重复项
  let idx = data.scripts.findIndex((x) => x && path.resolve(base, String(x.target || '')) === r.abs);
  const wanted = String(s.id || '').trim();
  if (idx < 0 && wanted) idx = data.scripts.findIndex((x) => x && String(x.id) === wanted);
  const prev = idx >= 0 ? data.scripts[idx] : null;

  const id = wanted || (prev && prev.id) || slugId(r.rel.split('/').pop());
  if (!prev && data.scripts.some((x) => x && String(x.id) === id)) {
    return { ok: false, error: `清单里已经有 id = ${id} 的脚本了，换一个 id` };
  }

  const fields = {
    id: String(id),
    name: oneLine(s.name, 30) || r.rel.split('/').pop(),
    desc: oneLine(s.desc || '', 60),
    triggers,
    kind: r.kind,
    target: r.rel,
    args: [],
    background: s.background === true,
    timeout: Number(s.timeout) > 0 ? Math.min(Math.round(Number(s.timeout) * 1000), 600000) : 0,
    say: oneLine(s.say || '', 60)
  };
  const entry = Object.assign({}, prev || {}, fields);
  if (!entry.timeout) delete entry.timeout; // 0 = 用默认超时，不写进文件更干净

  if (idx >= 0) data.scripts[idx] = entry;
  else data.scripts.push(entry);

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
  } catch (e) {
    return { ok: false, error: '写不进 registry.json：' + String((e && e.message) || e) };
  }
  return { ok: true, id: entry.id, rel: r.rel, name: entry.name, triggers, updated: !!prev };
}

/* ── 解析要跑的文件 ───────────────────────────────────────── */

/** 白名单扩展名 + 必须真的是个文件。返回 {kind} 或 {error} */
function pickFile(base, abs) {
  const kind = EXT_KIND[path.extname(abs).toLowerCase()];
  if (!kind) return { error: '只支持 .js / .ps1 / .bat / .cmd / .py（脚本，不是 exe）' };
  let st;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    return { error: `找不到脚本：${abs}` };
  }
  if (!st.isFile()) return { error: `不是文件：${abs}` };
  return { abs, kind, rel: relOf(base, abs) };
}

/** 展示用的路径：项目内用相对路径（正斜杠），项目外就原样给绝对路径 */
function relOf(base, abs) {
  const r = path.relative(base, abs);
  if (!r || r.startsWith('..') || path.isAbsolute(r)) return abs.replace(/\\/g, '/');
  return r.replace(/\\/g, '/');
}

/**
 * 解析"要运行的脚本"。
 *
 * ★ 2026-12-04 老师定的结构：
 *     scripts/    —— **启动器**住的地方（"启动脚本的脚本"，scripts/run.js 就是通用那个），
 *                    清单 registry.json 也在这；这里的东西是"怎么跑"，不是"跑什么"。
 *     脚本/生成/  —— 爱丽丝写出来的**脚本本体**。
 * ★ 启动器可以启动**脚本文件夹外**的脚本：所以这里不再把路径锁死在两个目录里，
 *   绝对路径、项目内任意相对路径都认。安全靠三件事而不是"锁目录"：
 *   ① 只认脚本扩展名（.js/.py/.ps1/.bat/.cmd，永不执行 .exe）；
 *   ② 未登记过的脚本，跑之前必须在聊天里由老师回一句「运行」；
 *   ③ 解释器固定、参数走数组，不拼 shell 字符串（没有命令注入面）。
 *
 * 说法与顺序：
 *   ① 绝对路径 / 带目录的相对路径   → 直接用
 *   ② 只有文件名                    → 脚本/生成/ → scripts/ → 脚本/ → 项目根，按序找第一个存在的
 *
 * @returns {{rel:string, abs:string, kind:string, fromGen?:boolean}|{error:string}}
 */
function resolve(root, file) {
  const base = root || process.cwd();
  const raw = String(file == null ? '' : file).trim();
  if (!raw) return { error: '要给脚本路径或文件名，例如 备份.js 或 D:/tools/x.js' };
  if (raw.length > 260) return { error: '脚本路径太长' };
  if (/[\u0000-\u001f"`]/.test(raw)) return { error: '路径里有不允许的字符' };

  const hasDir = path.isAbsolute(raw) || /[\\/]/.test(raw);

  // ① 明确给了路径
  if (hasDir) {
    const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(base, raw);
    const p = pickFile(base, abs);
    if (p.error) return { error: p.error };
    return Object.assign(p, { fromGen: p.rel.startsWith(GEN_DIR + '/') });
  }

  // ② 只有文件名：按"最可能的顺序"找，找到就用
  const name = raw;
  const candidates = [
    path.join(base, GEN_DIR, name),
    path.join(base, RUNTIME_DIR, name),
    path.join(base, '脚本', name),
    path.join(base, name)
  ];
  for (const abs of candidates) {
    const kind = EXT_KIND[path.extname(abs).toLowerCase()];
    if (!kind || !fs.existsSync(abs)) continue;
    const p = pickFile(base, abs);
    if (p.error) continue;
    return Object.assign(p, { fromGen: p.rel.startsWith(GEN_DIR + '/') });
  }
  return {
    error: `找不到脚本 ${name}：脚本/生成/、scripts/、项目根都没有。要跑别处的脚本就直接给完整路径`
  };
}

/** 跑一个已解析的脚本（复用 scripts.js 的执行器：前台捕获输出 / 后台 detach） */
function runFile(root, entry, opts) {
  const o = opts || {};
  const e = Object.assign({ allowOutside: true }, entry || {});
  // Python 的 stdout 在管道里默认按系统代码页编码，中文会乱码 → 强制 UTF-8
  const env = e.kind === 'py' ? { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } : null;
  return scriptMgr.runEntry(root, e, { dbg: o.dbg, timeout: o.timeout, background: o.background, env });
}

module.exports = {
  GEN_DIR,
  RUNTIME_DIR,
  EXT_KIND,
  sanitizeName,
  jsSyntaxError,
  dangerNotes,
  composeText,
  write,
  preview,
  list,
  register,
  resolve,
  runFile
};
