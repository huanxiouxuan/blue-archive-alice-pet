// 开发辅助：读多张 PNG 的不透明包围盒，用来核对不同动作之间角色位置是否一致
// 用法：electron tools/bbox-report.js <文件1> <文件2> ...
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

app.setPath('userData', path.join(os.tmpdir(), 'pet-bbox-' + process.pid));
app.disableHardwareAcceleration();

const files = process.argv.slice(2).filter(Boolean);

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: { webSecurity: false, backgroundThrottling: false }
  });
  await win.loadURL('data:text/html,<body><canvas id=c></canvas></body>');

  for (const f of files) {
    const abs = path.resolve(f);
    if (!fs.existsSync(abs)) {
      console.log(f + '  -> 文件不存在');
      continue;
    }
    const url = 'file:///' + abs.replace(/\\/g, '/').replace(/ /g, '%20');
    const r = await win.webContents.executeJavaScript(`
      new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => {
          const c = document.getElementById('c');
          c.width = im.naturalWidth; c.height = im.naturalHeight;
          const ctx = c.getContext('2d', { willReadFrequently: true });
          ctx.clearRect(0, 0, c.width, c.height);
          ctx.drawImage(im, 0, 0);
          const d = ctx.getImageData(0, 0, c.width, c.height).data;
          let minX = c.width, minY = c.height, maxX = -1, maxY = -1;
          for (let y = 0; y < c.height; y++) {
            for (let x = 0; x < c.width; x++) {
              if (d[(y * c.width + x) * 4 + 3] > 8) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
              }
            }
          }
          resolve({ W: c.width, H: c.height, minX, minY, maxX, maxY });
        };
        im.onerror = () => reject(new Error('load fail'));
        im.src = ${JSON.stringify(url)};
      })
    `);
    const cx = ((r.minX + r.maxX) / 2).toFixed(1);
    const cxPct = (((r.minX + r.maxX) / 2) / r.W * 100).toFixed(1);
    const botPct = ((r.maxY / r.H) * 100).toFixed(1);
    console.log(
      `${path.basename(f).padEnd(22)} 画布 ${r.W}x${r.H}  bbox x[${r.minX}-${r.maxX}] y[${r.minY}-${r.maxY}]  中心x=${cx}(${cxPct}%)  底=${r.maxY}(${botPct}%)`
    );
  }
  app.exit(0);
});
