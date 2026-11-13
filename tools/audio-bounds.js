// 给出峰值、首尾静音位置，判断是否需要裁切
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const input = process.argv[2];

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
      const n = buf.length;
      const mono = new Float32Array(n);
      const ch = buf.numberOfChannels;
      for (let c = 0; c < ch; c++) {
        const d = buf.getChannelData(c);
        for (let i = 0; i < n; i++) mono[i] += d[i] / ch;
      }
      let peak = 0;
      for (let i = 0; i < n; i++) { const v = Math.abs(mono[i]); if (v > peak) peak = v; }
      const frame = Math.round(buf.sampleRate * 0.02);
      const frames = Math.floor(n / frame);
      const rms = [];
      for (let f = 0; f < frames; f++) {
        let s = 0;
        for (let i = f * frame; i < (f + 1) * frame; i++) s += mono[i] * mono[i];
        rms.push(Math.sqrt(s / frame));
      }
      const mx = Math.max.apply(null, rms) || 1;
      const th = mx * 0.06;
      let first = -1, last = -1;
      for (let i = 0; i < rms.length; i++) if (rms[i] > th) { if (first < 0) first = i; last = i; }
      return {
        duration: buf.duration,
        peak: peak,
        clipping: peak > 0.999,
        voiceStart: first * frame / buf.sampleRate,
        voiceEnd: (last + 1) * frame / buf.sampleRate
      };
    })()
  `);
  console.log('ANALYSIS ' + JSON.stringify(res));
  app.quit();
});
