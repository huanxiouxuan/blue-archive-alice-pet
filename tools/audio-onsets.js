// 用起音检测找"邦邦卡邦"这种四连击簇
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
      const n = buf.length;
      const mono = new Float32Array(n);
      const ch = buf.numberOfChannels;
      for (let c = 0; c < ch; c++) {
        const d = buf.getChannelData(c);
        for (let i = 0; i < n; i++) mono[i] += d[i] / ch;
      }
      const hop = Math.round(buf.sampleRate * 0.01); // 10ms
      const frames = Math.floor(n / hop);
      const e = new Float32Array(frames);
      for (let f = 0; f < frames; f++) {
        let s = 0;
        for (let i = f * hop; i < (f + 1) * hop; i++) s += mono[i] * mono[i];
        e[f] = Math.sqrt(s / hop);
      }
      const max = Math.max.apply(null, e) || 1;
      // 起音：能量从前一帧的<35%跳到>55%
      const onsets = [];
      for (let f = 3; f < frames; f++) {
        const prev = Math.max(e[f - 3], e[f - 2], e[f - 1]);
        if (e[f] > max * 0.5 && prev < max * 0.35) onsets.push(f * 0.01);
      }
      // 聚类：间隔 < 400ms 算一组
      const clusters = [];
      for (const t of onsets) {
        const last = clusters[clusters.length - 1];
        if (last && t - last.end < 0.4) {
          last.end = t;
          last.count++;
          last.times.push(+t.toFixed(2));
        } else {
          clusters.push({ start: t, end: t, count: 1, times: [+t.toFixed(2)] });
        }
      }
      return {
        duration: buf.duration,
        max,
        onsets: onsets.map((t) => +t.toFixed(2)),
        clusters: clusters.map((c) => ({
          start: +c.start.toFixed(2),
          span: +(c.end - c.start).toFixed(2),
          count: c.count,
          times: c.times
        }))
      };
    })()
  `);

  console.log('时长', res.duration.toFixed(2) + 's', '峰值', res.max.toFixed(3));
  console.log('起音点(' + res.onsets.length + '):', res.onsets.join(' '));
  console.log('分组:');
  res.clusters.forEach((c) => {
    console.log('  起始 ' + c.start.toFixed(2) + 's  持续 ' + c.span.toFixed(2) + 's  ' + c.count + '击  时间点 ' + c.times.join(', '));
  });
  app.quit();
});
