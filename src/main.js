const { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, screen, shell, dialog, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const os = require('os');
const http = require('http');


const agent = require('./agent');
const llm = require('./llm');
// 今日花费记账（token × 单价）。真实调用点只有一个：llm.js 的 _chatOnce
const usage = require('./usage');
const scriptMgr = require('./scripts');
const procs = require('./procs');
// 本机已安装程序的索引（"打开任意程序"靠它；后台扫，不阻塞启动）
const programs = require('./programs');
const { createCapabilities, normalizeApps, resolveExe } = require('./capabilities');

const ROOT = path.join(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'pet.config.json');
const STATE_PATH = path.join(ROOT, '.pet-state.json');
const PROGRESS_PATH = path.join(ROOT, '.pet-progress.json');
const ASSETS_DIR = path.join(ROOT, 'assets');
const SOUNDS_DIR = path.join(ASSETS_DIR, 'sounds');

const DEFAULT_CONFIG = {
  image: 'auto',
  window: { width: 230, height: 278 },
  scale: 1,
  alwaysOnTop: true,
  autoStart: true,
  hideOnFullscreen: true,
  clickThrough: true,
  startCorner: 'bottom-right',
  margin: 40,
  doneLines: ['老师，任务完成啦！', '完成了，请验收～', '报告，作业已经交上去了！'],
  soundFile: 'assets/sounds/bang.wav',
  doneSound: 'assets/sounds/bang.wav',
  soundVolume: 0.5,
  panelHideMs: 8000,
  levelUpLines: ['女仆等级上升啦！爱丽丝的状态提升了！'],
  affectionUpLines: ['和爱丽丝的好感等级上升了！爱丽丝……可以多对老师撒撒娇吗？'],
  // 聊天对话框（鼠标移到"聊一聊"上浮现）；agent 接入见 src/agent.js
  chat: {
    greeting: '老师，随时可以找爱丽丝聊天哦～',
    allowScripts: false, // 打开后，聊天里说"运行脚本 xxx.js"就能跑 scripts/ 里的脚本
    allowClose: true // 关闭程序的能力。**不管开不开，每次关闭前都会在聊天里问一遍，回「关闭」才动手**
  },
  // 「关闭 X」的本地快速通道：用户嘴里的名字 → 真正的进程名。
  // 没配在这里的程序也能关 —— 走 AI（它会先列进程、再在聊天里问），
  // 这一段只是让常用那几个不走模型、秒出询问清单。
  closeTargets: [
    { key: 'limbus', name: '边狱巴士', words: ['边狱巴士', '巴士', 'limbus', 'aalc'], names: ['AALC.exe'] },
    { key: 'uu', name: 'UU加速器', words: ['uu加速器', 'uu', '加速器'], names: ['uu_launcher.exe', 'uu_tray.exe'] }
  ],
  // AI 大脑：右键菜单「AI 设置…」里填，存这里（.env 那套是 codeloom 的，宠物只认这一份）
  llm: {
    enabled: true,
    apiKey: '',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    thinking: false,
    maxTokens: 600
  },
  // 联网搜索：陪伴模式唯一允许的外部能力（agent.js 的 web_search 工具读这里）
  search: {
    enabled: true
  },
  levelUpSound: 'assets/爱丽丝（女仆）/sounds/level_up_norm.wav',
  affectionUpSound: 'assets/爱丽丝（女仆）/sounds/love_up_norm.wav',
  lines: ['老师！勇者能量满盈！']
};

let win = null;
let tray = null;
let dragOrigin = null;
let ignoringMouse = null;
let winSize = { width: 0, height: 0 };
let lastSizeFixAt = 0;
let hotRect = null; // 角色在窗口内的实际区域（CSS px），dockTop = 停靠区（把手/对话框/信息栏）上边
let pollHot = false;
let rendererHot = false;
let hoverRegion = false;
let lastHotDiagAt = 0;
let pollTimer = null;
let clickThroughOn = true;

// 生命周期日志：常开（不依赖 PET_DEBUG）。宠物"消失"时靠它区分
// 「自己退了(有 BEFORE-QUIT 记录)」还是「被外部杀了(只剩 START，没有退出记录)」还是「只是全屏隐藏(AUTO-HIDE)」
const LIFE_LOG = path.join(ROOT, '.pet-life.log');
function lifeLog(tag, msg) {
  try {
    try {
      if (fs.statSync(LIFE_LOG).size > 200 * 1024) fs.writeFileSync(LIFE_LOG, '', 'utf8');
    } catch (e) {
      // 文件还不存在，正常
    }
    const t = new Date().toISOString().replace('T', ' ').slice(0, 19);
    fs.appendFileSync(LIFE_LOG, `${t} ${tag}${msg ? ' ' + msg : ''}\n`, 'utf8');
  } catch (e) {}
}

/* ── 关闭程序：确认改在聊天里做 ──────────────────────
   ★ "关程序"这个能力唯一的安全闸在 capabilities.js 的 answerPending()：
     先在聊天里发出「要关掉这 N 个吗？」（清单 = 实际匹配到的进程），
     老师回一句「关闭」才动手。**不再弹原生对话框** ——
     老师主要用手机远程操作，框弹在电脑屏幕上等于关不了。
   ★ 别加"记住选择 / 下次别再问"这类开关，每次都问一次才是设计前提。
   ──────────────────────────────────────────────── */

const capabilities = createCapabilities({
  ROOT,
  getWin: () => win,
  shell,
  loadConfig,
  resetPosition: () => resetPosition(),
  dbg
});

const DEBUG = !!process.env.PET_DEBUG;
function dbg(...args) {
  if (!DEBUG) return;
  try {
    fs.appendFileSync(path.join(ROOT, '.debug.log'), new Date().toISOString() + ' ' + args.join(' ') + '\n');
  } catch (e) {}
}

let configError = '';

function readJSON(file, fallback) {
  let src = '';
  try {
    src = fs.readFileSync(file, 'utf8');
    const val = JSON.parse(src);
    configError = '';
    return val;
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      configError = '';
      return fallback;
    }
    // 手改配置最常见的错误就是漏逗号、多逗号，这里算出具体行列
    const m = /position (\d+)/.exec((e && e.message) || '');
    if (m && src) {
      const pos = Math.min(Number(m[1]), src.length);
      const before = src.slice(0, pos);
      const line = before.split('\n').length;
      const col = pos - before.lastIndexOf('\n');
      configError = `配置文件第 ${line} 行第 ${col} 列有语法错误`;
    } else {
      configError = '配置文件 JSON 格式有误';
    }
    return fallback;
  }
}

function loadConfig() {
  const cfg = Object.assign({}, DEFAULT_CONFIG, readJSON(CONFIG_PATH, {}));
  cfg.window = Object.assign({}, DEFAULT_CONFIG.window, cfg.window || {});
  // llm 也要合并默认值：老配置里没有这一段，直接读 cfg.llm.model 会 undefined
  cfg.llm = Object.assign({}, DEFAULT_CONFIG.llm, cfg.llm || {});
  return cfg;
}

function saveConfig(cfg) {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {
    console.error('保存配置失败', e);
  }
}

// 自动寻找用户在 assets/ 里放入的图片（改扩展名即可替换，无需动配置）
function resolveImage(cfg) {
  const candidates = [];
  if (cfg.image && cfg.image !== 'auto') {
    candidates.push(path.resolve(ROOT, cfg.image));
  }
  ['pet.png', 'pet.gif', 'pet.webp', 'pet.jpg', 'pet.jpeg', 'pet.apng', 'pet.svg'].forEach((name) => {
    candidates.push(path.join(ASSETS_DIR, name));
  });
  candidates.push(path.join(ASSETS_DIR, 'pet-placeholder.svg'));

  for (const file of candidates) {
    if (fs.existsSync(file)) {
      const stat = fs.statSync(file);
      return { file, url: 'file:///' + file.replace(/\\/g, '/') + '?t=' + stat.mtimeMs, found: path.basename(file) !== 'pet-placeholder.svg' };
    }
  }
  return { file: null, url: '', found: false };
}

function readState() {
  return readJSON(STATE_PATH, {});
}

function saveState(patch) {
  const next = Object.assign(readState(), patch);
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify(next, null, 2), 'utf8');
  } catch (e) {
    console.error('保存状态失败', e);
  }
}

function initialPosition(cfg, w, h) {
  const state = readState();
  const displays = screen.getAllDisplays();
  const display = screen.getPrimaryDisplay();
  const area = display.workArea;

  if (typeof state.x === 'number' && typeof state.y === 'number') {
    const visible = displays.some((d) => {
      const wa = d.workArea;
      return state.x + w > wa.x && state.x < wa.x + wa.width && state.y + h > wa.y && state.y < wa.y + wa.height;
    });
    if (visible) {
      // 窗口尺寸变过（比如加了信息栏）就重新夹一下，别让底部跑出屏幕
      const x = Math.min(Math.max(Math.round(state.x), area.x - w + 60), area.x + area.width - 60);
      const y = Math.min(Math.max(Math.round(state.y), area.y), area.y + area.height - h);
      return { x, y };
    }
  }

  const m = cfg.margin || 40;
  const pos = {
    'bottom-right': { x: area.x + area.width - w - m, y: area.y + area.height - h - m },
    'bottom-left': { x: area.x + m, y: area.y + area.height - h - m },
    'top-right': { x: area.x + area.width - w - m, y: area.y + m },
    'top-left': { x: area.x + m, y: area.y + m }
  };
  return pos[cfg.startCorner] || pos['bottom-right'];
}

