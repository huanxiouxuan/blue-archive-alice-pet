// 把多个动作的序列帧统一到同一画布，让角色在动作切换时不横向跳位
// 用法：electron tools/unify-anim.js <画布宽> <画布高> <目录1> <目录2> ...
//
// 为什么需要：每个动作的裁切框是按「该动作全片包围盒并集」定的，
// 所以角色在各自画布里的水平位置不一样（实测走路 58%、跳跃 45%、待机 47%），
// 播放动作一切换，角色就横着跳一下。
//
// 这里只统一**水平**位置和画布尺寸，垂直方向原样保留 ——
// 跳跃时脚离地是动作本身，重新对齐脚底会把跳跃感抹掉。
// 做法：每个动作算一个「平均水平中心」，把它对齐到画布中线，该动作所有帧平移同一个量。
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

app.setPath('userData', path.join(os.tmpdir(), 'pet-unify-' + process.pid));
app.disableHardwareAcceleration();

const args = process.argv.slice(2);
const CW = Number(args[0]) || 620;
const CH = Number(args[1]) || 640;
const TARGET = Number(args[2]) || 480; // 统一后的角色身高（像素）
const dirs = args.slice(3);

app.whenReady().then(async () => {
  if (!dirs.length) {
    console.log('用法: electron tools/unify-anim.js <宽> <高> <目录...>');
    app.exit(1);
    return;
  }

  const win = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: { webSecurity: false, backgroundThrottling: false }
  });
  await win.loadURL('data:text/html,<body><canvas id="c"></canvas><canvas id="o"></canvas></body>');

  for (const dirArg of dirs) {
    const dir = path.resolve(dirArg);
    const jsonPath = path.join(dir, 'anim.json');
    if (!fs.existsSync(jsonPath)) {
      console.log('跳过（没有 anim.json）: ' + dir);
      continue;
    }
    const cfg = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const files = cfg.frames.map((f) => path.join(dir, f));
    const urls = files.map((f) => 'file:///' + f.replace(/\\/g, '/').replace(/ /g, '%20'));

    // 第一遍：加载全部帧并算包围盒，得到该动作的平均水平中心
    const stats = await win.webContents.executeJavaScript(`
      (async () => {
        const urls = ${JSON.stringify(urls)};
        const c = document.getElementById('c');
        const out = [];
        window.__imgs = window.__imgs || {};
        for (let i = 0; i < urls.length; i++) {
          const im = await new Promise((res, rej) => {
            const g = new Image();
            g.onload = () => res(g);
            g.onerror = () => rej(new Error('load ' + i));
            g.src = urls[i];
          });
          window.__imgs[urls[i]] = im;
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
          out.push({ w: c.width, h: c.height, minX, maxX, minY, maxY });
        }
        return out;
      })()
    `);

    // 找第一帧有效数据（正常不会空，但抠失败时可能）
    let first = stats[0];
    for (const st of stats) { if (st.maxX >= 0) { first = st; break; } }
    const last = stats[stats.length - 1];

    // 身高归一化：三个视频分别生成，角色大小本来就不一样（实测 468 / 471 / 571），
    // 不统一的话切换动作时角色会突然变大变小。
    const H0 = Math.max(1, first.maxY - first.minY);
    const scale = TARGET / H0;

    // 水平：首帧包围盒中心对齐画布中线（切换永远发生在首帧）
    const refCx = (first.minX + first.maxX) / 2;
    const dx = CW / 2 - refCx * scale;

    // 垂直：首帧脚底贴到（底部 - 8px），再按帧线性补偿「末端下沉量」。
    // 跳跃素材里角色落地后比站立低了 103px（AI 生成的位移漂移），
    // 不补偿的话动作结束时人会突然往下掉一截。
    const drop = Math.max(0, last.maxY - first.maxY);
    const dy0 = CH - 8 - first.maxY * scale;

    console.log(
      `${path.basename(dir).padEnd(12)} 帧 ${stats.length}  身高 ${H0} → ${TARGET} (x${scale.toFixed(3)})  ` +
      `首帧中心 ${refCx.toFixed(1)}  末端下沉 ${drop}px`
    );

    // 第二遍：统一平移贴到目标画布，垂直贴底（留 8px）
    const n = Math.max(1, files.length - 1);
    for (let i = 0; i < files.length; i++) {
      const url = urls[i];
      const k = i / n;
      const dy = dy0 - drop * k * scale;
      const dataUrl = await win.webContents.executeJavaScript(`
        (() => {
          const im = window.__imgs[${JSON.stringify(url)}];
          const o = document.getElementById('o');
          o.width = ${CW}; o.height = ${CH};
          const ctx = o.getContext('2d');
          ctx.clearRect(0, 0, ${CW}, ${CH});
          ctx.drawImage(im, ${dx}, ${dy}, im.naturalWidth * ${scale}, im.naturalHeight * ${scale});
          return o.toDataURL('image/png');
        })()
      `);
      fs.writeFileSync(files[i], Buffer.from(String(dataUrl).split(',')[1], 'base64'));
    }


    cfg.width = CW;
    cfg.height = CH;
    cfg.anchor = { x: 0.5, y: 1 };
    fs.writeFileSync(jsonPath, JSON.stringify(cfg, null, 2), 'utf8');
    console.log('  已统一 -> ' + path.basename(dir));
  }

  app.exit(0);
});
