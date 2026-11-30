// 开发辅助：把纯色底图抠成透明 PNG（支持白底 / 绿幕）
// 用法：electron tools/cutout-white.js <输入> <输出> [white|green] [容差] [擦x] [擦y] [擦w] [擦h]
//
// 为什么不用简单的「颜色键」：角色穿白围裙，白底和白围裙同色，按颜色抠会把围裙抠穿。
// 这里用「边缘连通」——从画面四条边向内扩散，只有和边缘连着的背景色才算背景；
// 围裙被角色轮廓包住、与边缘不连通，所以保留。
//
// 绿幕模式下额外做两件事：
//   1. 可选的矩形擦除（用来盖掉固定位置的水印，比事后按连通域过滤可靠得多）
//   2. 去色溢 despill：绿幕会在角色边缘留一圈绿光，把绿通道压到和红蓝齐平
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

app.setPath('userData', path.join(os.tmpdir(), 'pet-cutout-' + process.pid));

const argv = process.argv.slice(2);
const [srcArg, outArg, modeArg, tolArg, ex, ey, ew, eh] = argv;
const mode = ['green', 'purple', 'white'].includes(modeArg) ? modeArg : 'white';
const tol = Math.max(0, Math.min(60, Number(tolArg) || 26));
const erase =
  [ex, ey, ew, eh].every((v) => v !== undefined && v !== '')
    ? { x: Number(ex), y: Number(ey), w: Number(ew), h: Number(eh) }
    : null;

