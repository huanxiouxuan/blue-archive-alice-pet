// 诊断：分别量出收起 / 展开状态下各块的真实高度（不真正改窗口大小）
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');

const ROOT = path.join(__dirname, '..');

ipcMain.handle('pet:init', () => ({
  config: { lines: [], doneLines: [], chat: { greeting: 'hi' } },
  image: { url: '', file: '' },
  sound: { url: '', file: '' }
}));
ipcMain.handle('pet:progress', () => ({ level: 2, levelInto: 0, levelNeed: 3, affection: 3, affectionInto: 2, affectionNeed: 4, years: 0, months: 0, dayOfSpan: 3 }));
ipcMain.handle('pet:tap', () => ({ gained: 0 }));
ipcMain.handle('chat:send', async () => ({ text: 'ok' }));
['pet:hover', 'pet:drag-begin', 'pet:drag-move', 'pet:drag-end', 'pet:contextmenu', 'pet:quit', 'pet:set-hot-rect'].forEach((ch) => ipcMain.on(ch, () => {}));
ipcMain.on('pet:resize-window', () => {}); // 关键：不真改窗口，只看测量值

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dump = (label) => `(() => {
  const r = (id) => { const e = document.getElementById(id); const b = e.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height), w: Math.round(b.width) }; };
  const cs = (id, p) => getComputedStyle(document.getElementById(id))[p];
  return JSON.stringify({
    innerH: window.innerHeight, dpr: window.devicePixelRatio,
    stage: r('stage'), pet: r('pet'), petDisplay: cs('pet','display'),
    dock: r('dock'), handle: r('chat-handle'), chat: r('chat'), chatDisplay: cs('chat','display'),
    panel: r('panel'), panelDisplay: cs('panel','display'), bubble: r('bubble')
  });
})()`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 230, height: 278, show: false, frame: false, transparent: true,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(ROOT, 'src', 'preload.js'), contextIsolation: true, nodeIntegration: false, offscreen: true }
  });
  await win.loadFile(path.join(ROOT, 'src', 'index.html'));
  await sleep(1500);
  console.log('CLOSED', await win.webContents.executeJavaScript(dump('closed')));
  await win.webContents.executeJavaScript('openChat()');
  await sleep(600);
  console.log('OPEN  ', await win.webContents.executeJavaScript(dump('open')));
  app.quit();
});
