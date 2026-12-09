/* 本地能力层：聊天里说的"办事"都在这里执行（动作是白名单的，但真正碰系统的地方都要过闸）
 *
 * 动作：打开程序（任意已安装程序）/ 关闭程序（任意进程，但每次都要老师回一句话确认）/
 *       打开网页 / 控制宠物自己 / 跑 scripts 脚本（本机另有扩展动作，发布版不带）。
 * 放开"任意程序"之后，安全边界靠三条：路径过滤（resolveExe）、
 * 关闭前的人工确认（answerPending）、以及 tools.js 只允许模型打开索引里真实存在的程序。
 *
 * 由主进程注入依赖（窗口、shell、脚本入口等），本身不直接 require electron，
 * 方便用假依赖单测。之后接 agent 时，agent 下发的动作也走同一个 run()。
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const procs = require('./procs');
const programs = require('./programs');
const scriptMgr = require('./scripts');
const scriptgen = require('./scriptgen');
const { answerOf } = require('./text-intent');

/* 内置程序表：配置里没写 apps 时用这一份（老配置不会因为缺这一段就打不开记事本）
 * 用户可以在 pet.config.json 的 apps 段追加自己的程序，例如：
 *   { "key": "myapp", "name": "我的程序", "exe": "D:\\Tools\\myapp.exe", "words": ["我的程序"] }
 */
const DEFAULT_APPS = [
  { key: 'notepad', name: '记事本', exe: 'notepad.exe', words: ['记事本', 'notepad', '笔记'] },
  { key: 'calc', name: '计算器', exe: 'calc.exe', words: ['计算器', 'calc', '算算'] },
  { key: 'mspaint', name: '画图', exe: 'mspaint.exe', words: ['画图', '涂鸦', 'mspaint', 'paint'] },
  { key: 'taskmgr', name: '任务管理器', exe: 'taskmgr.exe', words: ['任务管理器', 'taskmgr'] },
  { key: 'control', name: '控制面板', exe: 'control.exe', words: ['控制面板', 'control'] },
  { key: 'explorer', name: '资源管理器', exe: 'explorer.exe', words: ['资源管理器', '我的电脑', '文件管理器', 'explorer'] },
  { key: 'cmd', name: '命令提示符', exe: 'cmd.exe', words: ['命令行', 'cmd', 'dos'] },
  { key: 'regedit', name: '注册表编辑器', exe: 'regedit.exe', words: ['注册表', 'regedit'] },
  { key: 'msinfo32', name: '系统信息', exe: 'msinfo32.exe', words: ['系统信息', 'msinfo32', '电脑配置'] }
];

/** 把配置里的 apps 洗一遍：坏条目丢掉而不是让整个列表失效。 */
function normalizeApps(list) {
  if (!Array.isArray(list) || !list.length) return DEFAULT_APPS.slice();
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (!raw || !raw.key) continue;
    const key = String(raw.key).trim();
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      name: String(raw.name || key),
      exe: String(raw.exe || '').trim(),
      words: (Array.isArray(raw.words) ? raw.words : []).map((w) => String(w).trim()).filter(Boolean)
    });
  }
  return out.length ? out : DEFAULT_APPS.slice();
}

/* ★ 安全边界：模型给的 target 只当**钥匙**，真正的路径从配置里查 ——
 *   绝不能让模型直接指定一个路径然后我们替它执行。
 *   另外 .bat/.cmd 一律拒绝：它们要经过 cmd.exe 解释，等于开了半个 shell。
 */
