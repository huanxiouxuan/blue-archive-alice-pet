// 把动作视频转成桌宠能用的序列帧：抽帧 → 抠背景 → 擦水印 → 统一裁切 → 缩放 → 导 PNG
// 用法：
//   electron tools/video-to-anim.js <视频> <输出目录> <fps> <green|purple|white> <擦除矩形 x,y,w,h|-> <输出高度>
//
// 为什么要「统一裁切」：AI 生成的视频每帧角色都有细微位移，如果每帧各自裁到内容边界，
// 播放时角色会左右乱抖。这里用第一帧算出的包围盒作为所有帧的公用裁切框，位置就锁死了。
//
// 为什么要 downscale：桌宠只显示 240px 高，导出 600px 高足够 2x 清晰度。
// 原尺寸 1174x1762 的 PNG 一帧就 1MB 上下，48 帧会把项目撑爆。
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

app.setPath('userData', path.join(os.tmpdir(), 'pet-v2a-' + process.pid));
app.disableHardwareAcceleration();

const [videoArg, outArg, fpsArg, modeArg, eraseArg, hArg] = process.argv.slice(2);
const fps = Math.max(4, Math.min(24, Number(fpsArg) || 12));
const mode = ['green', 'purple', 'white'].includes(modeArg) ? modeArg : 'green';
const outH = Math.max(200, Math.min(1200, Number(hArg) || 600));
const erase =
  eraseArg && eraseArg !== '-' && eraseArg.split(',').length === 4
    ? eraseArg.split(',').map(Number)
    : null;