function createWindow() {
  const cfg = loadConfig();
  const scale = cfg.scale || 1;
  const w = Math.round(cfg.window.width * scale);
  const h = Math.round(cfg.window.height * scale);
  const pos = initialPosition(cfg, w, h);
  winSize = { width: w, height: h };

  win = new BrowserWindow({
    width: w,
    height: h,
    x: pos.x,
    y: pos.y,
    transparent: true,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: !!cfg.alwaysOnTop,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  // scale = 内容缩放（zoomFactor）：页面 CSS 视口恒等于 cfg.window.width，
  // 窗口物理尺寸随 scale 放大。之前 scale 只乘窗口尺寸、内容不动，
  // 窗口里全是大片透明空白 —— 侧边待机时聊天框离角色老远、
  // 角色离屏幕边很远就误触发贴边（2026-12-06）。
  win.webContents.setZoomFactor(scale);
  win.webContents.once('did-finish-load', () => {
    try { win.webContents.setZoomFactor(scale); } catch (e) {}
  });

  alwaysOnTopOn = !!cfg.alwaysOnTop;
  if (cfg.alwaysOnTop) {
    win.setAlwaysOnTop(true, 'screen-saver');
    startTopWatch();
  }
  win.loadFile(path.join(__dirname, 'index.html'));
  dbg('WINDOW-CREATED', JSON.stringify(win.getBounds()));
  if (DEBUG) {
    // 新版 Electron 的签名是 (event, details)，老写法 (e, level, msg) 会报 deprecated
    win.webContents.on('console-message', (e, details) => {
      const msg = details && typeof details === 'object' ? details.message : details;
      dbg('RENDERER:', msg);
    });
    win.webContents.on('did-finish-load', () => dbg('PAGE-LOADED'));
  }
  // 配置里音频路径写错时，开机就提示一次（等问候语说完）
  win.webContents.once('did-finish-load', () => setTimeout(sendConfigHints, 3600));
  // 关着的时候涨的等级，开机补报一次
  win.webContents.once('did-finish-load', () => setTimeout(checkLevelUp, 6200));

  // Windows 高 DPI 下移动透明窗口，系统可能重新计算窗口尺寸（拖一次就变大）
  // 这里盯住尺寸，一旦被明显改动就还原（留 2px 容差，避免边框取整导致反复纠正）
  win.on('resize', () => {
    if (!win || win.isDestroyed()) return;
    const [w2, h2] = win.getSize();
    if (Math.abs(w2 - winSize.width) <= 2 && Math.abs(h2 - winSize.height) <= 2) return;
    if (Date.now() - lastSizeFixAt < 150) return;
    lastSizeFixAt = Date.now();
    dbg('RESIZE-FIX', w2 + 'x' + h2, '->', winSize.width + 'x' + winSize.height);
    win.setSize(winSize.width, winSize.height);
  });

  // 以系统实际给出的尺寸为基准，消除 1px 边框取整差异
  const [realW, realH] = win.getSize();
  winSize = { width: realW, height: realH };

  clickThroughOn = !!cfg.clickThrough;
  if (cfg.clickThrough) {
    ignoringMouse = true;
    win.setIgnoreMouseEvents(true, { forward: true });
  }

  startHotPoll();

  win.on('closed', () => {
    stopHotPoll();
    win = null;
  });
}

// 主动轮询光标位置判断是否在角色身上，比依赖鼠标事件稳
function checkHot() {
  if (!win || win.isDestroyed()) return;
  if (!clickThroughOn) {
    if (ignoringMouse !== false) {
      ignoringMouse = false;
      win.setIgnoreMouseEvents(false);
    }
    return;
  }
  if (!hotRect) return;
  const p = screen.getCursorScreenPoint();
  const b = win.getBounds();
  // 光标是设备像素，热区是 CSS 像素——按窗口实际尺寸换算
  const sx = b.width / (hotRect.cssW || b.width);
  const sy = b.height / (hotRect.cssH || b.height);
  const x = (p.x - b.x) / sx;
  const y = (p.y - b.y) / sy;
  const pad = 6;
  const hot =
    x >= hotRect.left - pad && x <= hotRect.right + pad && y >= hotRect.top - pad && y <= hotRect.bottom + pad;
  if (hot !== pollHot) {
    pollHot = hot;
    // 光标已经离开角色时，以轮询结果为准（快速移出可能收不到 mousemove）
    if (!hot) rendererHot = false;
    applyIgnore();
  }
  // 对话框是悬停显现的，而窗口在鼠标进入前处于点击穿透态，
  // 进/出都不会产生 mouseenter/mouseleave——这里由轮询结果通知渲染层
  const inDock = hot && hotRect.dockTop != null && y >= hotRect.dockTop;
  if (process.env.PET_DEBUG && Date.now() - lastHotDiagAt > 500) {
    lastHotDiagAt = Date.now();
    dbg(
      'HOT-DIAG',
      JSON.stringify({
        cur: [Math.round(p.x), Math.round(p.y)],
        win: [b.x, b.y, b.width, b.height],
        rect: [hotRect.left, hotRect.top, hotRect.right, hotRect.bottom],
        dockTop: hotRect.dockTop,
        x: Math.round(x),
        y: Math.round(y),
        hot,
        inDock,
        ignoring: ignoringMouse,
        visible: win.isVisible()
      })
    );
  }
  if (inDock !== hoverRegion) {
    hoverRegion = inDock;
    try {
      win.webContents.send('pet:hover-region', inDock);
      dbg('HOVER-REGION', inDock ? '进入停靠区' : '离开停靠区');
    } catch (e) {}
  }
}

function startHotPoll() {
  stopHotPoll();
  pollTimer = setInterval(checkHot, 60);
}

function stopHotPoll() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

function applyIgnore() {
  if (!win || win.isDestroyed() || !clickThroughOn) return;
  const next = !(pollHot || rendererHot);
  if (next === ignoringMouse) return;
  ignoringMouse = next;
  win.setIgnoreMouseEvents(next, { forward: true });
}

let topTimer = null;
let alwaysOnTopOn = true;
let menuOpen = false;

// 周期性重申置顶，防止被其他置顶窗口（播放器小窗、某些工具）盖住
function startTopWatch() {
  stopTopWatch();
  topTimer = setInterval(() => {
    if (menuOpen) return;
    if (!win || win.isDestroyed()) return;
    if (alwaysOnTopOn) win.setAlwaysOnTop(true, 'screen-saver');
  }, 1500);
}

function stopTopWatch() {
  if (topTimer) clearInterval(topTimer);
  topTimer = null;
}

function toggleAlwaysOnTop(force) {
  const cfg = loadConfig();
  const next = typeof force === 'boolean' ? force : !cfg.alwaysOnTop;
  cfg.alwaysOnTop = next;
  saveConfig(cfg);
  alwaysOnTopOn = next;
  if (win) win.setAlwaysOnTop(next, 'screen-saver');
  if (next) startTopWatch();
  else stopTopWatch();
  return next;
}

// ---- 开机自启 ----
function autoStartTarget() {
  // 打包后 exe 自己就是入口；开发态要带上项目目录
  if (app.isPackaged) return { path: process.execPath, args: [] };
  return { path: process.execPath, args: [path.join(__dirname, '..')] };
}

function applyAutoStart(on) {
  const t = autoStartTarget();
  try {
    app.setLoginItemSettings({ openAtLogin: !!on, path: t.path, args: t.args });
  } catch (e) {
    dbg('AUTOSTART-ERR', String(e && e.message));
  }
}

function isAutoStart() {
  const t = autoStartTarget();
  try {
    return !!app.getLoginItemSettings({ path: t.path, args: t.args }).openAtLogin;
  } catch (e) {
    return false;
  }
}

function setAutoStart(on) {
  const cfg = loadConfig();
  cfg.autoStart = !!on;
  saveConfig(cfg);
  applyAutoStart(on);
}

// ---- 全屏检测（走全屏应用时自动隐藏）----
// 用 Windows 的 SHQueryUserNotificationState 判断是否处于全屏/演示状态，
// 再辅以"前台窗口是否铺满整块屏幕"作为兜底；纯 Node 拿不到这些信息，用 PowerShell 常驻轮询。
const FS_SCRIPT = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class FSW {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int s);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
'@
[void][FSW]::SetProcessDPIAware()
$last = -1
$skip = @('Progman', 'WorkerW', 'Shell_TrayWnd', 'Windows.UI.Core.CoreWindow')
while ($true) {
  $fs = 0
  $q = 0
  $cls = ''
  $ww = 0
  $hh = 0
  $sw = [FSW]::GetSystemMetrics(0)
  $sh = [FSW]::GetSystemMetrics(1)
  $h = [FSW]::GetForegroundWindow()
  if ($h -ne [IntPtr]::Zero) {
    $r = New-Object FSW+RECT
    [void][FSW]::GetWindowRect($h, [ref]$r)
    $ww = $r.Right - $r.Left
    $hh = $r.Bottom - $r.Top
    $sb = New-Object System.Text.StringBuilder 256
    [void][FSW]::GetClassName($h, $sb, 256)
    $cls = $sb.ToString()
  }
  [void][FSW]::SHQueryUserNotificationState([ref]$q)
  if (($q -eq 2) -or ($q -eq 3)) { $fs = 1 }
  elseif ((($ww -ge $sw) -and ($hh -ge $sh)) -and ($skip -notcontains $cls)) { $fs = 1 }
  $sig = "FS $fs Q$q C=$cls W=$($ww)x$($hh) S=$($sw)x$($sh)"
  if ($fs -ne $last) {
    [Console]::Out.WriteLine($sig)
    [Console]::Out.Flush()
    $last = $fs
  }
  Start-Sleep -Milliseconds 700
}
`;

let fsProc = null;
let fsState = null;
let autoHidden = false;

function shellExePath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const p = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(p) ? p : 'powershell.exe';
}

function startFullscreenWatch() {
  if (fsProc || process.platform !== 'win32') return;
  try {
    // 脚本写成临时文件再 -File 执行：多行 here-string 走 stdin 会被逐行解析而失败
    const scriptPath = path.join(os.tmpdir(), 'alice-pet-fullscreen.ps1');
    fs.writeFileSync(scriptPath, FS_SCRIPT, 'utf8');
    fsProc = spawn(
      shellExePath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    fsProc.on('error', (e) => {
      dbg('FS-WATCH-ERROR', String(e && e.message));
      fsProc = null;
    });
    fsProc.on('exit', () => {
      fsProc = null;
    });
    if (DEBUG) {
      fsProc.stderr.setEncoding('utf8');
      fsProc.stderr.on('data', (d) => dbg('FS-STDERR', String(d).slice(0, 200).replace(/\s+/g, ' ')));
    }
    fsProc.stdout.setEncoding('utf8');
    let buf = '';
    fsProc.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.indexOf('FS ') === 0) {
          dbg('FS-RAW', line);
          onFullscreenChange(line.slice(3, 4) === '1');
        }
      }
    });
  } catch (e) {
    fsProc = null;
    dbg('FS-WATCH-FAIL', String(e && e.message));
  }
}

function stopFullscreenWatch() {
  if (fsProc) {
    try {
      fsProc.kill();
    } catch (e) {}
    fsProc = null;
  }
  fsState = null;
}

function onFullscreenChange(isFs) {
  if (fsState === isFs) return;
  fsState = isFs;
  dbg('FULLSCREEN', isFs ? 'ON' : 'OFF');
  const cfg = loadConfig();
  if (!cfg.hideOnFullscreen || !win || win.isDestroyed()) return;
  if (isFs) {
    if (win.isVisible()) {
      win.hide();
      autoHidden = true;
      dbg('AUTO-HIDE');
      lifeLog('AUTO-HIDE', '前台是全屏应用，暂时隐藏（不算退出）');
    }
  } else if (autoHidden) {
    autoHidden = false;
    win.showInactive();
    dbg('AUTO-SHOW');
    lifeLog('AUTO-SHOW', '退出全屏，自动显示回来');
  }
}

// ---- 外部播报接口（给 WorkBuddy 钩子等外部程序调用）----
const NOTIFY_PORT = 47653;
let notifyServer = null;
let lastPushAt = 0;

function startNotifyServer() {
  if (notifyServer) return;
  try {
    notifyServer = http.createServer((req, res) => {
      const url = (req.url || '').split('?')[0];
      if (url === '/ping') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true,"pet":"alice"}');
        return;
      }
      if (url === '/done') {
        let session = '';
        try {
          session = new URL(req.url, 'http://127.0.0.1').searchParams.get('session') || '';
        } catch (e) {}
        const title = findTaskTitle(session);
        pushNotify('done', title ? `老师，「${title}」完成了！` : '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      // 往聊天输入框送字（外部程序 / WorkBuddy 对话里用）
      //   POST /chat {"text":"...","send":true}   send=true 等于用户按回车
      //   GET  /chat?text=...&send=1              方便 curl 一行搞定
      // 只填不发送时，字会静静躺在输入框里，等老师自己按回车
      if (url === '/chat') {
        const reply = (code, obj) => {
          res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(obj));
        };
        const submit = (data) => {
          const text = String(data.text == null ? '' : data.text).slice(0, 2000);
          const send = data.send === true || data.send === '1' || data.send === 'true';
          if (!text.trim()) return reply(400, { ok: false, reason: 'text 为空' });
          const delivered = pushChatText(text, send);
          dbg('CHAT-INLINE', JSON.stringify(text.slice(0, 40)), send ? 'send' : 'fill');
          return delivered
            ? reply(200, { ok: true, text, send })
            : reply(503, { ok: false, reason: '宠物窗口不在（可能被全屏隐藏了）' });
        };
        if (req.method === 'GET') {
          let q = null;
          try {
            q = new URL(req.url, 'http://127.0.0.1').searchParams;
          } catch (e) {}
          return submit(q ? { text: q.get('text') || '', send: q.get('send') || '' } : {});
        }
        let body = '';
        req.on('data', (c) => {
          body += c;
          if (body.length > 16384) req.destroy();
        });
        req.on('end', () => {
          let data = {};
          try {
            data = JSON.parse(body || '{}');
          } catch (e) {}
          submit(data);
        });
        return;
      }
      if (url === '/say' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => {
          body += c;
          if (body.length > 8192) req.destroy();
        });
        req.on('end', () => {
          let data = {};
          try {
            data = JSON.parse(body || '{}');
          } catch (e) {}
          pushNotify(data.tone || 'done', data.text || '');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    notifyServer.on('error', (e) => dbg('NOTIFY-SERVER', String(e && e.message)));
    notifyServer.listen(NOTIFY_PORT, '127.0.0.1', () => dbg('NOTIFY-LISTEN', NOTIFY_PORT));
  } catch (e) {
    notifyServer = null;
    dbg('NOTIFY-FAIL', String(e && e.message));
  }
}

function stopNotifyServer() {
  if (notifyServer) {
    try {
      notifyServer.close();
    } catch (e) {}
    notifyServer = null;
  }
}


// 底层发送：不做节流、不选台词，菜单试听也走这里
function notify(tone, text, soundUrl, volume, strict, thenLine) {
  if (!win || win.isDestroyed()) return;
  if (autoHidden) return; // 全屏游戏/视频中不打扰
  if (!win.isVisible()) win.showInactive();
  win.webContents.send('pet:notify', {
    tone: tone || 'done',
    text: text || '',
    sound: soundUrl || '',
    volume: typeof volume === 'number' ? volume : null,
    // strict = 只播指定的音频，没配就静音，绝不回退到完成音效
    strict: !!strict,
    // thenLine = 这条音效播完后再随机补一条 doneLines 的语音（完成播报专用）
    thenLine: !!thenLine
  });
}

// 把文字送进聊天输入框：先让渲染层把对话框展开，再把字写进去（可选自动发送）
function pushChatText(text, send) {
  if (!win || win.isDestroyed()) return false;
  if (autoHidden) return false; // 全屏游戏/视频中不弹出来打扰
  if (!win.isVisible()) win.showInactive();
  win.webContents.send('pet:chat-inline', { text, send: !!send });
  return true;
}

function pushNotify(tone, text, soundUrl, volume) {
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  if (now - lastPushAt < 1200) return;
  lastPushAt = now;

  const cfg = loadConfig();
  let msg = text || '';
  let snd = soundUrl || '';
  let vol = typeof volume === 'number' ? volume : cfg.soundVolume;
  if (typeof vol !== 'number') vol = 0.5;

  // 没有对话标题时，从 doneLines 里挑一条（该条可以自带音频）
  let usedLine = false;
  if (!msg) {
    const items = normalizeLines(cfg.doneLines);
    if (items.length) {
      const it = items[Math.floor(Math.random() * items.length)];
      msg = it.text || '';
      if (!soundUrl && it.soundUrl) snd = it.soundUrl;
      if (typeof volume !== 'number' && it.volume != null) vol = it.volume;
      usedLine = true;
    }
  }
  if (!snd) snd = resolveDoneSound(cfg).url;
  if (!msg && !snd) msg = '任务完成啦！';

  // 这次没用到 doneLines（例如带着任务标题的自定义文案）→ 等完成音效播完，
  // 再让渲染层随机补一条 doneLine 的语音，避免那批语音永远播不到
  notify(tone || 'done', msg, snd, vol, false, !usedLine);
  dbg('NOTIFY', tone || 'done', msg + (snd ? ' [sound]' : '') + (usedLine ? '' : ' +doneLine'));
}

function setHideOnFullscreen(on) {
  const cfg = loadConfig();
  cfg.hideOnFullscreen = !!on;
  saveConfig(cfg);
  if (on) startFullscreenWatch();
  else {
    stopFullscreenWatch();
    if (autoHidden && win) {
      autoHidden = false;
      win.showInactive();
    }
  }
}

function reloadPet() {
  if (!win) return;
  const cfg = loadConfig();
  const lines = normalizeLines(cfg.lines);
  const doneLines = normalizeLines(cfg.doneLines);
  clearAnimCache(); // 新加/改过的动作目录要能立刻被看到
  win.webContents.send('pet:reload', {
    config: { ...cfg, lines, doneLines },
    image: resolveImage(cfg),
    sound: resolveDoneSound(cfg),
    anims: scanAnims(),
    peek: resolvePeek()
  });
  const missing = [...lines, ...doneLines].filter((it) => it.soundMissing);
  dbg('RELOAD', 'lines=' + lines.length + ' doneLines=' + doneLines.length + ' missing=' + missing.length);
  setTimeout(sendConfigHints, 500);
}

// 配置有问题时在气泡里说清楚：语法错误 / 音频文件找不到
function sendConfigHints() {
  if (!win || win.isDestroyed()) return;
  loadConfig(); // 触发一次解析，刷新 configError
  if (configError) {
    dbg('CONFIG-ERR', configError);
    win.webContents.send('pet:notify', {
      tone: 'silent',
      text: configError + '，已暂时退回默认台词',
      sound: '',
      volume: null
    });
    return;
  }
  sendMissingWarning();
}

// 配置里写了 sound 但文件不存在时，明确提示一次
function sendMissingWarning() {
  if (!win || win.isDestroyed()) return 0;
  const cfg = loadConfig();
  const miss = [...normalizeLines(cfg.lines), ...normalizeLines(cfg.doneLines)].filter((it) => it.soundMissing);
  // 升级音效也检查一下，免得路径写错后静默无声
  for (const key of ['levelUpSound', 'affectionUpSound', 'doneSound', 'soundFile']) {
    if (cfg[key] && !resolveAudio(cfg[key]).found) miss.push({ soundFile: path.basename(cfg[key]) });
  }
  dbg('MISSING-SOUND', miss.length + (miss.length ? ' ' + miss[0].soundFile : ''));
  if (!miss.length) return 0;
  win.webContents.send('pet:notify', {
    tone: 'silent',
    text: `有 ${miss.length} 条音频没找到：${miss[0].soundFile || ''}`,
    sound: '',
    volume: null
  });
  return miss.length;
}

const SOUND_EXTS = ['.wav', '.ogg', '.mp3', '.m4a', '.opus', '.flac', '.aac'];

// 把配置里的相对路径解析成可播放的 file:// URL
// 支持省略后缀，也支持换了格式但没改配置（自动找同名文件）
function resolveAudio(rel) {
  if (!rel || typeof rel !== 'string') return { url: '', file: '', found: false };
  const abs = path.resolve(ROOT, rel);
  const ext = path.extname(abs);
  const base = ext ? abs.slice(0, abs.length - ext.length) : abs;
  const candidates = [abs];
  for (const e of SOUND_EXTS) candidates.push(base + e);
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const st = fs.statSync(file);
        return {
          url: 'file:///' + file.replace(/\\/g, '/') + '?t=' + Math.round(st.mtimeMs),
          file: path.basename(file),
          found: true
        };
      }
    } catch (e) {}
  }
  return { url: '', file: path.basename(abs), found: false };
}

// 任务完成的默认音效，兼容旧字段 soundFile
function resolveDoneSound(cfg) {
  return resolveAudio(cfg.doneSound || cfg.soundFile || 'assets/sounds/bang.wav');
}

// 台词统一成 { text, soundUrl, volume }
// 字符串写法： "老师！勇者能量满盈！"
// 对象写法： { "text": "...", "sound": "assets/sounds/xxx.ogg", "volume": 0.8 }
function normalizeLines(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    if (typeof raw === 'string') {
      const t = raw.trim();
      if (t) out.push({ text: t, soundUrl: '', soundFile: '', volume: null });
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const text = String(raw.text || raw.line || raw.say || '').trim();
    const snd = raw.sound ? resolveAudio(raw.sound) : { url: '', file: '', found: false };
    if (!text && !snd.found) continue;
    const vol = typeof raw.volume === 'number' ? Math.max(0, Math.min(1, raw.volume)) : null;
    out.push({
      text,
      soundUrl: snd.found ? snd.url : '',
      soundFile: snd.file,
      soundMissing: !!raw.sound && !snd.found,
      volume: vol
    });
  }
  return out;
}

function configForRenderer(cfg) {
  return {
    ...cfg,
    lines: normalizeLines(cfg.lines),
    doneLines: normalizeLines(cfg.doneLines)
  };
}


// 通用联网探测：只回答"现在能不能上网"
function probeOnline(timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    try {
      const req = http.get('http://connect.rom.miui.com/generate_204', { timeout: timeoutMs || 4000 }, (res) => {
        res.resume();
        res.on('end', () => fin(res.statusCode === 204));
      });
      req.on('timeout', () => {
        req.destroy();
        fin(false);
      });
      req.on('error', () => fin(false));
    } catch (e) {
      fin(false);
    }
  });
}

/* ── 等级 / 好感 / 陪伴时间 ──────────────────────────────
   等级经验：每过一天 +1（按已陪伴的整天数算，不依赖存档，改档也刷不了）
   好感经验：每天第一次点击 +2（这个必须存档）
   升级需求：第 N 级需要 N 点经验，初始 0 级
   ──────────────────────────────────────────────────── */

function todayStr(d) {
  const t = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

// 把 YYYY-MM-DD 换成"第几天"，避免时区/夏令时把差值算歪
function dayIndex(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return Math.floor(Date.UTC(y, (m || 1) - 1, d || 1) / 86400000);
}

function loadProgress() {
  const existed = fs.existsSync(PROGRESS_PATH);
  const p = readJSON(PROGRESS_PATH, {});
  if (!p || typeof p !== 'object') return { startDate: todayStr(), affectionExp: 0, lastTapDate: '' };
  if (!p.startDate) p.startDate = todayStr();
  if (typeof p.affectionExp !== 'number' || p.affectionExp < 0) p.affectionExp = 0;
  if (typeof p.lastTapDate !== 'string') p.lastTapDate = '';
  // 第一次运行就把起始日期落盘，否则每次启动陪伴时间都会从 0 开始
  if (!existed) saveProgress(p);
  return p;
}

function saveProgress(p) {
  try {
    fs.writeFileSync(PROGRESS_PATH, JSON.stringify(p, null, 2), 'utf8');
  } catch (e) {
    dbg('PROGRESS-SAVE-FAIL', e && e.message);
  }
}

// 经验 → 等级：1 级要 1 点、2 级要 2 点……累加
function levelFromExp(exp) {
  let level = 0;
  let need = 1;
  let used = 0;
  let e = Math.max(0, Math.floor(exp));
  while (e >= used + need) {
    used += need;
    level++;
    need = level + 1;
  }
  return { level, into: e - used, need };
}

// 年月日差：按日历算，不用毫秒除
function ymdBetween(fromStr, toStr) {
  const [fy, fm, fd] = String(fromStr).split('-').map(Number);
  const [ty, tm, td] = String(toStr).split('-').map(Number);
  let y = ty - fy;
  let m = tm - fm;
  let d = td - fd;
  if (d < 0) {
    m--;
    d += new Date(ty, tm - 1, 0).getDate(); // 上个月天数
  }
  if (m < 0) {
    y--;
    m += 12;
  }
  return { y: Math.max(0, y), m: Math.max(0, m), d: Math.max(0, d) };
}

function progressData() {
  const p = loadProgress();
  const today = todayStr();
  const days = Math.max(0, dayIndex(today) - dayIndex(p.startDate));
  const lv = levelFromExp(days); // 每天 1 点
  const aff = levelFromExp(p.affectionExp);
  const span = ymdBetween(p.startDate, today);
  const data = {
    level: lv.level,
    levelInto: lv.into,
    levelNeed: lv.need,
    affection: aff.level,
    affectionInto: aff.into,
    affectionNeed: aff.need,
    affectionExp: p.affectionExp,
    days,
    years: span.y,
    months: span.m,
    dayOfSpan: span.d,
    startDate: p.startDate,
    tappedToday: p.lastTapDate === today
  };
  dbg('PROGRESS', JSON.stringify(data));
  return data;
}

// 点击：当天第一次点给 2 点好感
function tapProgress() {
  const p = loadProgress();
  const today = todayStr();
  let gained = 0;
  if (p.lastTapDate !== today) {
    p.affectionExp += 2;
    p.lastTapDate = today;
    saveProgress(p);
    gained = 2;
  }
  const data = progressData();
  dbg('TAP', 'gain=' + gained + ' affExp=' + data.affectionExp);
  return { ...data, gained };
}

/* ── 升级播报 ─────────────────────────────────────── */

const DEFAULT_LEVEL_UP = '女仆等级上升啦！爱丽丝的状态提升了！';
const DEFAULT_AFFECTION_UP = '和爱丽丝的好感等级上升了！爱丽丝……可以多对老师撒撒娇吗？';

function pickLineFrom(list) {
  if (!list || !list.length) return null;
  return list[Math.floor(Math.random() * list.length)];
}

// 比较已记录的等级，涨了就播报；降级（改存档）只同步不播报
function checkLevelUp() {
  const p = loadProgress();
  const d = progressData();
  const hasSeen = typeof p.seenLevel === 'number' && typeof p.seenAffection === 'number';

  if (!hasSeen) {
    // 老存档升级上来时，先把当前等级记下来，避免一启动就报"升级"
    p.seenLevel = d.level;
    p.seenAffection = d.affection;
    saveProgress(p);
    return;
  }

  const levelUp = d.level > p.seenLevel;
  const affUp = d.affection > p.seenAffection;
  if (!levelUp && !affUp) {
    if (p.seenLevel !== d.level || p.seenAffection !== d.affection) {
      p.seenLevel = d.level;
      p.seenAffection = d.affection;
      saveProgress(p);
    }
    return;
  }

  const cfg = loadConfig();
  const jobs = [];
  const mkSound = (line, key) => {
    // 优先用这条台词自己的音频，其次用该类型的专属音效，都没有就静音（不回退 bang）
    if (line && line.soundUrl) return line.soundUrl;
    return resolveAudio(cfg[key]).url;
  };
  if (levelUp) {
    const it = pickLineFrom(normalizeLines(cfg.levelUpLines));
    jobs.push({
      kind: 'level',
      to: d.level,
      text: it ? it.text : DEFAULT_LEVEL_UP,
      sound: mkSound(it, 'levelUpSound'),
      volume: it && it.volume != null ? it.volume : null
    });
  }
  if (affUp) {
    const it = pickLineFrom(normalizeLines(cfg.affectionUpLines));
    jobs.push({
      kind: 'affection',
      to: d.affection,
      text: it ? it.text : DEFAULT_AFFECTION_UP,
      sound: mkSound(it, 'affectionUpSound'),
      volume: it && it.volume != null ? it.volume : null
    });
  }

  p.seenLevel = d.level;
  p.seenAffection = d.affection;
  saveProgress(p);

  // 两项同时升时错开播，否则后一条会把前一条盖掉
  jobs.forEach((job, i) => {
    setTimeout(() => {
      lastPushAt = 0;
      notify('done', job.text, job.sound, job.volume, true);
      dbg('LEVEL-UP', job.kind + ' -> Lv.' + job.to + (job.sound ? ' [voice]' : ' [silent]'));
    }, i * 3600);
  });
}

// 菜单里试听某一条台词（含它自带的音频）
function speakLine(item) {
  if (!item) return;
  lastPushAt = Date.now();
  notify('done', item.text || '', item.soundUrl, item.volume);
  dbg('AUDITION', (item.text || '(no text)') + ' ' + (item.soundFile || '(no sound)'));
}

function auditionMenu(cfg) {
  const items = normalizeLines(cfg.lines);
  if (!items.length) return [{ label: '（还没有配置台词）', enabled: false }];
  const entries = items.slice(0, 15).map((it) => ({
    label: (it.soundUrl ? '♪ ' : '   ') + (it.text ? (it.text.length > 16 ? it.text.slice(0, 16) + '…' : it.text) : '（纯音频）'),
    click: () => speakLine(it)
  }));
  entries.push({ type: 'separator' });
  entries.push({ label: `共 ${items.length} 条台词`, enabled: false });
  return entries;
}

/* 台词管理：试听列表 + 试播报 + 音频相关入口，都收在这一栏里 */
function lineMenuTemplate(cfg) {
  return [
    { label: '试听', enabled: false },
    ...auditionMenu(cfg),
    { type: 'separator' },
    {
      label: '试播报（任务完成）',
      click: () => {
        lastPushAt = 0;
        pushNotify('done');
      }
    },
    { type: 'separator' },
    { label: '重新加载台词与音频', click: reloadPet },
    { label: '打开音效文件夹', click: () => shell.openPath(SOUNDS_DIR) }
  ];
}

/* 大小：以右下角为锚点缩放，避免角色跑出屏幕 */
function sizeMenuTemplate(cfg) {
  return [0.75, 1, 1.5, 2].map((s) => ({
    label: Math.round(s * 100) + '%',
    type: 'radio',
    checked: Math.abs((cfg.scale || 1) - s) < 0.01,
    click: () => {
      const c = loadConfig();
      c.scale = s;
      saveConfig(c);
      if (win) {
        const w = Math.round(c.window.width * s);
        const h = Math.round(c.window.height * s);
        // 大小 = 内容缩放：zoom 一并切过去，CSS 视口保持 cfg.window.width 不变；
        // pad 基准也按新 zoom 重算，否则下一次气泡位移量会错
        try { win.webContents.setZoomFactor(s); } catch (e) {}
        lastBubblePad = Math.round(64 * s);
        const [x, y] = win.getPosition();
        const nx = x + (winSize.width - w);
        const ny = y + (winSize.height - h);
        winSize = { width: w, height: h };
        win.setBounds({ x: nx, y: ny, width: w, height: h });
        saveState({ x: nx, y: ny });
      }
      rebuildTrayMenu(); // 托盘菜单是缓存的，勾选状态要重建才会更新
    }
  }));
}

/* 设置：大小 / 置顶 / 自启 / 全屏隐藏 / 配置文件，右键与托盘共用同一份 */
function settingsMenuTemplate(cfg) {
  return [
    { label: '大小', submenu: sizeMenuTemplate(cfg) },
    { type: 'separator' },
    {
      label: '窗口置顶',
      type: 'checkbox',
      checked: !!cfg.alwaysOnTop,
      click: () => {
        toggleAlwaysOnTop();
        rebuildTrayMenu();
      }
    },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: isAutoStart(),
      click: (item) => {
        setAutoStart(item.checked);
        rebuildTrayMenu();
      }
    },
    {
      label: '全屏时自动隐藏',
      type: 'checkbox',
      checked: !!cfg.hideOnFullscreen,
      click: (item) => {
        setHideOnFullscreen(item.checked);
        rebuildTrayMenu();
      }
    },
    { type: 'separator' },
    {
      label: '权限',
      submenu: [
        { label: '进入管理员模式', click: () => switchPrivilegeFromMenu('admin') },
        { label: '退出管理员模式', click: () => switchPrivilegeFromMenu('normal') }
      ]
    },
    { type: 'separator' },
    {
      // 装了新程序不用等 24 小时缓存过期：点一下当场重扫（约 5 秒，扫完弹提示）
      label: '重新扫描已安装程序',
      click: () => {
        const st = programs.stats();
        notify('done', st.ready ? `正在重新扫描程序（现在有 ${st.count} 个）…` : '正在扫描已安装程序…', '', null, true);
        programs
          .refresh()
          .then((r) => {
            if (r && r.ok) notify('done', `扫描完成，共 ${r.count} 个可启动程序。`, '', null, true);
            else notify('done', `扫描失败：${(r && r.reason) || '未知原因'}`, '', null, true);
            rebuildTrayMenu();
          })
          .catch((e) => notify('done', `扫描失败：${String((e && e.message) || e)}`, '', null, true));
      }
    },
    { label: '打开配置文件', click: () => shell.openPath(CONFIG_PATH) }
  ];
}

/* 调试用：把菜单模板拍平成文字树，便于核对结构（PET_DEBUG 时才输出） */
function describeMenu(template, depth = 0) {
  const pad = '  '.repeat(depth);
  return template
    .map((it) => {
      if (!it) return '';
      if (it.type === 'separator') return pad + '-----';
      const mark =
        it.type === 'checkbox' ? (it.checked ? '[x] ' : '[ ] ')
        : it.type === 'radio' ? (it.checked ? '(o) ' : '( ) ')
        : '';
      const line = pad + mark + (it.label || '');
      const sub = Array.isArray(it.submenu) ? it.submenu : null;
      return sub ? line + '\n' + describeMenu(sub, depth + 1) : line;
    })
    .filter(Boolean)
    .join('\n');
}

/* ── AI 设置窗口 ──────────────────────────────────────
   Electron 的 Menu 只支持勾选和点击，**不支持文本输入框**，
   所以"填 API Key"这一件事只能单开一个子窗口做，菜单里只放入口。
   窗口做成单例：重复点菜单只把它提到前面，不会堆出一排设置窗。
   ──────────────────────────────────────────────────── */
let settingsWin = null;

function openSettingsWindow() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  const w = 430;
  // 高度是**算出来的**，不是写死的：窗口 resizable:false，一旦内容比窗口高，
  // 底部的「保存」就会被裁掉（之前加「账户额度」时踩过一次）。
  // 现在给 720 的上限，同时在页面里让 body 可滚动、footer 钉底 —— 两头都兜住。
  const DESIRED_H = 780;
  // 跟着宠物所在的那块屏弹出，并且居中在它附近，别跑到另一块屏去
  let x;
  let y;
  let h = DESIRED_H;
  try {
    const anchor = win && !win.isDestroyed() ? win.getBounds() : null;
    const area = anchor
      ? screen.getDisplayNearestPoint({ x: anchor.x, y: anchor.y }).workArea
      : screen.getPrimaryDisplay().workArea;
    // 小屏（1366×768 之类）上别超出工作区，否则标题栏会被顶到屏幕外
    h = Math.min(DESIRED_H, Math.max(480, area.height - 48));
    x = Math.round(area.x + (area.width - w) / 2);
    y = Math.round(area.y + (area.height - h) / 2);
  } catch (e) {
    x = undefined;
    y = undefined;
  }

  settingsWin = new BrowserWindow({
    width: w,
    height: h,
    x,
    y,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    show: false,
    backgroundColor: '#ffffff',
    title: 'AI 设置',
    webPreferences: {
      preload: path.join(__dirname, 'settings-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  settingsWin.setMenuBarVisibility(false);
  settingsWin.loadFile(path.join(__dirname, 'settings.html'));
  settingsWin.once('ready-to-show', () => {
    // ★ 宠物本身是 alwaysOnTop 的，设置窗不置顶就会被它压住看不见
    settingsWin.setAlwaysOnTop(true, 'floating');
    settingsWin.show();
    settingsWin.focus();
  });
  settingsWin.on('closed', () => {
    settingsWin = null;
  });
}

/* 预设对话编辑窗口：和 AI 设置同一套做法（单例子窗口 + 独立 preload） */
let presetsWin = null;

function openPresetsWindow() {
  if (presetsWin && !presetsWin.isDestroyed()) {
    presetsWin.show();
    presetsWin.focus();
    return;
  }
  const w = 640;
  const h = 620;
  let x;
  let y;
  try {
    const anchor = win && !win.isDestroyed() ? win.getBounds() : null;
    const area = anchor
      ? screen.getDisplayNearestPoint({ x: anchor.x, y: anchor.y }).workArea
      : screen.getPrimaryDisplay().workArea;
    x = Math.round(area.x + (area.width - w) / 2);
    y = Math.round(area.y + (area.height - h) / 2);
  } catch (e) {
    x = undefined;
    y = undefined;
  }

  presetsWin = new BrowserWindow({
    width: w,
    height: h,
    x,
    y,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    show: false,
    backgroundColor: '#ffffff',
    title: '预设对话',
    webPreferences: {
      preload: path.join(__dirname, 'presets-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  presetsWin.setMenuBarVisibility(false);
  presetsWin.loadFile(path.join(__dirname, 'presets.html'));
  presetsWin.once('ready-to-show', () => {
    presetsWin.setAlwaysOnTop(true, 'floating');
    presetsWin.show();
    presetsWin.focus();
  });
  presetsWin.on('closed', () => {
    presetsWin = null;
  });
}

/* ── 聊天上下文 ──────────────────────────────────────
   对话框的 chat:send 和右键菜单里的「预设对话」共用同一份 ——
   否则会出现"对话框里能跑脚本、菜单里点同一个预设却跑不了"这种两套逻辑。
   ──────────────────────────────────────────────────── */
function buildChatCtx() {
  return {
    progress: safeProgress(),
    config: loadConfig(),
    getNetOnline: () => probeOnline(4000),
    runAction: (action) => capabilities.run(action),
    // 模型"关程序"前要先知道有什么在跑：这里给它一份进程表（带标题，才认得出游戏）
    listProcesses: () => procs.listProcesses(false),
    // 模型"开程序"前要先知道这机器上有什么：name → 已安装程序索引
    findProgram: (name, limit) => programs.find(name, limit),
    // ★ 模型给 exe 路径时的唯一把关：必须是这台电脑上真实登记过的程序
    programKnown: (p) => programs.hasPath(p),
    listPrograms: async (kw, limit) => {
      const n = Math.min(Math.max(Number(limit) || 20, 1), 50);
      const r = await programs.ensure({ root: ROOT });
      if (!r || r.ok === false) return { ok: false, reason: (r && r.reason) || '程序清单扫不出来' };
      const pick = (e) => ({ name: e.name, kind: e.kind, target: e.kind === 'lnk' ? e.target : (e.target || e.exe), exe: e.exe || '' });
      const count = programs.stats().count;
      const hits = kw ? programs.find(kw, 50) : programs.all().slice().sort((a, b) => a.name.localeCompare(b.name, 'zh'));
      return { ok: true, count, total: hits.length, list: hits.slice(0, n).map(pick) };
    },
    root: ROOT,
    // 预设里的 script 类型：按 id 去 registry 里查，和对话框走同一个执行器
    runScript: async (id) => {
      const reg = scriptMgr.loadRegistry(ROOT);
      const entry = reg.scripts.find((s) => s.id === String(id));
      if (!entry) return { ok: false, reason: `脚本清单里没有叫 ${id} 的脚本` };
      const r = await scriptMgr.runEntry(ROOT, entry, { dbg });
      let text = scriptMgr.replyText(entry);
      if (!r.ok) text = `老师，「${entry.name}」没跑起来：${r.reason || '未知原因'}`;
      else if (r.out) text += '\n' + r.out.slice(0, 500);
      dbg('CTX-SCRIPT', id + ' ' + JSON.stringify(r).slice(0, 120));
      return { ok: r.ok, reason: r.reason, text };
    },
    dbg
  };
}

/* ── 陪伴模式 ──────────────────────────────────────────
   进入/退出都从右键菜单直接触发，不需要用户记住暗号；
   暗号（「你好，爱丽丝」/「再见」）仍然有效，两条路走同一个状态。
   ──────────────────────────────────────────────────── */

function companionMemoryDir(cfg) {
  const c = (cfg && cfg.companion) || {};
  const name = String(c.memoryDir || '桌面宠物记忆').trim() || '桌面宠物记忆';
  return path.join(ROOT, name);
}

function openCompanionMemory(cfg) {
  const dir = companionMemoryDir(cfg || loadConfig());
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {}
  shell.openPath(dir);
}

function enterCompanionMode() {
  const cfg = loadConfig();
  const c = cfg.llm || {};
  if (c.enabled === false || !llm.hasUsableKey(c)) {
    notify('done', '老师，陪伴模式需要一个 AI 大脑～先在「AI 设置」里填上 API Key 吧。', '', null, true);
    return;
  }
  const loaded = agent.enterCompanion({ root: ROOT, config: cfg });
  const hint = loaded ? `爱丽丝还记得之前聊过的 ${loaded} 句。` : '';
  notify('done', `陪伴模式开启～${hint}说「再见」就退出。`, '', null, true);
  dbg('COMPANION-ENTER', `menu loaded=${loaded}`);
  rebuildTrayMenu();
}

function exitCompanionMode() {
  agent.leaveCompanion();
  notify('done', '陪伴模式关掉啦，爱丽丝回来待命。', '', null, true);
  dbg('COMPANION-EXIT', 'menu');
  rebuildTrayMenu();
}

function companionMenuTemplate() {
  const st = agent.companionState();
  const dir = companionMemoryDir(loadConfig());
  return [
    { label: st.active ? '（正在陪伴中）' : '进入陪伴模式', enabled: !st.active, click: enterCompanionMode },
    { label: '退出陪伴模式', enabled: st.active, click: exitCompanionMode },
    { type: 'separator' },
    { label: '打开记忆文件夹', click: () => openCompanionMemory() },
    { label: '记忆目录：' + path.basename(dir), enabled: false }
  ];
}

/* ── 预设对话 ──────────────────────────────────────────
   菜单里先把现有预设**跑一遍**，用户点了就知道这句触发了什么 ——
   比让他去翻 JSON 猜"我配的到底生效没有"直接得多。
   ──────────────────────────────────────────────────── */

function presetKindLabel(p) {
  if (p.kind === 'app') return '→ 打开 ' + p.target;
  if (p.kind === 'script') return '→ 脚本 ' + p.target;
  return '→ 回一句话';
}

async function runPresetFromMenu(preset) {
  try {
    const said = await agent.runPreset(preset, buildChatCtx());
    notify('done', said, '', null, true);
  } catch (e) {
    notify('done', '这个预设没跑起来：' + String((e && e.message) || e), '', null, true);
  }
}

function presetMenuTemplate() {
  const cfg = loadConfig();
  const presets = agent.normalizePresets(cfg.presets);
  const items = presets.slice(0, 12).map((p) => ({
    label: `${p.triggers[0]}  ${presetKindLabel(p)}`,
    click: () => runPresetFromMenu(p)
  }));
  if (!items.length) items.push({ label: '（还没有预设）', enabled: false });
  return [
    { label: '点一下试运行', enabled: false },
    ...items,
    { type: 'separator' },
    { label: '编辑预设…', click: openPresetsWindow },
    { label: '打开配置文件', click: () => shell.openPath(CONFIG_PATH) }
  ];
}

function buildContextMenu() {
  const cfg = loadConfig();
  const img = resolveImage(cfg);
  const template = [
    {
      label: img.found ? '素材：' + path.basename(img.file) : '素材：占位图（请把图片放进 assets）',
      enabled: false
    },
    { type: 'separator' },
    { label: '重新加载素材', click: reloadPet },
    { label: '台词管理', submenu: lineMenuTemplate(cfg) },
    { label: '脚本管理', submenu: scriptMenuTemplate() },
    { label: 'AI 设置…', click: openSettingsWindow },
    { label: '预设对话', submenu: presetMenuTemplate() },
    { label: '陪伴模式', submenu: companionMenuTemplate() },
    { label: '打开素材文件夹', click: () => shell.openPath(ASSETS_DIR) },
    { label: '设置', submenu: settingsMenuTemplate(cfg) },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ];
  dbg('MENU-CONTEXT\n' + describeMenu(template));
  return Menu.buildFromTemplate(template);
}

function createTray() {
  const iconPath = path.join(ROOT, 'icons', 'tray.png');
  let icon = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  if (icon.isEmpty()) {
    icon = nativeImage.createFromDataURL(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAJUlEQVR42u3NMQEAAAgDoC251a3gLwSgcyfTVFVVVVVVVVVVVVX1twV1qgP9AAAAAElFTkSuQmCC'
    );
  }
  tray = new Tray(icon);
  tray.setToolTip('桌面宠物 · 女仆爱丽丝');
  rebuildTrayMenu();
  tray.on('click', toggleVisible);
  // 调试模式：顺手把右键菜单也构建一遍，核对结构（不弹窗）
  if (process.env.PET_DEBUG) {
    try {
      buildContextMenu();
    } catch (e) {
      dbg('MENU-CONTEXT-ERR', (e && e.message) || '');
    }
  }
}

/* ── 脚本管理 ──────────────────────────────────────────
   清单在 scripts/registry.json：对话框说触发词就能跑，任务栏/右键菜单也能手动跑。
   只有清单里声明过的脚本才会被对话框触发，避免"随便一句话就把程序跑起来"。
   ──────────────────────────────────────────────────── */

function runScriptEntry(entry) {
  if (!entry) return;
  scriptMgr.runEntry(ROOT, entry, { dbg }).then((r) => {
    dbg('SCRIPT-RUN', `${entry.id} → ${JSON.stringify(r).slice(0, 140)}`);
    if (!r.ok && win && !win.isDestroyed()) {
      notify('done', `老师，「${entry.name}」没跑起来：${r.reason || '未知原因'}`, '', null, true);
    }
  });
}

function scriptMenuTemplate() {
  const reg = scriptMgr.loadRegistry(ROOT);
  const cfg = loadConfig();
  const items = reg.scripts.map((s) => ({
    // 菜单里只显示脚本名。desc 仍保留在 registry.json 里供人查阅，
    // 但不拼进标签 —— 拼起来一行太长，菜单宽度会被撑爆。
    label: s.name,
    click: () => runScriptEntry(s)
  }));
  if (!items.length) {
    items.push({ label: reg.error || '清单是空的', enabled: false });
  }
  return [
    ...items,
    { type: 'separator' },
    {
      // 一个开关管两件事：写脚本（脚本/生成/）和跑脚本。分成两个开关只会让人忘了改哪一个
      label: '允许对话里写脚本和跑脚本',
      type: 'checkbox',
      checked: !!(cfg.chat && cfg.chat.allowScripts),
      click: (item) => {
        const c = loadConfig();
        c.chat = Object.assign({}, c.chat, { allowScripts: item.checked });
        saveConfig(c);
      }
    },
    { type: 'separator' },
    { label: '打开启动器目录（scripts）', click: () => shell.openPath(path.join(ROOT, 'scripts')) },
    { label: '打开脚本本体目录（脚本/生成）', click: () => openGenScripts() },
    { label: '打开脚本清单', click: () => shell.openPath(scriptMgr.registryPath(ROOT)) }
  ];
}

/* 爱丽丝生成的脚本都在这里：目录不存在就先建出来，别让"打开文件夹"点了没反应 */
function openGenScripts() {
  const dir = path.join(ROOT, '脚本', '生成');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {}
  shell.openPath(dir);
}

function toggleVisible() {
  if (!win) return;
  autoHidden = false;
  if (win.isVisible()) win.hide();
  else win.show();
}

function rebuildTrayMenu() {
  if (!tray) return;
  const cfg = loadConfig();
  const template = [
    { label: '显示 / 隐藏', click: toggleVisible },
    { label: '回到右下角', click: () => resetPosition() },
    {
      label: '打开聊天框',
      click: () => {
        if (!win || win.isDestroyed()) return;
        autoHidden = false;
        win.show();
        try {
          win.webContents.send('pet:chat-open');
        } catch (e) {}
      }
    },
    { type: 'separator' },
    { label: '台词管理', submenu: lineMenuTemplate(cfg) },
    { label: '脚本管理', submenu: scriptMenuTemplate() },
    { label: 'AI 设置…', click: openSettingsWindow },
    { label: '预设对话', submenu: presetMenuTemplate() },
    { label: '陪伴模式', submenu: companionMenuTemplate() },
    { label: '重新加载素材', click: reloadPet },
    { label: '打开素材文件夹', click: () => shell.openPath(ASSETS_DIR) },
    { label: '设置', submenu: settingsMenuTemplate(cfg) },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ];
  dbg('MENU-TRAY\n' + describeMenu(template));
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function resetPosition() {
  if (!win) return;
  const cfg = loadConfig();
  const [w, h] = win.getSize();
  const area = screen.getPrimaryDisplay().workArea;
  const m = cfg.margin || 40;
  const x = area.x + area.width - w - m;
  const y = area.y + area.height - h - m;
  win.setPosition(x, y);
  saveState({ x, y });
}

// ------- IPC -------

/* ── 序列帧动画清单 ─────────────────────────────────────
 * 扫 assets/anim/<动作名>/anim.json，给渲染层的播放器用。
 * 必须在主进程读：渲染层是 file:// 页面，fetch 本地 json 会被 CORS 挡掉。
 * 加新动作只要往 assets/anim/ 丢一个目录，不用改代码。
 */
// 贴边状态的「探头」图：角色半藏在屏幕外时显示这张
function resolvePeek() {
  const p = path.join(ASSETS_DIR, 'peek.png');
  try {
    if (!fs.existsSync(p)) return null;
    return 'file:///' + p.replace(/\\/g, '/') + '?t=' + Math.round(fs.statSync(p).mtimeMs);
  } catch (e) {
    return null;
  }
}

let animCache = null;
function scanAnims() {
  // 2026-12-06 用户要求：不再需要「点击播放动作」「完成任务播放动作」这套序列帧，
  // 把动作帧的加载入口整体掐掉。直接返回空表后，Frames 扫描不到任何动作，
  // 所有 Frames.play() 都失败→静默不播（不是删文件，素材还在 assets/anim 里）。
  // 想恢复：把 ANIMS_DISABLED 改成 false 即可。
  const ANIMS_DISABLED = true;
  if (ANIMS_DISABLED) return {};
  if (animCache) return animCache;
  const base = path.join(ASSETS_DIR, 'anim');
  const out = {};
  let dirs = [];
  try {
    dirs = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (e) {
    return out;
  }
  for (const d of dirs) {
    try {
      const j = path.join(base, d, 'anim.json');
      if (!fs.existsSync(j)) continue;
      const cfg = JSON.parse(fs.readFileSync(j, 'utf8'));
      if (!Array.isArray(cfg.frames) || !cfg.frames.length) continue;
      out[d] = {
        fps: Math.max(4, Math.min(30, Number(cfg.fps) || 12)),
        width: Number(cfg.width) || 0,
        height: Number(cfg.height) || 0,
        loop: !!cfg.loop,
        frames: cfg.frames.map((f) => 'file:///' + path.join(base, d, f).replace(/\\/g, '/'))
      };
    } catch (e) {
      dbg('ANIM-SKIP ' + d + ' ' + (e && e.message));
    }
  }
  animCache = out;
  return out;
}

ipcMain.handle('pet:init', () => {
  const cfg = loadConfig();
  return {
    config: configForRenderer(cfg),
    image: resolveImage(cfg),
    sound: resolveDoneSound(cfg),
    anims: scanAnims(),
    peek: resolvePeek()
  };
});

// 托盘「重新加载素材」时把动画清单也清掉，否则新加的动作看不到
function clearAnimCache() {
  animCache = null;
}

ipcMain.handle('pet:progress', () => progressData());


ipcMain.handle('pet:tap', () => {
  const d = tapProgress();
  setTimeout(checkLevelUp, 900); // 让点击台词先说，升级播报随后
  return d;
});

// 跨天时（0 点）也要刷新：每 30 秒推一次，渲染层自己决定更不更新
setInterval(() => {
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  try {
    win.webContents.send('pet:progress', progressData());
    checkLevelUp(); // 跨天后等级可能涨了，要播报
  } catch (e) {}
}, 30000);

ipcMain.on('pet:hover', (e, hover) => {
  rendererHot = !!hover;
  applyIgnore();
});

ipcMain.on('pet:set-hot-rect', (e, rect) => {
  if (!rect) return;
  hotRect = rect;
  checkHot(); // 区域刚变大（比如信息栏弹出）时立刻重算，否则这一瞬间点不到
  dbg('HOT-RECT', JSON.stringify(rect));
});

/* ── 窗口运动引擎：水平走动 ─────────────────────────────
 * 桌宠的「走动」不是角色在窗口里平移——窗口才几百像素宽，角色在里面挪不出几步。
 * 场景要的是「在桌面上走」，所以位移必须由主进程整体平移窗口。
 *
 * 只有水平位移：竖直方向的跳跃/抛物线已经随形变引擎一起去掉了（用户要求
 * 角色不做形变，动作全部交给序列帧）。所以这里不再有 hop 字段。
 */
const moveState = {
  timer: null,
  last: 0,
  dir: 0,
  speed: 55,
  until: 0,
  walkStart: 0, // 这一趟走路的起点时刻
  walkX0: 0 // 这一趟走路的起点 x
};

function moveStop() {
  if (moveState.timer) clearInterval(moveState.timer);
  moveState.timer = null;
  moveState.dir = 0;
}

function moveArea(b) {
  return screen.getDisplayNearestPoint({
    x: b.x + Math.round(b.width / 2),
    y: b.y + Math.round(b.height / 2)
  }).workArea;
}

function moveTick() {
  if (!win || win.isDestroyed()) return moveStop();
  const wasWalking = moveState.dir !== 0; // 必须在撞界把 dir 归零之前记下来
  const now = Date.now();
  const dt = Math.min(0.1, (now - moveState.last) / 1000); // 掉帧时别一步跨太远
  moveState.last = now;
  const b = win.getBounds();
  const area = moveArea(b);

  let nx = b.x;

  if (moveState.dir && now < moveState.until) {
    // 走成「一步一顿」，不是匀速滑行。
    // 匀速平移看起来就是一张贴纸在滑；每步先蹬地加速、落脚停住换脚，才有走路的重量感。
    const STEP = 18; // 一步迈多远
    const DUTY = 0.72; // 一步里 72% 的时间在迈，剩下 28% 踩实
    const elapsed = (now - moveState.walkStart) / 1000;
    const stepTime = Math.max(0.14, STEP / moveState.speed);
    const idx = Math.floor(elapsed / stepTime);
    const ph = (elapsed % stepTime) / stepTime;
    const p = Math.min(1, ph / DUTY);
    const eased = 1 - (1 - p) * (1 - p); // 先快后慢：起步的蹬地感
    nx = moveState.walkX0 + moveState.dir * (idx + eased) * STEP;
    // 可以贴出屏幕一点，但不许整个走丢
    const minX = area.x - Math.round(b.width * 0.3);
    const maxX = area.x + area.width - Math.round(b.width * 0.7);
    if (nx <= minX) {
      nx = minX;
      moveState.dir = 0;
    }
    if (nx >= maxX) {
      nx = maxX;
      moveState.dir = 0;
    }
  } else if (moveState.dir) {
    moveState.dir = 0;
  }

  const rx = Math.round(nx);
  if (rx !== b.x) {
    // 宽度必须传 winSize（期望值），不能传 b.width。
    // Windows 在移动透明窗口时会重算尺寸，每次偏 1~2px 落在 resize 容差里不被纠正，
    // 30fps 累积几秒就把窗口撑大一圈（实测宽 174 → 214，对话框跟着变宽）。
    // 高度用实际值：它由对话框展开/收起的 pet:resize-window 管，这里多写反而会把它压回去。
    win.setBounds({ x: rx, y: b.y, width: winSize.width, height: b.height });
  }

  if (!moveState.dir) {
    moveStop();
    if (win && !win.isDestroyed()) {
      const [x, y] = win.getPosition();
      saveState({ x, y }); // 只在停稳时存一次，不能每帧写盘
    }
  }

  // 撞到屏幕边被自动停住时渲染层并不知道，会一直播走行帧。
  // 这里补一条通知，让渲染层把帧停掉。
  if (wasWalking && !moveState.dir && win && !win.isDestroyed()) {
    try {
      win.webContents.send('pet:walk-end');
    } catch (e) {}
  }
}

function moveStart() {
  if (!win || win.isDestroyed() || moveState.timer) return;
  moveState.last = Date.now();
  moveState.timer = setInterval(moveTick, 33);
}

ipcMain.on('pet:walk', (e, opt) => {
  if (!win || win.isDestroyed()) return;
  const o = opt || {};
  if (o.stop) {
    moveState.dir = 0;
    return;
  }
  if (dragOrigin) return; // 用户正在拖，自动动作让位
  moveState.dir = Number(o.dir) > 0 ? 1 : -1;
  moveState.speed = Math.max(20, Math.min(200, Number(o.speed) || 55));
  moveState.walkStart = Date.now();
  moveState.walkX0 = win.getBounds().x;
  moveState.until = Date.now() + Math.max(200, Math.min(20000, Number(o.ms) || 1200));
  moveStart();
});

/* ── 贴边吸附 ──────────────────────────────────────────
 * 拖到离屏幕边缘很近时松手自动吸附：角色一半藏到屏幕外，只露出「探头」图；
 * 鼠标移上去探出来，移开再缩回去。
 */
const SNAP_GAP = 70;      // 松手时离边缘多少像素内会吸附
const SNAP_HIDE_PX = 36;  // 吸附后藏到屏幕外的像素数。
                          // 不能按窗口宽的比例算：探头图只占窗口宽度的一小半，
                          // 按 45% 藏会把整张图推出屏幕（踩过）。
let snapSide = null;     // 'left' | 'right' | null
let snapAnim = null;
let snapPeeking = false;

function snapArea() {
  if (!win || win.isDestroyed()) return null;
  const b = win.getBounds();
  return screen.getDisplayNearestPoint({
    x: Math.round(b.x + b.width / 2),
    y: Math.round(b.y + b.height / 2)
  }).workArea;
}

// 吸附状态下窗口应停的 x；hidden=true 是藏起来的位置，false 是探出来的位置
function snapX(side, hidden) {
  if (!win || win.isDestroyed()) return 0;
  const b = win.getBounds();
  const area = snapArea();
  if (!area) return b.x;
  const hide = SNAP_HIDE_PX;
  void b;
  if (side === 'left') return hidden ? area.x - hide : area.x;
  return hidden ? area.x + area.width - winSize.width + hide : area.x + area.width - winSize.width;
}

function animateWinX(target, ms, save) {
  if (!win || win.isDestroyed()) return;
  if (snapAnim) clearInterval(snapAnim);
  const from = win.getBounds().x;
  const dist = target - from;
  if (!dist) return;
  if (moveState.timer) moveStop(); // 自动走动让位
  const dur = Math.max(80, ms || 180);
  const t0 = Date.now();
  snapAnim = setInterval(() => {
    if (!win || win.isDestroyed()) {
      clearInterval(snapAnim);
      snapAnim = null;
      return;
    }
    const k = Math.min(1, (Date.now() - t0) / dur);
    const ease = 1 - Math.pow(1 - k, 3);
    const cur = win.getBounds();
    // 必须每次把「期望尺寸」钉死写回，不能只移动、也不能回读当前尺寸。
    // Windows 移动透明窗口时会顺手重算尺寸，不覆写就会一轮涨几像素（实测 250→272 / 330→358），
    // 回读当前尺寸则等于把漂移值当新基准，涨得更快（330→570）。
    win.setBounds(
      { x: Math.round(from + dist * ease), y: cur.y, width: winSize.width, height: winSize.height },
      false
    );
    if (k >= 1) {
      clearInterval(snapAnim);
      snapAnim = null;
      if (save !== false) {
        const [fx, fy] = win.getPosition();
        saveState({ x: fx, y: fy });
      }
    }
  }, 16);
}

function snapTo(side) {
  if (!win || win.isDestroyed()) return;
  snapSide = side;
  snapPeeking = false;
  animateWinX(snapX(side, true), 220, false); // 吸附位置不写进状态文件，重启后要保持完整可见
  dbg('SNAP', side);
  try { win.webContents.send('pet:snap', { side }); } catch (e) {}
}

function unsnap(silent, keepPos) {
  if (!win || !snapSide) return;
  const side = snapSide;
  snapSide = null;
  snapPeeking = false;
  if (snapAnim) {
    clearInterval(snapAnim);
    snapAnim = null;
  }
  if (!keepPos) animateWinX(snapX(side, false), 220, true);
  dbg('UNSNAP', side);
  // silent 只表示「不移动窗口」，换图的通知必须发 —— 否则拖走以后还挂着探头图
  try { win.webContents.send('pet:snap', { side: null }); } catch (e) {}
}

function maybeSnap() {
  if (!win || win.isDestroyed() || snapSide) return;
  const b = win.getBounds();
  const area = snapArea();
  if (!area) return;
  const left = b.x - area.x;
  const right = area.x + area.width - (b.x + b.width);
  if (left <= SNAP_GAP && left <= right) snapTo('left');
  else if (right <= SNAP_GAP) snapTo('right');
}

ipcMain.on('pet:drag-begin', () => {
  if (win) {
    moveState.dir = 0;
    moveState.dir = 0; // 上手了，自动动作立刻停
    // 一上手就取消吸附：只清状态、不动窗口。
    // 动窗口会触发一段 200ms 动画，动画在拖动过程中还在跑，会把手指拖出来的位置抢回去。
    if (snapSide) unsnap(true, true);
    dragOrigin = win.getPosition();
    dbg('DRAG-BEGIN', JSON.stringify(win.getBounds()));
  }
});

ipcMain.on('pet:drag-move', (e, delta) => {
  if (!win || !dragOrigin) return;
  dbg('MOVE', delta.dx, delta.dy, JSON.stringify(dragOrigin));
  // 同时指定尺寸，防止系统在移动过程中改窗口大小
  win.setBounds({
    x: Math.round(dragOrigin[0] + delta.dx),
    y: Math.round(dragOrigin[1] + delta.dy),
    width: winSize.width,
    height: winSize.height
  });
});

ipcMain.on('pet:drag-end', (event, moved) => {
  if (win) {
    dragOrigin = null;
    dbg('DRAG-END', JSON.stringify(win.getBounds()));
    const [x, y] = win.getPosition();
    saveState({ x, y });
    // 只有真的拖动过才吸附：单纯点一下宠物（没移动）不该把它吸到边上
    if (moved !== false) maybeSnap();
  }
});

// 吸附状态下鼠标进出：探出去 / 缩回来
ipcMain.on('pet:peek', (event, show) => {
  if (!win || !snapSide) return;
  const want = !!show;
  if (snapPeeking === want) return;
  snapPeeking = want;
  animateWinX(snapX(snapSide, !want), 180, false);
});

ipcMain.on('pet:contextmenu', () => {
  if (!win) return;
  let menu;
  try {
    menu = buildContextMenu();
  } catch (e) {
    dbg('MENU-ERR', e && e.message);
    return;
  }
  menuOpen = true;
  menu.on('menu-will-close', () => {
    menuOpen = false;
  });
  dbg('MENU-POPUP', JSON.stringify(win.getBounds()));
  menu.popup({ window: win });
});

ipcMain.on('pet:quit', () => app.quit());

ipcMain.on('pet:reset-position', () => resetPosition());

  // 聊天对话框：先看是不是清单里的脚本触发词（如"跑一下示例脚本"），不是再交给 agent
  ipcMain.handle('chat:send', async (e, text) => {
    const t = String(text == null ? '' : text).slice(0, 2000);

    /* ⓪ 上一句是「要关掉这 N 个吗？」→ 这句先当回答处理（聊天是唯一的确认渠道）
     *   capabilities.answerPending 返回 null 说明这句不是在回答，照常往下走。 */
    try {
      const ans = await capabilities.answerPending(t);
      if (ans) {
        dbg('CHAT-CLOSE-ANSWER', JSON.stringify(t.slice(0, 20)), '->', JSON.stringify(ans.text.slice(0, 40)));
        return { text: ans.text };
      }
    } catch (err) {
      dbg('CHAT-CLOSE-ANSWER-ERR', String((err && err.message) || err));
    }

    const reg = scriptMgr.loadRegistry(ROOT);
    const hit = scriptMgr.match(t, reg);
    if (hit) {
      const r = await scriptMgr.runEntry(ROOT, hit, { dbg });
      let reply = scriptMgr.replyText(hit);
      if (!r.ok) reply = `老师，「${hit.name}」没跑起来：${r.reason || '未知原因'}`;
      else if (r.out) reply += '\n' + r.out.slice(0, 500);
      dbg('CHAT-SCRIPT', hit.id + ' ' + JSON.stringify(r).slice(0, 120));
      return { text: reply };
    }
    const ctx = buildChatCtx();
    try {
      const reply = await agent.handleMessage(t, ctx);
      // ★ 本轮刚发出关闭询问时，清单原文一定要出现在聊天里：
      //   手机上只看得见聊天消息，模型自己转述会漏掉 PID、也可能说得含糊。
      const ask = capabilities.pendingAsk();
      let out = String((reply && reply.text) || '');
      if (ask && out.indexOf(ask) < 0) out = out ? out + '\n\n' + ask : ask;
      dbg('CHAT-SEND', JSON.stringify(t.slice(0, 40)), '->', JSON.stringify(out.slice(0, 60)));
      return { text: out };
    } catch (err) {
      dbg('CHAT-ERR', String((err && err.message) || err));
      return { text: '', error: String((err && err.message) || err) };
    }
  });

/* ── AI 设置：读写配置 + 测试连接 ──────────────────────
   配置只有一个落点：pet.config.json 的 llm 段。
   不学 codeloom 用 .env —— 那个项目是服务器，环境变量是它的正确形态；
   桌面宠物要的是"用户点了菜单就能改"，配置必须能被普通 JSON 编辑器看懂。
   ──────────────────────────────────────────────────── */

ipcMain.handle('llm:get-config', () => {
  const all = loadConfig() || {};
  const c = all.llm || {};
  return {
    enabled: c.enabled !== false,
    apiKey: c.apiKey || '',
    baseUrl: c.baseUrl || DEFAULT_CONFIG.llm.baseUrl,
    model: c.model || DEFAULT_CONFIG.llm.model,
    thinking: !!c.thinking,
    maxTokens: c.maxTokens || DEFAULT_CONFIG.llm.maxTokens,
    // 联网搜索（陪伴模式用它查天气/新闻）；界面上给个开关，关掉后模型连工具都看不见
    searchEnabled: !(all.search && all.search.enabled === false),
    // 界面只用来显示"已配置：sk-****abcd"，不参与编辑
    maskedKey: llm.maskKey(c.apiKey)
  };
});

ipcMain.handle('llm:save-config', (e, input) => {
  try {
    const cfg = loadConfig();
    const src = input || {};
    const next = {
      enabled: src.enabled !== false,
      apiKey: String(src.apiKey || '').trim(),
      baseUrl: llm.normalizeBaseUrl(src.baseUrl),
      model: String(src.model || '').trim() || DEFAULT_CONFIG.llm.model,
      thinking: !!src.thinking,
      maxTokens: Math.max(64, Math.min(4000, Number(src.maxTokens) || DEFAULT_CONFIG.llm.maxTokens))
    };
    cfg.llm = next;
    // 搜索开关是独立的一段（search），但它跟 AI 设置一起改，用户不必去翻 JSON
    if (src.searchEnabled !== undefined) {
      cfg.search = Object.assign({}, cfg.search || {}, { enabled: !!src.searchEnabled });
    }
    saveConfig(cfg);

    // 换了端点或模型，旧的上下文可能对不上（尤其换了模型），历史直接清掉更安全
    try {
      agent.resetHistory({ root: ROOT });
    } catch (err) {}

    dbg('LLM-SAVED', `model=${next.model} base=${next.baseUrl} key=${llm.maskKey(next.apiKey)} maxTokens=${next.maxTokens}`);
    rebuildTrayMenu();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('llm:test', async (e, input) => {
  try {
    const src = input || {};
    const client = llm.buildClient({
      apiKey: String(src.apiKey || '').trim(),
      baseUrl: src.baseUrl,
      model: src.model,
      thinking: false, // 测试不关心思考模式，关掉更快更省
      timeoutMs: 20000,
      maxRetries: 0, // 测试按钮要的是"立刻告诉我行不行"，不是重试三次
      // 自定义单价也要带上：这次测试是真花钱的，"今日花费"里该按用户的价算
      prices: ((loadConfig() || {}).llm || {}).prices
    });
    const t0 = Date.now();
    const r = await client.chat({
      messages: [
        { role: 'system', content: '你只需要回答两个字：收到' },
        { role: 'user', content: '在吗' }
      ],
      maxTokens: 16,
      temperature: 0
    });
    const ms = Date.now() - t0;
    const said = String(r.text || '').replace(/\s+/g, ' ').slice(0, 20) || '(空回复)';
    return { ok: true, detail: `${r.model} 响应正常，${ms} ms，回复「${said}」` };
  } catch (err) {
    dbg('LLM-TEST-FAIL', String((err && err.kind) || '') + ' ' + String((err && err.message) || err));
    return { ok: false, error: llm.humanMessage(err) };
  }
});

/* 查余额。用**表单里的当前值**而不是已保存的配置 ——
   用户换了个 key 想先看看能不能用，不该逼他先保存。
   input 里没给的字段才回退到已保存配置。 */
ipcMain.handle('llm:balance', async (e, input) => {
  try {
    const saved = (loadConfig() || {}).llm || {};
    const src = input || {};
    const r = await llm.queryBalance({
      apiKey: src.apiKey !== undefined ? src.apiKey : saved.apiKey,
      baseUrl: src.baseUrl !== undefined ? src.baseUrl : saved.baseUrl
    });
    dbg('LLM-BALANCE', r.ok
      ? `${r.provider} ${(r.items || []).map((i) => i.currency + ' ' + i.total).join(' / ')}`
      : `fail unsupported=${!!r.unsupported} ${r.error}`);
    return r;
  } catch (err) {
    return { ok: false, providerName: '', items: [], error: String((err && err.message) || err) };
  }
});

/* 今日花费。读的是本机记账文件（.pet-usage.json），不联网、瞬时返回 ——
   所以这里没有"查询中"状态，设置页打开时就该直接看到数。
   单价用已保存配置里的 llm.prices（用户手填的优先），否则用默认表。 */
ipcMain.handle('llm:usage', () => {
  try {
    const cfg = (loadConfig() || {}).llm || {};
    const u = usage.today(cfg);
    if (u && u.ok) dbg('LLM-USAGE', `calls=${u.calls} tokens=${u.totalTokens} cost=${u.cost}`);
    return u;
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

/* ── 权限模式：管理员 / 普通 ──────────────────────────
   宠物本身不需要管理员权限。只有"替老师去点一个要求提权的程序"才需要：
   Windows 的 UIPI 会把普通进程发往管理员窗口的鼠标消息**静默丢掉**，
   于是出现"说打开了、也点了，但毫无反应"。
   所以这里提供两种模式，切换方式只能是"杀掉自己、用另一个权限重新启动" ——
   进程的令牌在创建时就定死了，没法中途改。
   ──────────────────────────────────────────────────── */

let elevationCache = null;

/** 当前进程是不是管理员。检测要走一次 PowerShell（约 200ms），结果在进程内不会变，所以只算一次。 */
function elevation() {
  if (elevationCache) return elevationCache;
  try {
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[bool](([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))"
      ],
      { windowsHide: true, timeout: 8000, encoding: 'utf8' }
    );
    const out = String((r && r.stdout) || '').trim().toLowerCase();
    if (out === 'true' || out === 'false') {
      elevationCache = { admin: out === 'true', known: true };
    } else {
      // 拿不到结果就别缓存：下次打开设置窗口再试一次，别把"不知道"当成"普通权限"
      return { admin: false, known: false };
    }
  } catch (e) {
    dbg('PRIV-DETECT-ERR', String((e && e.message) || e));
    return { admin: false, known: false };
  }
  return elevationCache;
}

/**
 * 换个权限重新启动宠物。
 * @param {'admin'|'normal'} mode
 */
function relaunchWithPrivilege(mode) {
  const script = path.join(ROOT, 'tools', 'start-pet.ps1');
  if (!fs.existsSync(script)) {
    return { ok: false, error: '找不到 tools/start-pet.ps1，没法自动重启。请先退出，再双击 Start-Pet.bat。' };
  }

  const now = elevation();
  if (!now.known) {
    // 判断不出来时不要假装切换：宁可让老师手动来一次，也别把权限搞成猜的
    return { ok: false, error: '读不到当前权限（PowerShell 没返回结果），没法安全切换。' };
  }
  if (mode === 'admin' && now.admin) return { ok: false, error: '现在已经是管理员模式了。' };
  if (mode === 'normal' && !now.admin) return { ok: false, error: '现在本来就是普通权限。' };

  /* ★ 这一步会让 start-pet.ps1 用 -Force 把**当前进程自己**杀掉，
     所以必须先把结果送回界面，再延迟动手 —— 否则界面只会看到"调用失败"。
     400ms 足够 IPC 往返 + 渲染层把提示画出来。 */
  setTimeout(() => {
    try {
      if (mode === 'normal') {
        /* 降权没法直接做：管理员进程启动的任何子进程都还是管理员（令牌会继承）。
           只能借 explorer.exe —— 它是登录时以普通权限跑起来的 shell，
           由它来拉起脚本，脚本再拉起宠物，权限就是普通的。
           这不是"技巧"，是 Windows 上唯一不动注册表/计划任务的降权办法。 */
        const bat = path.join(ROOT, 'tools', 'start-normal.bat');
        if (!fs.existsSync(bat)) {
          dbg('PRIV-SWITCH-ERR', 'start-normal.bat 不存在');
          return;
        }
        spawn('explorer.exe', [bat], { detached: true, stdio: 'ignore' }).unref();
      } else {
        // 提权：start-pet.ps1 内部用 Start-Process -Verb RunAs，会弹一次 UAC
        spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Force'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        }).unref();
      }
      dbg('PRIV-SWITCH', mode);
    } catch (err) {
      dbg('PRIV-SWITCH-ERR', String((err && err.message) || err));
    }
  }, 400);

  return { ok: true, mode };
}

/** 菜单里的入口：失败（比如已经是管理员了）就用对话框说一句，不要静默什么都不发生 */
function switchPrivilegeFromMenu(mode) {
  const r = relaunchWithPrivilege(mode);
  if (!r.ok) {
    dialog
      .showMessageBox({
        type: 'info',
        title: '权限模式',
        message: r.error || '切换失败',
        buttons: ['知道了']
      })
      .catch(() => {});
  }
}

ipcMain.handle('pet:privilege', () => Object.assign({ ok: true }, elevation()));ipcMain.handle('pet:privilege-switch', (e, mode) => {
  const m = mode === 'admin' ? 'admin' : mode === 'normal' ? 'normal' : '';
  if (!m) return { ok: false, error: '未知的权限模式：' + String(mode) };
  return relaunchWithPrivilege(m);
});

ipcMain.on('settings:close', () => {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close();
});

/* ── 程序白名单：从文件对话框加一个进来 ───────────────
   名字和 key 自动从文件名推：`uu_launcher.exe` → key=uu、name=uu。
   用户真想改名，右键菜单里有「打开配置文件」可以手改。
   ──────────────────────────────────────────────────── */

const APP_STEM_NOISE = /[-_\s]*(launcher|launch|start|main|setup|x64|x86|64|32)$/i;

function guessAppMeta(file, apps) {
  const base = path.basename(file, path.extname(file));
  const cleaned = base.replace(APP_STEM_NOISE, '').replace(/[-_\s]+/g, '-').replace(/^-|-$/g, '') || base;
  let key = cleaned.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!key) key = 'app';
  if (/^[0-9]/.test(key)) key = 'a' + key;

  const used = new Set((apps || []).map((a) => a.key));
  let final = key;
  let n = 2;
  while (used.has(final)) final = key + n++;

  const name = cleaned.replace(/[-_]+/g, ' ').trim() || base;
  // words 供本地快速通道用（不走模型就能开），所以把中文名和 key 都塞进去
  const words = Array.from(new Set([name.toLowerCase(), final].filter(Boolean)));
  return { key: final, name, exe: file, words };
}

/* ── 预设对话：读 / 存 ───────────────────────────────── */
ipcMain.handle('apps:pick', async () => {
  try {
    const parent = presetsWin && !presetsWin.isDestroyed()
      ? presetsWin
      : (win && !win.isDestroyed() ? win : undefined);
    const r = await dialog.showOpenDialog(parent, {
      title: '选一个要加进白名单的程序',
      buttonLabel: '添加',
      filters: [{ name: '可执行程序', extensions: ['exe'] }],
      properties: ['openFile']
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };

    const file = r.filePaths[0];
    const apps = normalizeApps(loadConfig().apps);
    // 同一个 exe 已经在表里就别重复加（否则下拉里会出现两条一模一样的）
    const same = apps.find((a) => a.exe && path.isAbsolute(a.exe) && path.resolve(a.exe) === path.resolve(file));
    if (same) return { ok: true, app: same, duplicate: true };

    const meta = guessAppMeta(file, apps);
    const chk = resolveExe(meta.exe);
    if (chk.error) return { ok: false, error: chk.error };
    dbg('APP-PICK', `${meta.key} <- ${file}`);
    return { ok: true, app: meta };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('presets:get', () => {
  const cfg = loadConfig();
  const reg = scriptMgr.loadRegistry(ROOT);
  return {
    presets: agent.normalizePresets(cfg.presets),
    apps: normalizeApps(cfg.apps),
    scripts: reg.scripts.map((s) => ({ id: s.id, name: s.name, triggers: s.triggers })),
    configPath: CONFIG_PATH
  };
});

ipcMain.handle('presets:save', (e, payload) => {
  try {
    // 兼容两种入参：老版本传数组，新版本传 { presets, apps }
    const isArray = Array.isArray(payload);
    const list = isArray ? payload : (payload && payload.presets);
    if (!Array.isArray(list)) return { ok: false, error: '预设必须是一个数组' };

    const cfg = loadConfig();
    const presets = agent.normalizePresets(list);
    // ★ 如实告诉用户"丢了几条"：normalizePresets 会扔掉没触发词/没目标的，
    //   如果悄悄丢，用户会以为保存成功但菜单里没出现，很难查。
    const dropped = list.length - presets.length;
    cfg.presets = presets;

    // 程序表：只有前端明确带上来了才覆盖（防止某个界面加载失败把整张表清空）
    let appInfo = null;
    const appsIn = isArray ? null : (payload && payload.apps);
    if (Array.isArray(appsIn) && appsIn.length) {
      const kept = [];
      const rejected = [];
      const seen = new Set();
      for (const a of appsIn) {
        if (!a || !a.key) continue;
        const key = String(a.key);
        if (seen.has(key)) continue;
        // ★ 存盘前再跑一次安全校验：配置有可能被手改坏，坏条目不能进白名单
        const chk = resolveExe(a.exe);
        if (chk.error) {
          rejected.push(`${a.name || key}：${chk.error}`);
          continue;
        }
        seen.add(key);
        kept.push({
          key,
          name: String(a.name || key),
          exe: String(a.exe),
          words: (Array.isArray(a.words) ? a.words : []).map(String).filter(Boolean)
        });
      }
      if (kept.length) cfg.apps = kept;
      appInfo = { count: kept.length, rejected };
    }

    // 预设指向的程序如果被删掉了，提前告诉他，否则运行时才发现"点不动"
    const appKeys = new Set((cfg.apps || normalizeApps(cfg.apps)).map((a) => a.key));
    const orphan = presets
      .filter((p) => p.kind === 'app' && !appKeys.has(p.target))
      .map((p) => p.triggers[0] || p.id);

    saveConfig(cfg);
    rebuildTrayMenu();
    dbg('PRESETS-SAVED', `presets=${presets.length} dropped=${dropped} apps=${appInfo ? appInfo.count : 'unchanged'}`);
    return { ok: true, count: presets.length, dropped, apps: appInfo, orphan };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.on('presets:close', () => {
  if (presetsWin && !presetsWin.isDestroyed()) presetsWin.close();
});

function safeProgress() {
  try {
    return progressData();
  } catch (e) {
    return {};
  }
}

// 对话框展开 / 收起时按内容高度改窗口：顶部锚点不动，只向下长
// 底部越出工作区时（宠物贴在屏幕底边）才把窗口整体上移，免得对话框被屏幕/任务栏裁掉
// 气泡变长时渲染层会把「头顶要留多高」一并传上来（pad），此时窗口整体上移同样的量，
// 角色在屏幕上的位置保持不变 —— 否则长台词一出现，角色会被顶下去或者被气泡盖住。
let lastChatResizeAt = 0;
let chatShift = 0; // 因底部越界被顶上去的量，收起时归还
let lastBubblePad = 64; // 与 style.css 里 #stage 的 padding-top 初始值一致
ipcMain.on('pet:resize-window', (e, h, pad) => {
  if (!win || win.isDestroyed()) return;
  // 渲染层报上来的是 CSS 像素；开了 zoomFactor（scale≠1）后要换算成窗口 DIP
  const z = win.webContents.getZoomFactor() || 1;
  const next = Math.max(80, Math.min(Math.round(1200 * z), Math.round((Number(h) || 0) * z)));
  if (!next) return;
  // 防抖：300ms 内不重复改，避免测量抖动让窗口反复涨
  if (Date.now() - lastChatResizeAt < 300) return;
  const b = win.getBounds();
  if (Math.abs(b.height - next) <= 2) return;
  lastChatResizeAt = Date.now();
  winSize = { width: winSize.width, height: next };

  // 气泡占的空间变了多少，窗口就反向位移多少，保证角色屏幕位置不动
  const nextPad = Number(pad) > 0 ? Math.min(Math.round(260 * z), Math.round(Number(pad) * z)) : lastBubblePad;
  const deltaPad = nextPad - lastBubblePad;
  lastBubblePad = nextPad;

  const area = screen.getDisplayNearestPoint({ x: b.x, y: b.y }).workArea;
  const maxY = area.y + area.height - next;
  let y = b.y - deltaPad;
  const natural = y; // 没被顶上去时的理想位置，用来算 chatShift

  if (y > maxY) {
    y = Math.max(area.y, maxY);
    chatShift = natural - y;
  } else if (chatShift > 0) {
    // 之前被顶上去过，现在有空间了把位置还回去
    y = Math.min(natural + chatShift, maxY);
    chatShift = 0;
  }
  if (y < area.y) y = area.y;

  win.setBounds({ x: b.x, y, width: b.width, height: next });
  dbg(
    'WINDOW-RESIZE',
    `${b.height} -> ${next}` +
      (deltaPad ? ` pad ${lastBubblePad - deltaPad} -> ${lastBubblePad}` : '') +
      (y !== b.y ? ` y ${b.y} -> ${y}` : '')
  );
});

// ------- App lifecycle -------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    dbg('APP-EVENT second-instance');
    lifeLog('SECOND-INSTANCE', '又启动了一次，本次实例让位');
    if (win) {
      win.show();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    const cfg = loadConfig();
    lifeLog('START', `pid=${process.pid} electron=${process.versions.electron}`);
    // 本机程序索引：先挂上盘里的缓存（没有就稍后后台扫，别堵住启动）
    programs.init(ROOT);
    setTimeout(() => {
      programs
        .ensure({ root: ROOT })
        .then((r) => dbg('PROGRAMS', JSON.stringify(r).slice(0, 160)))
        .catch((e) => dbg('PROGRAMS-ERR', String((e && e.message) || e)));
    }, 4000);
    // 配置与系统里的实际状态对齐（配置为唯一事实来源）
    if (typeof cfg.autoStart === 'boolean' && cfg.autoStart !== isAutoStart()) {
      applyAutoStart(cfg.autoStart);
    }
    createWindow();
    createTray();
    startNotifyServer();
    if (cfg.hideOnFullscreen) startFullscreenWatch();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    dbg('APP-EVENT window-all-closed');
    lifeLog('WINDOW-ALL-CLOSED', '窗口被关掉了');
    app.quit();
  });
  app.on('before-quit', () => {
    dbg('APP-EVENT before-quit');
    lifeLog('BEFORE-QUIT', '进程主动退出（托盘退出 / 菜单退出 / 系统关机）');
    stopFullscreenWatch();
    stopNotifyServer();
    // 记账是 400ms 防抖写的，退出前把最后一点补进去（见 usage.js 的说明）
    try {
      usage.flush();
    } catch (e) {}
  });
  app.on('render-process-gone', (e, details) => {
    dbg('APP-EVENT render-process-gone ' + JSON.stringify(details));
    lifeLog('RENDER-GONE', JSON.stringify(details));
  });
  app.on('child-process-gone', (e, details) => {
    dbg('APP-EVENT child-process-gone ' + JSON.stringify(details));
    lifeLog('CHILD-GONE', `${details.type} ${details.reason}`);
  });
}
