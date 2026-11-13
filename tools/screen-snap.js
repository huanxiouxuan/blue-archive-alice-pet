// 开发辅助：截取屏幕指定区域存成 PNG（用 desktopCapturer，无需第三方库）
// 用法：electron tools/screen-snap.js <x> <y> <w> <h> <输出.png>
//
// 注意：本脚本和正在运行的宠物是同一个 Electron 应用（同名 package.json），
// 默认会共用 userData 目录，一启动就把宠物的 GPU/Utility 子进程挤崩（宠物随后退出）。
// 所以先把 userData 指到独立临时目录，保证截图不影响正在跑的宠物。
const { app, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

app.setPath('userData', path.join(os.tmpdir(), 'pet-snap-' + process.pid));

const [x, y, w, h, out] = process.argv.slice(2);

app.whenReady().then(async () => {
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 2560, height: 1600 }
  });
  if (!sources.length) {
    console.log('NO-SOURCE');
    app.exit(1);
    return;
  }
  let img = sources[0].thumbnail;
  // thumbnail 可能被缩放过，按比例换算裁剪区
  const size = img.getSize();
  const sx = size.width / 2560;
  const sy = size.height / 1600;
  const crop = {
    x: Math.round(x * sx),
    y: Math.round(y * sy),
    width: Math.round(w * sx),
    height: Math.round(h * sy)
  };
  const piece = img.crop(crop);
  const file = path.isAbsolute(out) ? out : path.join(__dirname, '..', out);
  fs.writeFileSync(file, piece.toPNG());
  console.log('SAVED', file, JSON.stringify(piece.getSize()));
  app.exit(0);
});