app.whenReady().then(async () => {
  const videoPath = path.resolve(videoArg);
  const outDir = path.resolve(outArg);
  if (!fs.existsSync(videoPath)) {
    console.log('找不到视频: ' + videoPath);
    app.exit(1);
    return;
  }
  fs.mkdirSync(outDir, { recursive: true });

  const fileUrl = 'file:///' + videoPath.replace(/\\/g, '/').replace(/ /g, '%20');
  const tmpHtml = path.join(os.tmpdir(), 'v2a-' + process.pid + '.html');
  fs.writeFileSync(
    tmpHtml,
    '<!doctype html><meta charset="utf-8"><body style="margin:0">' +
      '<video id="v" preload="auto" muted playsinline src="' + fileUrl + '"></video>' +
      '<canvas id="c"></canvas><canvas id="o"></canvas></body>',
    'utf8'
  );

  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { webSecurity: false, backgroundThrottling: false }
  });
  await win.loadFile(tmpHtml);

  // 把整套处理逻辑一次性注入页面，后面每帧只调 __grab(t)
  await win.webContents.executeJavaScript(`
    (() => {
      const v = document.getElementById('v');
      const c = document.getElementById('c');
      const o = document.getElementById('o');

      const MODE = ${JSON.stringify(mode)};
      const ERASE = ${JSON.stringify(erase)};
      const OUT_H = ${outH};
      let box = null; // 公用裁切框

      const isBg = (r, g, b) => {
        if (MODE === 'green') {
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
          const sat = mx === 0 ? 0 : (mx - mn) / mx;
          return g > 90 && g >= mx - 2 && sat > 0.45;
        }
        if (MODE === 'purple') {
          return b > 110 && b >= g + 25 && r >= g - 5;
        }
        return r >= 229 && g >= 229 && b >= 229 && (Math.max(r, g, b) - Math.min(r, g, b)) <= 14;
      };

      function cut(dataObj, W, H) {
        const d = dataObj.data;
        if (ERASE) {
          const [ex, ey, ew, eh] = ERASE;
          const fill = MODE === 'green' ? [0, 177, 64] : MODE === 'purple' ? [150, 105, 180] : [255, 255, 255];
          for (let y = Math.max(0, ey); y < Math.min(H, ey + eh); y++) {
            for (let x = Math.max(0, ex); x < Math.min(W, ex + ew); x++) {
              const p = (y * W + x) * 4;
              d[p] = fill[0]; d[p + 1] = fill[1]; d[p + 2] = fill[2]; d[p + 3] = 255;
            }
          }
        }
        const N = W * H;
        const bg = new Uint8Array(N);
        if (MODE === 'green' || MODE === 'purple') {
          // 纯色幕布全局判色，不做连通扩散。
          // 角色手臂、裙摆会围出封闭的三角空隙，从画面边缘扩散根本进不去，
          // 那片绿会整块留在身上（踩过）。绿幕足够纯，全局判不会误伤角色：
          // 黑色头发不是绿色通道最大、白围裙饱和度接近 0、浅青光环饱和度只有 0.17。
          for (let i = 0; i < N; i++) {
            const p = i * 4;
            if (isBg(d[p], d[p + 1], d[p + 2])) bg[i] = 1;
          }
        } else {
          const stack = new Int32Array(N);
          let sp = 0;
          const push = (x, y) => {
            if (x < 0 || y < 0 || x >= W || y >= H) return;
            const i = y * W + x;
            if (bg[i]) return;
            const p = i * 4;
            if (!isBg(d[p], d[p + 1], d[p + 2])) return;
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
        }

        let minX = W, minY = H, maxX = -1, maxY = -1;
        for (let i = 0; i < N; i++) {
          if (bg[i]) { d[i * 4 + 3] = 0; continue; }
          const x = i % W, y = (i - x) / W;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }

        // 边缘去色溢
        for (let y = 1; y < H - 1; y++) {
          for (let x = 1; x < W - 1; x++) {
            const i = y * W + x;
            if (bg[i]) continue;
            if (!(bg[i - 1] || bg[i + 1] || bg[i - W] || bg[i + W])) continue;
            const p = i * 4;
            const r = d[p], g = d[p + 1], b = d[p + 2];
            if (MODE === 'green') {
              const cap = Math.max(r, b);
              if (g > cap + 12) d[p + 1] = cap + 8;
            } else if (MODE === 'purple') {
              // 紫边压到和绿通道齐平
              if (b > g + 30 && r >= g) d[p + 2] = g + 10;
            } else {
              const lum = 0.299 * r + 0.587 * g + 0.114 * b;
              if (lum > 205) d[p + 3] = Math.min(d[p + 3], Math.round(255 * Math.max(0, (255 - lum) / 50)));
            }
          }
        }
        return { minX, minY, maxX, maxY };
      }

      window.__meta = () => new Promise((resolve, reject) => {
        if (v.readyState >= 2) resolve({ d: v.duration, w: v.videoWidth, h: v.videoHeight });
        else {
          v.addEventListener('loadeddata', () => resolve({ d: v.duration, w: v.videoWidth, h: v.videoHeight }), { once: true });
          v.addEventListener('error', () => reject(new Error('video error')), { once: true });
          setTimeout(() => reject(new Error('meta timeout')), 15000);
        }
      });

      // 只算包围盒、不导出，用来扫全片求并集
      window.__scan = async (t) => {
        await new Promise((res, rej) => {
          if (Math.abs(v.currentTime - t) < 0.008) return res();
          const on = () => { v.removeEventListener('seeked', on); res(); };
          v.addEventListener('seeked', on);
          v.currentTime = t;
          setTimeout(() => rej(new Error('seek timeout ' + t)), 8000);
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const W = v.videoWidth, H = v.videoHeight;
        c.width = W; c.height = H;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.clearRect(0, 0, W, H);
        ctx.drawImage(v, 0, 0);
        return cut(ctx.getImageData(0, 0, W, H), W, H);
      };

      window.__setBox = (b) => { box = b; return 1; };

      window.__grab = async (t, setBox) => {
        await new Promise((res, rej) => {
          if (Math.abs(v.currentTime - t) < 0.008) return res();
          const on = () => { v.removeEventListener('seeked', on); res(); };
          v.addEventListener('seeked', on);
          v.currentTime = t;
          setTimeout(() => rej(new Error('seek timeout ' + t)), 8000);
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

        const W = v.videoWidth, H = v.videoHeight;
        c.width = W; c.height = H;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.clearRect(0, 0, W, H);
        ctx.drawImage(v, 0, 0);
        const id = ctx.getImageData(0, 0, W, H);
        const bb = cut(id, W, H);
        ctx.putImageData(id, 0, 0);

        if (setBox) {
          // 留 2px 余量，避免边缘被削
          box = {
            x: Math.max(0, bb.minX - 2),
            y: Math.max(0, bb.minY - 2),
            w: Math.min(W, bb.maxX + 3) - Math.max(0, bb.minX - 2),
            h: Math.min(H, bb.maxY + 3) - Math.max(0, bb.minY - 2)
          };
        }
        if (!box) return null;

        const scale = OUT_H / box.h;
        o.width = Math.round(box.w * scale);
        o.height = OUT_H;
        const octx = o.getContext('2d');
        octx.clearRect(0, 0, o.width, o.height);
        octx.imageSmoothingQuality = 'high';
        octx.drawImage(c, box.x, box.y, box.w, box.h, 0, 0, o.width, o.height);
        return { url: o.toDataURL('image/png'), w: o.width, h: o.height, box };
      };
      return 1;
    })()
  `);

  const meta = await win.webContents.executeJavaScript('window.__meta()');
  const total = Math.max(1, Math.floor(meta.d * fps));
  console.log(`视频 ${meta.w}x${meta.h}  ${meta.d.toFixed(2)}s  →  ${total} 帧 @ ${fps}fps  输出高 ${outH}px`);

  // 第一遍：低频扫描全片，求包围盒并集。
  // 不能只用第一帧定框——跳跃时角色从收拢变张开，按首帧定会把后半段的头发裁掉。
  let u = { minX: 1e9, minY: 1e9, maxX: -1, maxY: -1 };
  const scanStep = Math.max(1, Math.floor(total / 16));
  for (let i = 0; i < total; i += scanStep) {
    const t = Math.min(meta.d - 0.03, i / fps + 0.02);
    const bb = await win.webContents.executeJavaScript(`window.__scan(${t})`);
    if (!bb || bb.maxX < 0) continue;
    u.minX = Math.min(u.minX, bb.minX);
    u.minY = Math.min(u.minY, bb.minY);
    u.maxX = Math.max(u.maxX, bb.maxX);
    u.maxY = Math.max(u.maxY, bb.maxY);
  }
  const pad = 6;
  const outBox = {
    x: Math.max(0, u.minX - pad),
    y: Math.max(0, u.minY - pad),
    w: Math.min(meta.w, u.maxX + 1 + pad) - Math.max(0, u.minX - pad),
    h: Math.min(meta.h, u.maxY + 1 + pad) - Math.max(0, u.minY - pad)
  };
  const outW = Math.round((outBox.w * outH) / outBox.h);
  console.log(`全片裁切框 x=${outBox.x} y=${outBox.y} w=${outBox.w} h=${outBox.h} → 输出 ${outW}x${outH}`);
  await win.webContents.executeJavaScript(`window.__setBox(${JSON.stringify(outBox)})`);

  // 第二遍：正式导出
  const names = [];
  for (let i = 0; i < total; i++) {
    const t = Math.min(meta.d - 0.03, i / fps + 0.02);
    const r = await win.webContents.executeJavaScript(`window.__grab(${t}, false)`);
    if (!r) continue;
    const name = 'f' + String(i).padStart(3, '0') + '.png';
    fs.writeFileSync(path.join(outDir, name), Buffer.from(String(r.url).split(',')[1], 'base64'));
    names.push(name);
    if (i % 10 === 0) console.log('  ' + i + '/' + total);
  }

  const anim = {
    fps,
    loop: true,
    width: outW,
    height: outH,
    anchor: { x: 0.5, y: 1 },
    frames: names
  };
  fs.writeFileSync(path.join(outDir, 'anim.json'), JSON.stringify(anim, null, 2), 'utf8');
  console.log(`DONE ${names.length} 帧 → ${outDir}`);
  try { fs.unlinkSync(tmpHtml); } catch (e) {}
  app.exit(0);
});
