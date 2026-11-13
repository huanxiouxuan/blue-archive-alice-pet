// 开发辅助：把聊天对话框展开后的样子截一张图，用于无人工确认时检查渲染效果
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');

let win = null;

ipcMain.handle('pet:init', () => ({
  config: { lines: [], doneLines: [], chat: { greeting: '老师，随时可以找爱丽丝聊天哦～' } },
  image: { url: '', file: '' },
  sound: { url: '', file: '' }
}));
ipcMain.handle('pet:progress', () => ({
  level: 3,
  levelInto: 1,
  levelNeed: 4,
  affection: 2,
  affectionInto: 2,
  affectionNeed: 3,
  years: 0,
  months: 0,
  dayOfSpan: 5
}));
ipcMain.handle('pet:tap', () => ({ gained: 2 }));
ipcMain.handle('chat:send', async (e, text) => ({
  text: `（测试回复）老师刚说了：${text}`
}));
['pet:hover', 'pet:drag-begin', 'pet:drag-move', 'pet:drag-end', 'pet:contextmenu', 'pet:quit'].forEach((ch) =>
  ipcMain.on(ch, () => {})
);
ipcMain.on('pet:set-hot-rect', () => {});
ipcMain.on('pet:resize-window', (e, h) => {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  win.setBounds({ x: b.x, y: b.y, width: b.width, height: Math.round(h) });
  console.log('RESIZE-REQ ' + Math.round(h) + ' applied, now ' + win.getBounds().height);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  win = new BrowserWindow({
    width: 230,
    height: 278,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      offscreen: true
    }
  });
  await win.loadFile(path.join(ROOT, 'src', 'index.html'));
  await sleep(1800);

  // ① 主进程通知"进入停靠区" → 渲染层应展开对话框并请求改窗口高度
  win.webContents.send('pet:hover-region', true);
  await sleep(900);
  const afterEnter = await win.webContents.executeJavaScript(`(() => JSON.stringify({chatHidden: document.getElementById('chat').classList.contains('hidden'), panelShown: document.getElementById('panel').classList.contains('show'), winH: window.innerHeight}))()`);
  console.log('AFTER-ENTER', afterEnter);

  // ② 通知"离开停靠区" → 600ms 后应收起
  win.webContents.send('pet:hover-region', false);
  await sleep(1100);
  const afterLeave = await win.webContents.executeJavaScript(`(() => JSON.stringify({chatHidden: document.getElementById('chat').classList.contains('hidden'), panelShown: document.getElementById('panel').classList.contains('show'), winH: window.innerHeight}))()`);
  console.log('AFTER-LEAVE', afterLeave);

  // ③ 再展开一次，走完整交互
  win.webContents.send('pet:hover-region', true);
  await sleep(700);

  // 收起状态
  const closed = await win.webContents.executeJavaScript(`(() => {
    const h = document.getElementById('chat-handle').getBoundingClientRect();
    const c = document.getElementById('chat');
    return JSON.stringify({ handleH: Math.round(h.height), chatDisplay: getComputedStyle(c).display, winH: window.innerHeight });
  })()`);
  console.log('CLOSED', closed);

  // 展开对话框 + 塞两条对话 + 信息栏
  await win.webContents.executeJavaScript('openChat()');
  await sleep(500);
  await win.webContents.executeJavaScript('addChatMsg("me", "打开记事本")');
  await win.webContents.executeJavaScript('addChatMsg("pet", "已经帮老师打开记事本了。")');
  await win.webContents.executeJavaScript('addChatMsg("me", "搜索 量子力学")');
  await win.webContents.executeJavaScript('addChatMsg("pet", "已经帮老师搜索「量子力学」了。")');
  await sleep(400);

  const info = await win.webContents.executeJavaScript(`(() => {
    const chat = document.getElementById('chat').getBoundingClientRect();
    const panel = document.getElementById('panel');
    const p = panel.getBoundingClientRect();
    return JSON.stringify({
      winH: window.innerHeight,
      chatTop: Math.round(chat.top), chatBottom: Math.round(chat.bottom),
      panelShown: panel.classList.contains('show'), panelBottom: Math.round(p.bottom),
      dockBottom: Math.round(document.getElementById('dock').getBoundingClientRect().bottom),
      petBottom: Math.round(document.getElementById('pet').getBoundingClientRect().bottom)
    });
  })()`);
  console.log('OPEN', info);

  const img = await win.capturePage();
  fs.writeFileSync(path.join(ROOT, '.chat-snap.png'), img.toPNG());
  app.quit();
});
