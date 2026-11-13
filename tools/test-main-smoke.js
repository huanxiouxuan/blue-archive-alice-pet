/* 主进程冒烟测试：用假的 electron 模块把 main.js 完整加载一遍。
 *
 * 目的（真机上不容易做的三件事）：
 *   1. main.js 顶层有没有 require 报错 / 语法问题 —— 有的话真机会「启动即消失」，
 *      而且什么都不打印（Electron 打包后没控制台）
 *   2. 托盘 / 右键菜单模板能不能构建出来，"AI 设置…" 在不在里面
 *   3. llm:* 那几个 IPC 有没有真的注册上
 *
 * 跑法：node tools/test-main-smoke.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');

/* ── 假的 electron ───────────────────────────────── */

const captured = { trayMenus: [], contexts: [], handlers: new Map(), listeners: [] };

class FakeWebContents {
  constructor() { this._once = {}; }
  on() {}
  once(evt, fn) { this._once[evt] = fn; }
  send() {}
  setWindowOpenHandler() {}
}

class FakeBrowserWindow {
  constructor(opts) {
    this.opts = opts || {};
    this.webContents = new FakeWebContents();
    this._bounds = { x: 0, y: 0, width: this.opts.width || 200, height: this.opts.height || 300 };
    this._destroyed = false;
    this._visible = true;
  }
  on() {}
  once() {}
  loadFile() {}
  loadURL() {}
  show() { this._visible = true; }
  hide() { this._visible = false; }
  focus() {}
  isDestroyed() { return this._destroyed; }
  isVisible() { return this._visible; }
  setAlwaysOnTop() {}
  setIgnoreMouseEvents() {}
  setMenuBarVisibility() {}
  setBounds(b) { this._bounds = Object.assign(this._bounds, b); }
  getBounds() { return Object.assign({}, this._bounds); }
  getSize() { return [this._bounds.width, this._bounds.height]; }
  setSize(w, h) { this._bounds.width = w; this._bounds.height = h; }
  getPosition() { return [this._bounds.x, this._bounds.y]; }
  setPosition(x, y) { this._bounds.x = x; this._bounds.y = y; }
  setResizable() {}
  static getAllWindows() { return []; }
}

class FakeTray {
  constructor() { this._menu = null; }
  setToolTip() {}
  on() {}
  setContextMenu(menu) { captured.trayMenus.push(menu); }
  destroy() {}
}

const fakeElectron = {
  app: {
    whenReady: () => Promise.resolve(),
    on: (evt, fn) => captured.listeners.push(evt),
    once: () => {},
    quit: () => {},
    exit: () => {},
    requestSingleInstanceLock: () => true,
    releaseSingleInstanceLock: () => {},
    getPath: () => require('os').tmpdir(),
    getAppPath: () => ROOT,
    getVersion: () => '1.0.0',
    isPackaged: false,
    setName: () => {},
    setAppUserModelId: () => {},
    commandLine: { appendSwitch: () => {} },
    disableHardwareAcceleration: () => {}
  },
  BrowserWindow: FakeBrowserWindow,
  ipcMain: {
    handle: (ch, fn) => captured.handlers.set(ch, fn),
    on: (ch, fn) => captured.handlers.set('on:' + ch, fn),
    removeHandler: () => {}
  },
  Menu: {
    buildFromTemplate: (t) => ({ template: t }),
    setApplicationMenu: () => {},
    getApplicationMenu: () => null
  },
  Tray: FakeTray,
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true, resize: () => ({ isEmpty: () => true }) }),
    createFromDataURL: () => ({ isEmpty: () => true }),
    createEmpty: () => ({ isEmpty: () => true })
  },
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
    on: () => {}
  },
  shell: { openPath: async () => '', openExternal: async () => true, showItemInFolder: () => {} },
  dialog: { showMessageBox: async () => ({ response: 0 }), showErrorBox: () => {} },
  Notification: class { constructor() {} show() {} on() {} }
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return origLoad.apply(this, arguments);
};

/* ── 加载 main.js ───────────────────────────────── */

let failed = false;
try {
  require(path.join(ROOT, 'src', 'main.js'));
} catch (e) {
  failed = true;
  console.log('❌ main.js 加载失败：', (e && e.stack) || e);
}

function flatten(template, depth, out) {
  const pad = '  '.repeat(depth);
  for (const it of template || []) {
    if (!it) continue;
    if (it.type === 'separator') { out.push(pad + '-----'); continue; }
    const mark = it.type === 'checkbox' ? (it.checked ? '[x] ' : '[ ] ')
      : it.type === 'radio' ? (it.checked ? '(o) ' : '( ) ') : '';
    const line = pad + mark + (it.label || '(无标签)');
    out.push(line);
    if (Array.isArray(it.submenu)) flatten(it.submenu, depth + 1, out);
  }
}

setImmediate(() => {
  console.log('');
  if (failed) process.exit(1);

  console.log('已注册的 IPC 通道：');
  const keys = Array.from(captured.handlers.keys()).sort();
  for (const k of keys) {
    if (/^(llm|presets|settings|companion|apps|chat):/.test(k.replace(/^on:/, ''))) console.log('  · ' + k);
  }

  // 前三个是 invoke/handle（渲染进程要回值），settings:close / presets:close 是 send/on（不需要回值），
  // 所以查表时要用 'on:' 前缀 —— 这不是缺陷，是两种 IPC 形态本来就不同。
  const wanted = [
    'llm:get-config', 'llm:save-config', 'llm:test', 'on:settings:close',
    'presets:get', 'presets:save', 'on:presets:close', 'apps:pick'
  ];
  const missing = wanted.filter((w) => !captured.handlers.has(w));
  console.log('');
  console.log('AI 相关通道齐全：', missing.length === 0 ? '是' : '缺 ' + missing.join(', '));

  // 托盘菜单是 rebuildTrayMenu 构建的，右键菜单结构相同（共用 settingsMenuTemplate）
  const menus = captured.trayMenus;
  console.log('捕获到的菜单模板数：', menus.length);
  if (menus.length) {
    const lines = [];
    flatten(menus[menus.length - 1].template || menus[menus.length - 1], 0, lines);
    console.log('\n托盘/右键菜单结构：');
    console.log(lines.map((l) => '  ' + l).join('\n'));
    const hasAI = lines.some((l) => l.includes('AI 设置'));
    console.log('\n菜单里有「AI 设置…」：', hasAI ? '是' : '否');
    if (!hasAI) failed = true;
  } else {
    console.log('⚠ 没捕获到菜单（createTray 可能没走到）');
    failed = true;
  }

  if (missing.length) failed = true;
  console.log('\n结果：', failed ? '有问题' : '通过');
  process.exit(failed ? 1 : 0);
});