app.whenReady().then(async () => {
  const src = path.resolve(srcArg);
  if (!fs.existsSync(src)) {
    console.log('找不到图片: ' + src);
    app.exit(1);
    return;
  }
  const fileUrl = 'file:///' + src.replace(/\\/g, '/').replace(/ /g, '%20');
  const tmpHtml = path.join(os.tmpdir(), 'co-' + process.pid + '.html');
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

  const result = await win.webContents.executeJavaScript(`
    new Promise((resolve, reject) => {
      const img = document.getElementById('p');
      const c = document.getElementById('c');
      const run = () => {
        try {
          const W = img.naturalWidth, H = img.naturalHeight;
          c.width = W; c.height = H;
          const ctx = c.getContext('2d', { willReadFrequently: true });
          ctx.clearRect(0, 0, W, H);
          ctx.drawImage(img, 0, 0);
          const id = ctx.getImageData(0, 0, W, H);
          const d = id.data;
          const TOL = ${tol};
          const MODE = ${JSON.stringify(mode)};
          const ER = ${JSON.stringify(erase)};

          const bgFill = MODE === 'green' ? [0, 177, 64] : MODE === 'purple' ? [150, 105, 180] : [255, 255, 255];

          // 先把水印矩形涂成底色，让后面的连通判定把它一起当背景吃掉
          if (ER) {
            const x0 = Math.max(0, ER.x), y0 = Math.max(0, ER.y);
            const x1 = Math.min(W, ER.x + ER.w), y1 = Math.min(H, ER.y + ER.h);
            for (let y = y0; y < y1; y++) {
              for (let x = x0; x < x1; x++) {
                const o = (y * W + x) * 4;
                d[o] = bgFill[0]; d[o + 1] = bgFill[1]; d[o + 2] = bgFill[2]; d[o + 3] = 255;
              }
            }
          }

          const isBg = (r, g, b) => {
            if (MODE === 'green') {
              // 用「饱和度高 + 绿通道最大」区分幕布和角色身上的浅绿装饰。
              // 只看「绿比红蓝高」会把头顶那个浅青色光环一起删掉（踩过）。
              const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
              const sat = mx === 0 ? 0 : (mx - mn) / mx;
              return g > 90 && g >= mx - 2 && sat > 0.45;
            }
            if (MODE === 'purple') {
              // 千问有时会把绿幕改成紫色渐变。角色身上没有紫（黑发/白围裙/深蓝裙/肤色），
              // 按「蓝明显高于绿」就能分开。阈值放宽一点，连地面阴影一起吃掉。
              return b > 110 && b >= g + 25 && r >= g - 5;
            }
            return r >= 255 - TOL && g >= 255 - TOL && b >= 255 - TOL &&
                   (Math.max(r, g, b) - Math.min(r, g, b)) <= 14;
          };

          const N = W * H;
          const bg = new Uint8Array(N);
          let cleared = 0;

          if (MODE === 'green') {
            // 绿幕不看连通性：所有绿色像素一律删。
            // 长发缝隙里的绿是被发丝围住的，从画面边缘扩散根本进不去（踩过），
            // 只能全局判色。绿幕是纯的，全局判不会误伤角色本体。
            for (let i = 0; i < N; i++) {
              const o = i * 4;
              if (isBg(d[o], d[o + 1], d[o + 2])) bg[i] = 1;
            }
            for (let i = 0; i < N; i++) if (bg[i]) cleared++;
          } else {
            const stack = new Int32Array(N);
            let sp = 0;

            const push = (x, y) => {
              if (x < 0 || y < 0 || x >= W || y >= H) return;
              const i = y * W + x;
              if (bg[i]) return;
              const o = i * 4;
              if (!isBg(d[o], d[o + 1], d[o + 2])) return;
              bg[i] = 1;
              stack[sp++] = i;
            };

            for (let x = 0; x < W; x++) { push(x, 0); push(x, H - 1); }
            for (let y = 0; y < H; y++) { push(0, y); push(W - 1, y); }

            while (sp > 0) {
              const i = stack[--sp];
              const x = i % W, y = (i - x) / W;
              push(x - 1, y); push(x + 1, y); push(x, y - 1); push(x, y + 1);
            }
            for (let i = 0; i < N; i++) if (bg[i]) cleared++;
          }

          for (let i = 0; i < N; i++) if (bg[i]) d[i * 4 + 3] = 0;

          // 边缘处理：白底要去白边，绿幕要去绿溢
          for (let y = 1; y < H - 1; y++) {
            for (let x = 1; x < W - 1; x++) {
              const i = y * W + x;
              if (bg[i]) continue;
              if (!(bg[i - 1] || bg[i + 1] || bg[i - W] || bg[i + W])) continue;
              const o = i * 4;
              const r = d[o], g = d[o + 1], b = d[o + 2];
              if (MODE === 'green') {
                // 去色溢：边缘被绿幕染绿的像素，把绿通道拉回 r/b 的水平
                const cap = Math.max(r, b);
                if (g > cap + 12) d[o + 1] = cap + 8;
                // 半透明的过渡像素按「离绿色的远近」给 alpha
                const dist = Math.abs(g - cap);
                if (dist > 8) {
                  const a = Math.round(255 * Math.max(0.15, Math.min(1, 1 - (dist - 8) / 90)));
                  d[o + 3] = Math.min(d[o + 3], a);
                }
              } else {
                const lum = 0.299 * r + 0.587 * g + 0.114 * b;
                if (lum > 205) {
                  const a = Math.round(255 * Math.max(0, Math.min(1, (255 - lum) / 50)));
                  d[o + 3] = Math.min(d[o + 3], a);
                }
              }
            }
          }

          ctx.putImageData(id, 0, 0);
          resolve({ url: c.toDataURL('image/png'), W, H, cleared, total: N });
        } catch (e) { reject(e); }
      };
      if (img.complete && img.naturalWidth) run();
      else { img.onload = run; img.onerror = () => reject(new Error('img load failed')); }
    })
  `);

  const b64 = String(result.url).split(',')[1] || '';
  fs.writeFileSync(path.resolve(outArg), Buffer.from(b64, 'base64'));
  const pct = ((result.cleared / result.total) * 100).toFixed(1);
  console.log(`SAVED ${outArg}  ${result.W}x${result.H}  背景 ${pct}%  前景 ${(100 - pct).toFixed(1)}%`);
  try { fs.unlinkSync(tmpHtml); } catch (e) {}
  app.exit(0);
});
