// 找出内部静音间隔，判断一个文件里有几段语音
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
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
      const n = buf.length, sr = buf.sampleRate;
      const mono = new Float32Array(n);
      const ch = buf.numberOfChannels;
      for (let c = 0; c < ch; c++) {
        const d = buf.getChannelData(c);
        for (let i = 0; i < n; i++) mono[i] += d[i] / ch;
      }
      const frame = Math.round(sr * 0.02);
      const frames = Math.floor(n / frame);
      const rms = [];
      for (let f = 0; f < frames; f++) {
        let s = 0;
        for (let i = f * frame; i < (f + 1) * frame; i++) s += mono[i] * mono[i];
        rms.push(Math.sqrt(s / frame));
      }
      const mx = Math.max.apply(null, rms) || 1;
      const th = mx * 0.05;
      const segs = [];
      let cur = null;
      for (let i = 0; i < rms.length; i++) {
        const t = i * frame / sr;
        if (rms[i] > th) {
          if (!cur) cur = { start: t, end: t };
          else cur.end = t;
        } else if (cur && t - cur.end > 0.35) {
          segs.push({ start: +cur.start.toFixed(2), end: +cur.end.toFixed(2) });
          cur = null;
        }
      }
      if (cur) segs.push({ start: +cur.start.toFixed(2), end: +cur.end.toFixed(2) });
      return { duration: +buf.duration.toFixed(2), segments: segs };
    })()
  `);
  console.log('SEG ' + JSON.stringify(res));
  app.quit();
});
