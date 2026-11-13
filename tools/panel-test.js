// 检查信息栏的排版：文字是否溢出、宠物是否被裁、面板是否在窗口底部
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'pet.config.json'), 'utf8'));

const sample = {
  level: 3,
  levelInto: 2,
  levelNeed: 4,
  affection: 12,
  affectionInto: 1,
  affectionNeed: 13,
  years: 0,
  months: 1,
  dayOfSpan: 23
};

ipcMain.handle('pet:init', () => ({
  config: cfg,
  image: { url: 'file:///' + path.join(ROOT, 'assets', 'pet.png').replace(/\\/g, '/') },
  sound: { url: '', file: '' }
}));
ipcMain.handle('pet:progress', () => sample);
ipcMain.handle('pet:tap', () => sample);
['pet:hover', 'pet:drag-begin', 'pet:drag-move', 'pet:drag-end', 'pet:contextmenu', 'pet:quit', 'pet:set-hot-rect'].forEach((c) =>
  ipcMain.on(c, () => {})
);

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: cfg.window.width,
    height: cfg.window.height,
    show: false,
    frame: false,
    transparent: true,
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload.js'),
      contextIsolation: true,
      backgroundThrottling: false,
      offscreen: true
    }
  });
  await win.loadFile(path.join(ROOT, 'src', 'index.html'));
  await new Promise((r) => setTimeout(r, 1500));

  await win.webContents.executeJavaScript("document.getElementById('panel').classList.add('show'); 'ok'");
  await new Promise((r) => setTimeout(r, 500));

  const info = await win.webContents.executeJavaScript(`(() => {
    const stage = document.getElementById('stage');
    const pet = document.getElementById('pet');
    const panel = document.getElementById('panel');
    const pr = pet.getBoundingClientRect();
    const nr = panel.getBoundingClientRect();
    return JSON.stringify({
      win: [innerWidth, innerHeight],
      pet: [Math.round(pr.top), Math.round(pr.bottom), Math.round(pr.width), Math.round(pr.height)],
      petClipped: pr.bottom > innerHeight || pr.top < 0,
      panel: [Math.round(nr.top), Math.round(nr.bottom), Math.round(nr.width), Math.round(nr.height)],
      panelOverflow: nr.bottom > innerHeight || nr.left < 0 || nr.right > innerWidth,
      textOverflow: document.getElementById('p-main').scrollWidth > Math.round(nr.width) - 12,
      line1: document.getElementById('p-main').textContent,
      line2: document.getElementById('p-time').textContent,
      petTopGap: Math.round(pr.top) - 0
    });
  })()`);
  console.log('LAYOUT ' + info);

  const img = await win.capturePage();
  fs.writeFileSync(path.join(ROOT, '.panel.png'), img.toPNG());
  console.log('SHOT saved');
  app.quit();
});
