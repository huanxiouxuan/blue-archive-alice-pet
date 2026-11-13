// 测量当前配置里每条台词的气泡尺寸，确认不压角色、不超框
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'pet.config.json'), 'utf8'));

ipcMain.handle('pet:init', () => ({
  config: cfg,
  image: { url: 'file:///' + path.join(ROOT, 'assets', 'pet.png').replace(/\\/g, '/') },
  sound: { url: '', file: '' }
}));
ipcMain.handle('pet:progress', () => ({}));
ipcMain.handle('pet:tap', () => ({}));
['pet:hover', 'pet:drag-begin', 'pet:drag-move', 'pet:drag-end', 'pet:contextmenu', 'pet:quit', 'pet:set-hot-rect'].forEach((c) =>
  ipcMain.on(c, () => {})
);

const texts = []
  .concat(cfg.lines || [], cfg.doneLines || [], cfg.levelUpLines || [], cfg.affectionUpLines || [])
  .map((it) => (typeof it === 'string' ? it : it.text))
  .filter(Boolean);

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
  await new Promise((r) => setTimeout(r, 1200));
  for (const t of texts) {
    const out = await win.webContents.executeJavaScript(`(() => {
      const b = document.getElementById('bubble');
      b.style.transition = 'none';
      say(${JSON.stringify(t)}, 60000);
      const r = b.getBoundingClientRect();
      const p = document.getElementById('pet').getBoundingClientRect();
      return JSON.stringify({ chars: b.textContent.length, w: Math.round(r.width), h: Math.round(r.height), gap: Math.round(p.top - r.bottom), overflow: r.left < 0 || r.right > innerWidth || r.bottom > innerHeight });
    })()`);
    console.log('BUBBLE ' + out + ' | ' + t.slice(0, 14));
  }
  app.quit();
});
