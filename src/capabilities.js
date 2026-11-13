/* 本地能力层：聊天里说的"办事"都在这里执行（白名单制，不做危险操作）
 *
 * 由主进程注入依赖（窗口、shell、校园网脚本入口等），本身不直接 require electron，
 * 方便用假依赖单测。之后接 agent 时，agent 下发的动作也走同一个 run()。
 */
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');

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

function createCapabilities(deps) {
  const {
    ROOT,
    getWin,
    shell,
    runNetLogin,
    loadConfig,
    resetPosition,
    dbg
  } = deps;

  function getApps() {
    let cfg = {};
    try {
      cfg = (loadConfig && loadConfig()) || {};
    } catch (e) {
      cfg = {};
    }
    return normalizeApps(cfg.apps);
  }

  async function run(action) {
    if (!action || !action.type) return { ok: false, reason: '未知动作' };

    /* 打开白名单里的程序（白名单来自 pet.config.json 的 apps 段） */
    if (action.type === 'open-app') {
      const entry = getApps().find((a) => a.key === action.target);
      if (!entry) {
        const keys = getApps().map((a) => a.key).join(', ');
        return { ok: false, reason: `「${action.target}」不在程序白名单里；可用的有：${keys}` };
      }
      const r = resolveExe(entry.exe);
      if (r.error) return { ok: false, reason: `${entry.name}：${r.error}` };

      // ★ 必须等 spawn 的 'error' / 'spawn' 事件才能判断成败。
      //   原来 spawn 完直接 return ok:true，可是 EACCES（没权限）是**异步**报出来的 ——
      //   结果就是「爱丽丝说打开好了，实际什么都没发生」，最坑的一类假成功。
      const opts = { detached: true, stdio: 'ignore', windowsHide: true };
      // 绝对路径的程序把工作目录设成它自己那一层：启动器类（UU 加速器、各种游戏平台）
      // 经常按"当前目录"找 dll 和配置，从项目根启动会闪一下就退，还不报错。
      if (path.isAbsolute(r.path)) opts.cwd = path.dirname(r.path);

      return new Promise((resolve) => {
        let done = false;
        const finish = (res) => {
          if (done) return;
          done = true;
          resolve(res);
        };
        let child;
        try {
          child = spawn(r.path, [], opts);
        } catch (err) {
          finish({ ok: false, reason: String((err && err.message) || err) });
          return;
        }
        child.once('error', (err) => {
          const code = err && err.code;
          let reason = String((err && err.message) || err);
          if (code === 'EACCES' || code === 'EPERM') {
            reason = `${entry.name} 需要管理员权限。请用管理员身份启动宠物（桌面的「桌面宠物」快捷方式就是提权启动的）。`;
          } else if (code === 'ENOENT') {
            reason = `找不到这个程序：${r.path}`;
          }
          dbg && dbg('CHAT-APP-ERR', `${entry.key} ${code || ''} ${reason}`);
          finish({ ok: false, reason });
        });
        child.once('spawn', () => {
          try { child.unref(); } catch (e) {}
          finish({ ok: true, opened: action.target, name: entry.name });
        });
        // 兜底：极少数环境下 spawn 事件不触发，别让对话卡在这里等
        setTimeout(() => {
          try { child.unref(); } catch (e) {}
          finish({ ok: true, opened: action.target, name: entry.name });
        }, 900);
      });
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

    /* 校园网：登录逻辑是独立脚本（netlogin/），这里只负责把它叫起来 */
    if (action.type === 'net') {
      if (action.cmd === 'login') {
        if (!runNetLogin) return { ok: false, reason: '没有接入校园网登录脚本' };
        try {
          return runNetLogin();
        } catch (err) {
          return { ok: false, reason: String((err && err.message) || err) };
        }
      }
      return { ok: false, reason: '未知的网络指令' };
    }

    /* 跑脚本：只认 scripts/ 目录、白名单扩展名、默认关闭、30 秒超时 */
    if (action.type === 'script') {
      const cfg = (loadConfig && loadConfig()) || {};
      if (!cfg.chat || cfg.chat.allowScripts !== true) {
        return { ok: false, reason: '脚本执行没有打开' };
      }
      const name = path.basename(String(action.file || ''));
      if (!/^[\w\-.]+\.(js|bat|cmd|ps1)$/i.test(name)) {
        return { ok: false, reason: '脚本名不合法' };
      }
      const file = path.join(ROOT || process.cwd(), 'scripts', name);
      if (!fs.existsSync(file)) return { ok: false, reason: `scripts/ 里没有 ${name}` };
      const isJs = /\.js$/i.test(name);
      const cmd = isJs ? 'node' : file;
      const args = isJs ? [file] : [];
      return new Promise((resolve) => {
        execFile(cmd, args, { windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
          if (err && err.killed) return resolve({ ok: false, reason: '脚本超时（30 秒）' });
          const out = String(stdout || '') + (stderr ? (stdout ? '\n' : '') + String(stderr) : '');
          if (err && !out.trim()) return resolve({ ok: false, reason: String(err.message || err) });
          resolve({ ok: true, out: out.trim() });
        });
      });
    }

    return { ok: false, reason: '未知动作' };
  }

  // getApps 暴露出去：菜单/设置窗口要展示程序列表，别各自再读一遍配置
  return { run, getApps };
}

module.exports = { createCapabilities, normalizeApps, resolveExe, DEFAULT_APPS };