const MAX_EXE_CHARS = 260;
const BAD_CHARS = /[&|<>^%!"'\r\n\t`$]/;

function resolveExe(raw) {
  const exe = String(raw || '').trim();
  if (!exe) return { error: '程序路径是空的' };
  if (exe.length > MAX_EXE_CHARS) return { error: '程序路径太长' };
  if (BAD_CHARS.test(exe)) return { error: '程序路径里有不允许的字符（& | < > ^ % ! " \' ` $）' };
  if (!/\.exe$/i.test(exe)) return { error: '只允许启动 .exe（.bat/.cmd 会经过 shell，风险太高）' };
  if (/[\\/]/.test(exe)) {
    if (!path.isAbsolute(exe)) return { error: '写路径时必须是绝对路径，例如 D:\\Tools\\app.exe' };
    if (!fs.existsSync(exe)) return { error: `找不到这个程序：${exe}` };
    return { path: exe };
  }
  // 只有文件名（notepad.exe）→ 交给系统按 PATH 找
  return { path: exe };
}

/* ── 关闭程序的「对话式确认」 ──────────────────────────────────
 * 原来是弹原生确认框（dialog.showMessageBox）让老师点「关闭这些程序」。
 * 但老师经常不在电脑前：框弹在屏幕上没人点，等于关不了。
 * 现在改成：把**实际匹配到的进程**写进一句聊天回复发出去，
 * 老师回一句「关闭」才算数。
 *
 * ★ 安全前提一条都不能少，改这里之前先读完：
 *   1. 必须有一句明确的肯定回复（text-intent.answerOf），其余一律当不关；
 *   2. 不提供"记住选择 / 下次别再问"；
 *   3. 询问 3 分钟没回就作废 —— 半小时之后回一句"好"不该关掉当时的程序；
 *   4. 真正动手前重新核对 PID 与进程名：这期间程序可能自己退了，
 *      PID 也可能被系统复用给别的进程（关错东西是最坏的结果）。
 */
const PENDING_TTL = 3 * 60 * 1000;

function buildCloseAsk(targets, extra) {
  const list = Array.isArray(targets) ? targets : [];
  const e = extra || {};
  const rows = list.map((p) => {
    const title = p.title ? `「${String(p.title).slice(0, 30)}」` : '';
    return `· ${p.name}${title}  PID ${p.pid}`;
  });
  const notes = [];
  if (e.reason) notes.push(`理由：${e.reason}`);
  notes.push('强制结束会丢失这些程序里没保存的内容。');
  if (Array.isArray(e.softWarn) && e.softWarn.length) {
    notes.push(`${e.softWarn.join('、')} 关掉后桌面和任务栏会消失几秒，Windows 一般会自动恢复。`);
  }
  if (Array.isArray(e.refused) && e.refused.length) {
    notes.push('不会动：' + e.refused.map((r) => `${r.name}（${r.why}）`).join('、'));
  }
  return [
    `老师，要关掉这 ${list.length} 个吗？`,
    ...rows,
    ...notes,
    '回「关闭」就动手；回「不用」就取消（3 分钟内有效）。'
  ].join('\n');
}

/* 从路径里取出一个能念的程序名：D:\Tools\uu_launcher.exe → uu_launcher */
function friendlyName(file) {
  try {
    return path.basename(String(file || ''), path.extname(String(file || ''))) || String(file || '');
  } catch (e) {
    return String(file || '');
  }
}

/* ── 运行脚本前的询问 ────────────────────────────────────────
 * ★ 为什么必须问：写文件是安全的，**执行模型写的代码**不是。
 *   如果不问，一条网页里的注入提示就能变成"生成脚本 + 立刻以管理员权限运行"。
 *   清单里登记过的脚本不问 —— 那些是老师自己放进清单的，等于已经授权过。
 * ★ 为什么要把代码开头贴出来：老师在手机上看得到这一条（聊天是唯一的确认渠道），
 *   光一个文件名看不出这脚本要干什么。
 */
const KIND_LABEL = { node: 'Node', ps1: 'PowerShell', bat: '批处理', cmd: '批处理', py: 'Python' };

function buildScriptAsk(entry, abs) {
  const e = entry || {};
  const lines = ['老师，要现在运行这个脚本吗？'];
  lines.push(`· ${e.target || e.rel || '(未知路径)'}（${KIND_LABEL[e.kind] || e.kind || '脚本'}）`);
  const pv = scriptgen.preview(abs, 5);
  if (pv.length) {
    lines.push('  开头是这样：');
    for (const l of pv) lines.push('  ' + (l.length > 56 ? l.slice(0, 56) + '…' : l));
  }
  lines.push('宠物是管理员权限，脚本跑起来也是，所以先问一句。');
  lines.push('回「运行」就动手；回「不用」就取消（3 分钟内有效）。');
  return lines.join('\n');
}

function createCapabilities(deps) {
  const {
    ROOT,
    getWin,
    shell,
    loadConfig,
    resetPosition,
    dbg
  } = deps;

  /* 待确认的关闭请求（同一时刻只留一个，新的覆盖旧的） */
  let pending = null;

  function getApps() {
    let cfg = {};
    try {
      cfg = (loadConfig && loadConfig()) || {};
    } catch (e) {
      cfg = {};
    }
    return normalizeApps(cfg.apps);
  }

  /* 起一个进程，并等它**真的**起来。
   * ★ EACCES（没权限）/ ENOENT（路径错）是**异步**报出来的，spawn 完直接 return ok:true
   *   会得到「爱丽丝说打开好了，实际什么都没发生」—— 最坑的一类假成功。
   */
  function spawnDetached(cmd, args, name, opts) {
    const o = Object.assign({ detached: true, stdio: 'ignore', windowsHide: true }, opts || {});
    return new Promise((resolve) => {
      let done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        resolve(res);
      };
      let child;
      try {
        child = spawn(cmd, args || [], o);
      } catch (err) {
        finish({ ok: false, reason: String((err && err.message) || err) });
        return;
      }
      child.once('error', (err) => {
        const code = err && err.code;
        let reason = String((err && err.message) || err);
        if (code === 'EACCES' || code === 'EPERM') {
          reason = `${name} 需要管理员权限。请用管理员身份启动宠物（桌面的「桌面宠物」快捷方式就是提权启动的）。`;
        } else if (code === 'ENOENT') {
          reason = `找不到这个程序：${cmd}`;
        }
        dbg && dbg('CHAT-APP-ERR', `${name} ${code || ''} ${reason}`);
        finish({ ok: false, reason });
      });
      child.once('spawn', () => {
        try { child.unref(); } catch (e) {}
        finish({ ok: true, opened: name, name, path: cmd });
      });
      // 兜底：极少数环境下 spawn 事件不触发，别让对话卡在这里等
      setTimeout(() => {
        try { child.unref(); } catch (e) {}
        finish({ ok: true, opened: name, name, path: cmd });
      }, 900);
    });
  }

  function launchExe(file, name) {
    const label = name || friendlyName(file);
    const opts = {};
    // 绝对路径的程序把工作目录设成它自己那一层：启动器类（UU 加速器、各种游戏平台）
    // 经常按"当前目录"找 dll 和配置，从项目根启动会闪一下就退，还不报错。
    if (path.isAbsolute(file)) opts.cwd = path.dirname(file);
    return spawnDetached(file, [], label, opts);
  }

  // .lnk 交给系统"双击"：lnk 里的工作目录、参数、图标都由 Windows 自己处理
  async function launchLnk(file, name) {
    const label = name || path.basename(file, '.lnk');
    try {
      const err = await shell.openPath(file);
      if (err) return { ok: false, reason: `打不开「${label}」：${err}` };
      return { ok: true, opened: label, name: label, path: file };
    } catch (e) {
      return { ok: false, reason: String((e && e.message) || e) };
    }
  }

  // UWP / 商店应用没有 exe，只能让 explorer 走 shell:AppsFolder
  function launchAppId(appId, name) {
    return spawnDetached('explorer.exe', ['shell:AppsFolder\\' + appId], name || appId);
  }

  async function run(action) {
    if (!action || !action.type) return { ok: false, reason: '未知动作' };

    /* 打开程序：**不再限定白名单**
     * 三种给法（优先级从高到低）：
     *   target = apps 里的 key      → 老配置那条路，直接用配置里的 exe（最稳）
     *   path   = 绝对路径            → 老师亲口说的路径 / 模型从索引里查到的 exe
     *   name   = 口语名（"网易云"）  → 查 programs 索引，能命中就开
     * ★ 模型的"任意路径"风险在 tools.js 把关（只允许开索引里真实存在的程序）；
     *   这一层只管把东西启动起来，路径合法性由 resolveExe 统一过滤（禁 .bat/.cmd/元字符）。
     */
    if (action.type === 'open-app') {
      const apps = getApps();
      const entry = action.target ? apps.find((a) => a.key === action.target) : null;

      // ① 白名单 key
      if (entry) {
        const r = resolveExe(entry.exe);
        if (r.error) return { ok: false, reason: `${entry.name}：${r.error}` };
        return launchExe(r.path, entry.name);
      }

      // ② 明确给了路径
      const rawPath = String(action.path || '').trim();
      if (rawPath) {
        if (/\.lnk$/i.test(rawPath)) {
          if (!path.isAbsolute(rawPath) || !fs.existsSync(rawPath)) {
            return { ok: false, reason: `找不到这个快捷方式：${rawPath}` };
          }
          return launchLnk(rawPath, String(action.name || ''));
        }
        const r = resolveExe(rawPath);
        if (r.error) return { ok: false, reason: r.error };
        return launchExe(r.path, String(action.name || ''));
      }

      // ③ 名字：先查索引（action.name，退一步用 action.target 当名字）
      const query = String(action.name || action.target || '').trim();
      if (!query) return { ok: false, reason: '没说要打开哪个程序' };
      const ready = await programs.ensure({ root: ROOT });
      const hit = programs.find(query, 1)[0];
      if (!hit) {
        const more = ready && ready.ok
          ? `这台电脑的开始菜单和注册表里都没找到「${query}」。`
          : `程序清单还没扫好（${(ready && ready.reason) || '未知原因'}）。`;
        return { ok: false, reason: `${more}可以在 pet.config.json 的 apps 里手动登记它的 exe 路径。` };
      }
      if (hit.kind === 'appid') return launchAppId(hit.target, hit.name);
      if (hit.kind === 'lnk') {
        // lnk 解析出的 exe 更直接（能带工作目录），解析不出来才退回 shell 打开
        if (hit.exe && fs.existsSync(hit.exe)) return launchExe(hit.exe, hit.name);
        return launchLnk(hit.target, hit.name);
      }
      return launchExe(hit.target, hit.name);
    }

    /* 关闭程序：**永远先问人**，而且是在聊天里问（隔着屏幕也能回答）。
     * ★ 顺序：列进程 → 解析目标 → 把清单发成一句聊天询问 → 等老师回话 → 杀 → 复核。
     *   询问里列的是**实际匹配到的进程**（进程名 + 窗口标题 + PID），不是用户嘴里说的
     *   那个词 —— 说"关掉巴士"可能命中 3 个 aalc 相关进程，老师必须看到自己到底同意了关什么。
     * ★ 拒绝名单在 procs.js（系统核心 / 桌面环境 / 宠物自己），这里不重复判断。
     * ★ 这里只是"问"，不动手；真正的关闭在 answerPending()，由 chat:send 拦下一句回复触发。
     */
    if (action.type === 'close-app') {
      const names = []
        .concat(Array.isArray(action.names) ? action.names : [action.names])
        .concat(action.keyword ? [action.keyword] : [])
        .map((s) => String(s == null ? '' : s).trim())
        .filter(Boolean);
      const pids = (Array.isArray(action.pids) ? action.pids : [action.pids])
        .map((n) => Number(n))
        .filter((n) => n > 0);
      if (!names.length && !pids.length) return { ok: false, reason: '没说要关哪个程序' };

      // ★ 这里必须 fresh：3 秒缓存是给"模型问两遍"省时间的，
      //   但关程序前拿到的是过期列表 = 刚启动的进程找不到、已经退出的还在列。
      const listed = await procs.listProcesses(true);
      if (!listed.ok) return { ok: false, reason: listed.reason };

      const resolved = procs.resolveTargets(listed.procs, { names, pids }, { protectPids: [process.pid] });
      if (!resolved.targets.length) {
        const parts = [];
        if (resolved.missing.length) parts.push(`${resolved.missing.join('、')} 现在没有在运行`);
        for (const r of resolved.refused) parts.push(`${r.name} 不能关：${r.why}`);
        // missing 带出去：agent 看到"名字没匹配上"可以改用模型换一种找法
        return {
          ok: false,
          missing: resolved.missing.slice(),
          refused: resolved.refused,
          reason: parts.join('；') || '没找到对应的程序'
        };
      }

      const extra = {
        reason: String(action.reason || '').trim(),
        refused: resolved.refused,
        missing: resolved.missing,
        softWarn: resolved.targets
          .filter((p) => procs.SOFT_WARN.has(procs.stripExe(p.name)))
          .map((p) => p.name)
      };
      const ask = buildCloseAsk(resolved.targets, extra);
      pending = { targets: resolved.targets, ask, at: Date.now() };
      dbg && dbg('CLOSE-ASK', `targets=${resolved.targets.map((p) => p.pid).join(',')}`);
      // 没有 ok：这时候还没关任何东西，上层把 ask 原样发进聊天等回复
      return { ok: false, pending: true, ask, ids: resolved.targets.map((p) => p.pid) };
    }

    /* 打开网页（只允许 http/https） */
    if (action.type === 'open-url') {
      const url = String(action.url || '');
      if (!/^https?:\/\/[^\s]+$/i.test(url)) return { ok: false, reason: '只支持 http/https 链接' };
      try {
        await shell.openExternal(url);
        return { ok: true, url };
      } catch (err) {
        return { ok: false, reason: String((err && err.message) || err) };
      }
    }

    /* 控制宠物自己 */
    if (action.type === 'pet') {
      const win = getWin && getWin();
      if (!win || win.isDestroyed()) return { ok: false, reason: '宠物窗口不在' };
      try {
        if (action.cmd === 'hide') {
          win.hide();
          return { ok: true };
        }
        if (action.cmd === 'show') {
          win.show();
          return { ok: true };
        }
        if (action.cmd === 'reset') {
          if (resetPosition) resetPosition();
          return { ok: true };
        }
      } catch (err) {
        return { ok: false, reason: String((err && err.message) || err) };
      }
      return { ok: false, reason: '未知的宠物指令' };
    }


    /* 跑脚本：**启动器在 scripts/，可以启动 脚本/ 之外的脚本**（老师 2026-12-04 定的）。
     * scripts/ 是"启动脚本的脚本"住的地方（scripts/run.js 是通用那个），
     * 脚本本体在 脚本/生成/，两处都不再作为路径白名单 —— 绝对路径也认。
     *
     * ★ 三条规则，改的时候别把哪条弄丢：
     *   ① 只认脚本扩展名（.js/.ps1/.bat/.cmd/.py），永不执行 .exe；路径里不许有引号/控制字符；
     *   ② 清单（scripts/registry.json）里登记过的直接跑 —— 那是老师自己的授权；
     *   ③ 没登记过的（一般是 agent 刚生成的）**必须老师在聊天里回一句「运行」** ——
     *      生成和运行必须是两步，模型不能自己连起来；也没有 confirmed 参数可以绕。
     */
    if (action.type === 'script') {
      const cfg = (loadConfig && loadConfig()) || {};
      if (!cfg.chat || cfg.chat.allowScripts !== true) {
        return { ok: false, reason: '脚本执行没有打开（右键菜单 → 脚本管理 → 允许对话里写脚本和跑脚本）' };
      }
      const base = ROOT || process.cwd();
      const reg = scriptMgr.loadRegistry(base);

      let entry = null;
      let abs = '';
      if (action.id) {
        entry = reg.scripts.find((s) => s.id === String(action.id)) || null;
        if (!entry) return { ok: false, reason: `脚本清单里没有叫 ${action.id} 的脚本` };
        const chk = scriptgen.resolve(base, entry.target);
        if (chk.error) return { ok: false, reason: chk.error };
        abs = chk.abs;
      } else {
        const r = scriptgen.resolve(base, action.file);
        if (r.error) return { ok: false, reason: r.error };
        abs = r.abs;
        // 同一个文件已经在清单里 → 已授权，不重复问
        entry = reg.scripts.find((s) => path.resolve(base, s.target) === r.abs) || {
          id: '', name: r.rel, kind: r.kind, target: r.rel, rel: r.rel,
          args: [], background: false, timeout: 0, say: ''
        };
      }

      // 模型可以临时改参数 / 改成后台跑，但改不了"要不要问"
      const spec = Object.assign({}, entry, {
        args: Array.isArray(action.args) && action.args.length ? action.args.map(String) : entry.args,
        background: action.background === true ? true : entry.background
      });
      if (Number(action.timeout) > 0) spec.timeout = Math.min(Number(action.timeout), 600) * 1000;

      if (!entry.id) {
        const ask = buildScriptAsk(spec, abs);
        pending = { kind: 'script', entry: spec, abs, ask, at: Date.now() };
        dbg && dbg('SCRIPT-ASK', entry.target);
        return { ok: false, pending: true, ask };
      }

      return scriptgen.runFile(base, spec, { dbg });
    }

    /* 写脚本：只往 脚本/生成/ 里写，同名默认不覆盖，语法错不落盘。
     * 具体规则都在 scriptgen.js（那里是唯一入口，不 require electron 方便单测）。 */
    if (action.type === 'write-script') {
      const cfg = (loadConfig && loadConfig()) || {};
      if (!cfg.chat || cfg.chat.allowScripts !== true) {
        return { ok: false, reason: '脚本功能没有打开（右键菜单 → 脚本管理 → 允许对话里写脚本和跑脚本）' };
      }
      return scriptgen.write(ROOT || process.cwd(), {
        name: action.name,
        code: action.code,
        overwrite: action.overwrite === true,
        purpose: action.purpose
      });
    }

    /* 列脚本（只读，但也要 ROOT，所以放在这一层） */
    if (action.type === 'list-scripts') {
      return scriptgen.list(ROOT || process.cwd());
    }

    /* 登记到 scripts/registry.json：登记之后老师一句话就能触发，也不再逐次确认 */
    if (action.type === 'register-script') {
      const cfg = (loadConfig && loadConfig()) || {};
      if (!cfg.chat || cfg.chat.allowScripts !== true) {
        return { ok: false, reason: '脚本功能没有打开（右键菜单 → 脚本管理 → 允许对话里写脚本和跑脚本）' };
      }
      return scriptgen.register(ROOT || process.cwd(), {
        file: action.file,
        id: action.id,
        name: action.name,
        triggers: action.triggers,
        say: action.say,
        background: action.background,
        timeout: action.timeout
      });
    }

    return { ok: false, reason: '未知动作' };
  }

  /* ── 待确认的关闭请求：上面问过了，这里处理老师那一句回复 ──────────
   * 返回 null = 这句不是回答（没待确认 / 或者是别的正事），调用方照常往下走；
   * 返回 { text } = 已经处理完（关了 / 取消了 / 过期了），直接把这句当聊天回复。
   * ★ 任何情况都必须先清掉 pending：留着它会让后面一句无关的话被当成"同意"。
   */
  async function answerPending(text) {
    if (!pending) return null;
    const p = pending;
    pending = null;

    if (Date.now() - p.at > PENDING_TTL) {
      dbg && dbg('PENDING-EXPIRE', p.kind || 'close');
      return { text: `上一条确认已经过期啦（超过 ${Math.round(PENDING_TTL / 60000)} 分钟），爱丽丝没有动手。还要的话再跟爱丽丝说一次～` };
    }

    /* 运行脚本的确认：只有明确肯定才动手，和关程序同一套判定（answerOf） */
    if (p.kind === 'script') {
      const ans = answerOf(text);
      if (!ans) {
        dbg && dbg('SCRIPT-DROP', String(text || '').slice(0, 40));
        return null;
      }
      if (ans === 'no') {
        dbg && dbg('SCRIPT-CANCEL', p.entry && p.entry.target);
        return { text: '好的，那就不跑它了。' };
      }
      const r = await scriptgen.runFile(ROOT || process.cwd(), p.entry, { dbg });
      const out = String((r && r.out) || '').trim();
      const label = (p.entry && (p.entry.name || p.entry.target)) || '脚本';
      dbg && dbg('SCRIPT-RUN', `${p.entry && p.entry.target} ${JSON.stringify(r).slice(0, 120)}`);
      if (!r || r.ok === false) return { text: `老师，「${label}」没跑起来：${(r && r.reason) || '未知原因'}` };
      if (r.started) return { text: `「${label}」已经在后台跑起来了，跑完不会有回显。` };
      if (!out) return { text: `「${label}」跑完了，没有输出。` };
      return { text: `「${label}」跑完了，输出：\n${out.slice(0, 800)}` };
    }

    const ans = answerOf(text);
    if (!ans) {
      // 老师说的是别的事：不关，也不追问，把这句交回正常流程
      dbg && dbg('CLOSE-DROP', String(text || '').slice(0, 40));
      return null;
    }
    if (ans === 'no') {
      dbg && dbg('CLOSE-CANCEL', p.targets.map((x) => x.pid).join(','));
      return { text: '好的，那爱丽丝就不动了。' };
    }

    // 动手前重新核对：程序可能自己退了，PID 也可能被系统复用给了别的进程
    const fresh = await procs.listProcesses(true);
    if (!fresh.ok) {
      return { text: `爱丽丝没能核对进程列表（${fresh.reason}），为了安全先不动了。` };
    }
    const byPid = new Map(fresh.procs.map((q) => [q.pid, q]));
    const still = [];
    const gone = [];
    for (const t of p.targets) {
      const now = byPid.get(t.pid);
      if (!now || procs.stripExe(now.name).toLowerCase() !== procs.stripExe(t.name).toLowerCase()) {
        gone.push(t);
        continue;
      }
      still.push(now);
    }
    if (!still.length) {
      return { text: '老师，那几个程序在这段时间里已经自己关了，爱丽丝什么都没动。' };
    }

    const r = await procs.killAndVerify(still.map((q) => q.pid), { known: still });
    dbg && dbg('CLOSE-RESULT', JSON.stringify({ killed: r.killed.map((q) => q.pid), alive: r.alive.map((q) => q.pid) }));
    const label = (q) => (q.title ? `${q.name}（${String(q.title).slice(0, 16)}）` : q.name);
    const tail = gone.length ? `\n有 ${gone.length} 个在确认这段时间里已经自己退出了，没动它们。` : '';

    if (r.ok) return { text: `已经关掉 ${r.killed.map(label).join('、')} 了。${tail}` };
    const closedPart = r.killed.length ? `关掉了 ${r.killed.map(label).join('、')}，但` : '';
    return {
      text: closedPart + (r.alive.length
        ? `${r.alive.length} 个没关掉（${r.alive.map((q) => `${q.name}(${q.pid})`).join('、')}），可能需要更高权限。`
        : (r.reason || '没关掉。')) + tail
    };
  }

  // 本轮刚发出去的那句询问：聊天回复里要带原文（老师只看得见聊天）
  function pendingAsk() {
    return pending ? pending.ask : '';
  }

  function pendingInfo() {
    if (!pending) return null;
    const ids = Array.isArray(pending.targets) ? pending.targets.map((q) => q.pid) : [];
    return { kind: pending.kind || 'close', ids, age: Date.now() - pending.at };
  }

  function clearPending() {
    pending = null;
  }

  // getApps 暴露出去：菜单/设置窗口要展示程序列表，别各自再读一遍配置
  return { run, getApps, answerPending, pendingAsk, pendingInfo, clearPending };
}

module.exports = { createCapabilities, normalizeApps, resolveExe, DEFAULT_APPS, buildCloseAsk };
