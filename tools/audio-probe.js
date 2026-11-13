// 分析音频能量包络，判断该不该裁、裁哪里
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const input = process.argv[2] || path.join(ROOT, 'assets', 'sounds', 'bang.ogg');

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
  await win.loadURL('data:text/html,<body></body>');
  const b64 = fs.readFileSync(input).toString('base64');

  const res = await win.webContents.executeJavaScript(`
    (async () => {
      const bin = atob(${JSON.stringify(b64)});
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const ctx = new OfflineAudioContext(1, 1, 44100);
      const buf = await ctx.decodeAudioData(arr.buffer);
      const ch = buf.numberOfChannels;
      const n = buf.length;
      // 混成单声道
      const mono = new Float32Array(n);
      for (let c = 0; c < ch; c++) {
        const d = buf.getChannelData(c);
        for (let i = 0; i < n; i++) mono[i] += d[i] / ch;
      }
      const frame = Math.round(buf.sampleRate * 0.05);
      const frames = Math.floor(n / frame);
      const rms = [];
      for (let f = 0; f < frames; f++) {
        let s = 0;
        for (let i = f * frame; i < (f + 1) * frame; i++) s += mono[i] * mono[i];
        rms.push(Math.sqrt(s / frame));
      }
      const max = Math.max.apply(null, rms) || 1;
      const bars = rms.map((v) => ' .:-=+*#%@'[Math.min(9, Math.floor((v / max) * 9.99))]).join('');
      return { sampleRate: buf.sampleRate, channels: ch, duration: buf.duration, frames, max, bars };
    })()
  `);

  console.log('文件:', path.basename(input));
  console.log('采样率', res.sampleRate, '声道', res.channels, '时长', res.duration.toFixed(2) + 's');
  console.log('每格 50ms 的能量（@ 最响）:');
  const b = res.bars;
  for (let i = 0; i < b.length; i += 60) {
    const t = (i * 0.05).toFixed(1) + 's';
    console.log(String(t).padStart(5), b.slice(i, i + 60));
  }
  app.quit();
});
