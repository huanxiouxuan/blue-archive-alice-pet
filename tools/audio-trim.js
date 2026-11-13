// 裁切 + 归一化 + 导出 16bit WAV
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const input = process.argv[2] || path.join(ROOT, 'assets', 'sounds', 'bang.ogg');
const output = process.argv[3] || path.join(ROOT, 'assets', 'sounds', 'bang.wav');
const startSec = parseFloat(process.argv[4] || '0');
const endSec = parseFloat(process.argv[5] || '1.05');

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
      const sr = buf.sampleRate;
      const mono = new Float32Array(buf.length);
      for (let c = 0; c < ch; c++) {
        const d = buf.getChannelData(c);
        for (let i = 0; i < d.length; i++) mono[i] += d[i] / ch;
      }
      const s0 = Math.max(0, Math.floor(${startSec} * sr));
      const s1 = Math.min(mono.length, Math.floor(${endSec} * sr));
      const seg = mono.slice(s0, s1);
      // 30ms 淡入 / 80ms 淡出，避免爆音
      const fi = Math.floor(sr * 0.03);
      const fo = Math.floor(sr * 0.08);
      for (let i = 0; i < Math.min(fi, seg.length); i++) seg[i] *= i / fi;
      for (let i = 0; i < Math.min(fo, seg.length); i++) seg[seg.length - 1 - i] *= i / fo;
      let peak = 0;
      for (let i = 0; i < seg.length; i++) peak = Math.max(peak, Math.abs(seg[i]));
      const gain = peak > 0 ? 0.89 / peak : 1;
      const pcm = new Int16Array(seg.length);
      for (let i = 0; i < seg.length; i++) {
        let v = Math.max(-1, Math.min(1, seg[i] * gain));
        pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      const bytes = new Uint8Array(pcm.buffer);
      let bin2 = '';
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) {
        bin2 += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      }
      return { sampleRate: sr, samples: pcm.length, peakBefore: peak, b64: btoa(bin2) };
    })()
  `);

  // 写 WAV 头
  const data = Buffer.from(res.b64, 'base64');
  const sr = res.sampleRate;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(sr * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(output, Buffer.concat([header, data]));

  console.log(
    '输出 ' + path.basename(output) + '  ' + (res.samples / sr).toFixed(2) + 's  ' + sr + 'Hz  ' +
      Math.round((res.samples * 2 + 44) / 1024) + 'KB  原峰值 ' + res.peakBefore.toFixed(2)
  );
  app.quit();
});
