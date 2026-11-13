// 开发辅助：把宠物窗口自己截一张图，用于无人工确认时检查渲染效果
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');

ipcMain.handle('pet:init', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'pet.config.json'), 'utf8'));
  const dir = path.join(ROOT, 'assets');
  const names = ['pet.png', 'pet.gif', 'pet.webp', 'pet.jpg', 'pet-placeholder.svg'];
  let file = path.join(dir, 'pet-placeholder.svg');
  for (const n of names) {
    if (fs.existsSync(path.join(dir, n))) {
      file = path.join(dir, n);
      break;
    }
  }
  return { config: cfg, image: { url: 'file:///' + file.replace(/\\/g, '/') } };
});
['pet:hover', 'pet:drag-begin', 'pet:drag-move', 'pet:drag-end', 'pet:contextmenu', 'pet:quit'].forEach((ch) =>
  ipcMain.on(ch, () => {})
);

app.whenReady().then(async () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'pet.config.json'), 'utf8'));
  const win = new BrowserWindow({
    width: (cfg.window && cfg.window.width) || 150,
    height: (cfg.window && cfg.window.height) || 180,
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
  await new Promise((r) => setTimeout(r, 2000));
  const info = await win.webContents.executeJavaScript(`
    (() => {
      const b = document.getElementById('bubble');
      return { cls: b.className, text: b.textContent, op: getComputedStyle(b).opacity, rect: b.getBoundingClientRect().toJSON() };
    })()
  `);
  console.log('BUBBLE', JSON.stringify(info));
  await win.webContents.executeJavaScript(`
    (() => {
      const b = document.getElementById('bubble');
      b.textContent = '老师！勇者能量满盈！要出发讨伐魔王了，装备都检查好了吗？';
      b.style.transition = 'none';
      b.style.opacity = '1';
      b.style.transform = 'translateY(0)';
      const r = b.getBoundingClientRect();
      const p = document.getElementById('pet').getBoundingClientRect();
      return JSON.stringify({ bubbleTop: r.top, bubbleBottom: Math.round(r.bottom), petTop: Math.round(p.top), overlap: Math.round(r.bottom - p.top) });
    })()
  `).then((s) => console.log('LAYOUT', s));
  const img = await win.capturePage();
  fs.writeFileSync(path.join(ROOT, '.snap.png'), img.toPNG());
  app.quit();
});
