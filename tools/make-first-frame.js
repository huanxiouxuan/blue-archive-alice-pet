// 开发辅助：把角色立绘摆进一个横屏画布，做成图生视频的首帧
// 用法：electron tools/make-first-frame.js <角色图> <输出> [宽] [高] [背景色] [角色高度占比]
//
// 摆位的两个约束（都来自 AI 生成视频的水印）：
//   1. 角色要在画面上方，脚底离下边缘留足空白 —— 千问的「AI生成」标识固定压在右下角，
//      角色躲开那一块，导出的视频直接裁掉底部就能用，不需要去水印。
//   2. 背景用浅色不撞衣服的纯色 —— 角色围裙是白的，白底抠图会把围裙抠穿。
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

app.setPath('userData', path.join(os.tmpdir(), 'pet-firstframe-' + process.pid));

const [srcArg, outArg, wArg, hArg, colorArg, pctArg] = process.argv.slice(2);
const W = Number(wArg) || 1920;
const H = Number(hArg) || 1080;
const color = colorArg || '#A9CCE3';
const pct = Math.max(0.4, Math.min(0.9, Number(pctArg) || 0.72));
const BOTTOM = 0.78; // 角色脚底落在画布高度的 78% 处，下面留 22% 给水印

app.whenReady().then(async () => {
  const src = path.resolve(srcArg);
  if (!fs.existsSync(src)) {
    console.log('找不到图片: ' + src);
    app.exit(1);
    return;
  }
  const fileUrl = 'file:///' + src.replace(/\\/g, '/').replace(/ /g, '%20');
  const tmpHtml = path.join(os.tmpdir(), 'ff-' + process.pid + '.html');
  fs.writeFileSync(
    tmpHtml,
    '<!doctype html><meta charset="utf-8"><body style="margin:0">' +
      '<img id="p" src="' + fileUrl + '"><canvas id="c"></canvas></body>',
    'utf8'
  );

  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { webSecurity: false, backgroundThrottling: false }
  });
  await win.loadFile(tmpHtml);

  const dataUrl = await win.webContents.executeJavaScript(`
    new Promise((resolve, reject) => {
      const img = document.getElementById('p');
      const c = document.getElementById('c');
      const run = () => {
        try {
          const scale = (${H} * ${pct}) / img.naturalHeight;
          const w = img.naturalWidth * scale;
          const h = img.naturalHeight * scale;
          const x = Math.round((${W} - w) / 2);
          const y = Math.round(${H} * ${BOTTOM} - h);
          c.width = ${W};
          c.height = ${H};
          const ctx = c.getContext('2d');
          ctx.fillStyle = ${JSON.stringify(color)};
          ctx.fillRect(0, 0, ${W}, ${H});
          ctx.drawImage(img, x, y, Math.round(w), Math.round(h));
          resolve({ url: c.toDataURL('image/png'), x, y, w: Math.round(w), h: Math.round(h) });
        } catch (e) { reject(e); }
      };
      if (img.complete && img.naturalWidth) run();
      else { img.onload = run; img.onerror = () => reject(new Error('img load failed')); }
    })
  `);

  const b64 = String(dataUrl.url).split(',')[1] || '';
  fs.mkdirSync(path.dirname(path.resolve(outArg)), { recursive: true });
  fs.writeFileSync(path.resolve(outArg), Buffer.from(b64, 'base64'));
  console.log(`SAVED ${outArg}  画布 ${W}x${H}  角色 ${dataUrl.w}x${dataUrl.h} @ (${dataUrl.x},${dataUrl.y})`);
  try {
    fs.unlinkSync(tmpHtml);
  } catch (e) {}
  app.exit(0);
});
