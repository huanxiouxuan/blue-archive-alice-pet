// 开发辅助：从视频里抽帧成 PNG（本机没有 ffmpeg，用 Electron 自带的解码器）
// 用法：electron tools/video-frames.js <视频> <输出目录> <帧数>
//
// 只做「均匀抽 N 帧」，用来观察素材；正式转序列帧另走 fps 模式。
// 注意：必须 webSecurity:false，否则 file:// 的 video 画进 canvas 会把 canvas 标记为
// tainted，toDataURL 直接抛 SecurityError。
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

app.setPath('userData', path.join(os.tmpdir(), 'pet-vframes-' + process.pid));
app.disableHardwareAcceleration(); // 抽帧不需要 GPU，避免无显卡环境下初始化失败

const [videoArg, outArg, countArg] = process.argv.slice(2);

if (!videoArg || !outArg) {
  console.log('用法: electron tools/video-frames.js <视频> <输出目录> <帧数>');
  app.quit();
  process.exit(1);
}

const videoPath = path.resolve(videoArg);
const outDir = path.resolve(outArg);
const count = Math.max(1, Math.min(48, Number(countArg) || 4));

app.whenReady().then(async () => {
  if (!fs.existsSync(videoPath)) {
    console.log('找不到视频: ' + videoPath);
    app.exit(1);
    return;
  }
  fs.mkdirSync(outDir, { recursive: true });

  const fileUrl = 'file:///' + videoPath.replace(/\\/g, '/').replace(/ /g, '%20');
  const tmpHtml = path.join(os.tmpdir(), 'vf-' + process.pid + '.html');
  fs.writeFileSync(
    tmpHtml,
    '<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">' +
      '<video id="v" preload="auto" muted playsinline src="' +
      fileUrl +
      '"></video><canvas id="c"></canvas></body>',
    'utf8'
  );

  const win = new BrowserWindow({
    show: false,
    width: 640,
    height: 480,
    webPreferences: { webSecurity: false, backgroundThrottling: false }
  });

  await win.loadFile(tmpHtml);

  const info = await win.webContents.executeJavaScript(`
    new Promise((resolve, reject) => {
      const v = document.getElementById('v');
      const done = () => resolve({ d: v.duration, w: v.videoWidth, h: v.videoHeight });
      if (v.readyState >= 2) done();
      else {
        v.addEventListener('loadeddata', done, { once: true });
        v.addEventListener('error', () => reject(new Error('video error ' + (v.error && v.error.code))), { once: true });
        setTimeout(() => reject(new Error('timeout readyState=' + v.readyState)), 15000);
      }
    })
  `);

  console.log(`视频 ${info.w}x${info.h}  时长 ${info.d.toFixed(2)}s  秒帧率约 ${(info.d > 0 ? 'n/a' : '')}`);

  const times = [];
  for (let i = 0; i < count; i++) {
    const t = (info.d * i) / Math.max(1, count - 1);
    times.push(Math.min(info.d - 0.02, Math.max(0, t)));
  }

  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    const dataUrl = await win.webContents.executeJavaScript(`
      (async () => {
        const v = document.getElementById('v');
        const c = document.getElementById('c');
        await new Promise((res, rej) => {
          if (Math.abs(v.currentTime - ${t}) < 0.005) return res();
          const onSeeked = () => { v.removeEventListener('seeked', onSeeked); res(); };
          v.addEventListener('seeked', onSeeked);
          v.currentTime = ${t};
          setTimeout(() => rej(new Error('seek timeout')), 8000);
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        c.width = v.videoWidth;
        c.height = v.videoHeight;
        const ctx = c.getContext('2d');
        ctx.clearRect(0, 0, c.width, c.height);
        ctx.drawImage(v, 0, 0);
        return c.toDataURL('image/png');
      })()
    `);
    const b64 = String(dataUrl).split(',')[1] || '';
    const name = 'frame_' + String(i).padStart(2, '0') + '_' + t.toFixed(2) + 's.png';
    fs.writeFileSync(path.join(outDir, name), Buffer.from(b64, 'base64'));
    console.log('SAVED ' + name);
  }

  try {
    fs.unlinkSync(tmpHtml);
  } catch (e) {}
  app.exit(0);
});
