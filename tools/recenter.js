// 开发辅助：把单张图的不透明内容重新居中到指定画布（水平居中 + 底部留 8px）
// 用法：electron tools/recenter.js <输入> <输出> <画布宽> <画布高>
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

app.setPath('userData', path.join(os.tmpdir(), 'pet-rc-' + process.pid));
app.disableHardwareAcceleration();

const [srcArg, outArg, wArg, hArg, modeArg] = process.argv.slice(2);
const keepY = modeArg === 'xonly'; // xonly: 只水平居中，垂直不动
const CW = Number(wArg) || 620;
const CH = Number(hArg) || 640;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: { webSecurity: false, backgroundThrottling: false }
  });
  await win.loadURL('data:text/html,<body><canvas id="c"></canvas><canvas id="o"></canvas></body>');

  const url = 'file:///' + path.resolve(srcArg).replace(/\\/g, '/').replace(/ /g, '%20');
  const out = await win.webContents.executeJavaScript(`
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
        const cx = (minX + maxX) / 2;
        const o = document.getElementById('o');
        o.width = ${CW}; o.height = ${CH};
        const octx = o.getContext('2d');
        octx.clearRect(0, 0, ${CW}, ${CH});
        const dy = ${keepY} ? 0 : (${CH} - 8 - im.naturalHeight);
        octx.drawImage(im, Math.round(${CW} / 2 - cx), dy);
        resolve({ url: o.toDataURL('image/png'), cx, minY, maxY });
      };
      im.onerror = () => reject(new Error('load fail'));
      im.src = ${JSON.stringify(url)};
    })
  `);

  fs.writeFileSync(path.resolve(outArg), Buffer.from(String(out.url).split(',')[1], 'base64'));
  console.log(`SAVED ${outArg}  原中心 ${out.cx.toFixed(1)} → 居中到 ${(CW / 2)}`);
  app.exit(0);
});
