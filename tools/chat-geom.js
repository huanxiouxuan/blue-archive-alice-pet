// 开发辅助：用真实 renderer/preload 在离屏窗口里复现聊天框的开关，
// 量出关闭/展开两种状态的布局与窗口高度请求，并截图对比
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

ipcMain.handle('pet:init', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'pet.config.json'), 'utf8'));
  const dir = path.join(ROOT, 'assets');
  const names = ['pet.png', 'pet.gif', 'pet.webp', 'pet.jpg', 'pet-placeholder.svg'];
  let file = path.join(dir, 'pet-placeholder.svg');
  for (const n of names) if (fs.existsSync(path.join(dir, n))) { file = path.join(dir, n); break; }
  return { config: cfg, image: { url: 'file:///' + file.replace(/\\/g, '/') } };
});
ipcMain.handle('pet:progress', () => ({}));
ipcMain.handle('pet:tap', () => ({}));
['pet:hover', 'pet:drag-begin', 'pet:drag-move', 'pet:drag-end', 'pet:contextmenu', 'pet:quit'].forEach((ch) =>
  ipcMain.on(ch, () => {})
);

// 复刻主进程的改尺寸逻辑（含 300ms 防抖），并打印每次请求
let lastResizeAt = 0;
const resizeLog = [];
ipcMain.on('pet:resize-window', (e, h) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win || win.isDestroyed()) return;
  const next = Math.max(80, Math.min(1200, Math.round(Number(h) || 0)));
  const rec = { ask: next, at: Date.now() % 100000 };
  if (Date.now() - lastResizeAt < 300) {
    rec.result = 'debounced';
    resizeLog.push(rec);
    return;
  }
  const b = win.getBounds();
  if (Math.abs(b.height - next) <= 2) {
    rec.result = 'nochange(' + b.height + ')';
    resizeLog.push(rec);
    return;
  }
  lastResizeAt = Date.now();
  win.setBounds({ x: b.x, y: b.y, width: b.width, height: next });
  rec.result = 'applied ' + b.height + '->' + next;
  resizeLog.push(rec);
});

const measure = (win, label) =>
  win.webContents.executeJavaScript(`(() => {
    const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right), w: Math.round(b.width), h: Math.round(b.height) }; };
    return JSON.stringify({
      label: ${JSON.stringify(label)},
      inner: [window.innerWidth, window.innerHeight],
      dpr: window.devicePixelRatio,
      pet: r('pet'), handle: r('chat-handle'), chat: r('chat'), panel: r('panel'),
      chatHidden: document.getElementById('chat').classList.contains('hidden'),
      panelShow: document.getElementById('panel').classList.contains('show'),
      dockBottom: Math.round(document.getElementById('dock').getBoundingClientRect().bottom)
    });
  })()`);

app.whenReady().then(async () => {
  // 与真实窗口一致的尺寸（实测 236x299 DIP）
  const win = new BrowserWindow({
    width: 236,
    height: 299,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      offscreen: true
    }
  });
  await win.loadFile(path.join(ROOT, 'src', 'index.html'));
  await sleep(2500);

  console.log('CLOSED  ', await measure(win, 'closed'));

  // 模拟主进程通知"进入停靠区" → 渲染层应展开
  win.webContents.send('pet:hover-region', true);
  await sleep(1200);
  console.log('OPEN    ', await measure(win, 'open'));
  const openShot = await win.capturePage();
  fs.writeFileSync(path.join(ROOT, '.chat-geom-open.png'), openShot.toPNG());

  // 模拟"离开停靠区" → 600ms 后应收起
  win.webContents.send('pet:hover-region', false);
  await sleep(1200);
  console.log('AGAIN   ', await measure(win, 'closed2'));
  const closedShot = await win.capturePage();
  fs.writeFileSync(path.join(ROOT, '.chat-geom-closed.png'), closedShot.toPNG());

  console.log('RESIZES ', JSON.stringify(resizeLog));

  // 气泡适配测试：台词再长也不许压到角色头顶
  const lines = [
    '报告，作业已经交上去了！',
    '校园网登录成功！爱丽丝已经帮老师连上啦。',
    '老师，请把今天的日常安排告诉我吧！一整天都要躺着无所事事吗……？诶，爱丽丝也要这么做吗？'
  ];
  for (const t of lines) {
    const r = await win.webContents.executeJavaScript(`(() => {
      say(${JSON.stringify(t)}, 3600000);
      const b = document.getElementById('bubble').getBoundingClientRect();
      const p = document.getElementById('pet').getBoundingClientRect();
      return JSON.stringify({
        字数: ${t.length},
        气泡底: Math.round(b.bottom),
        角色顶: Math.round(p.top),
        重叠: Math.round(b.bottom - p.top),
        字号: document.getElementById('bubble').style.fontSize || '12(默认)'
      });
    })()`);
    console.log('BUBBLE ', r);
  }
  const bubbleShot = await win.capturePage();
  fs.writeFileSync(path.join(ROOT, '.chat-geom-bubble.png'), bubbleShot.toPNG());

  app.quit();
});
