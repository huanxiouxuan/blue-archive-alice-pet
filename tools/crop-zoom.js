// 开发辅助：裁剪 + 放大一段区域，用来核对水印/边缘细节
// 用法：electron tools/crop-zoom.js <图片> <x> <y> <w> <h> <输出> [放大倍数]
const { app, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');

const [src, x, y, w, h, out, scaleArg] = process.argv.slice(2);
const scale = Number(scaleArg) || 2;

app.whenReady().then(() => {
  const img = nativeImage.createFromPath(path.resolve(src));
  if (img.isEmpty()) {
    console.log('读不到图片: ' + src);
    app.exit(1);
    return;
  }
  const size = img.getSize();
  console.log(`源图 ${size.width}x${size.height}`);
  const rect = {
    x: Math.max(0, Math.round(Number(x))),
    y: Math.max(0, Math.round(Number(y))),
    width: Math.min(size.width - Math.round(Number(x)), Math.round(Number(w))),
    height: Math.min(size.height - Math.round(Number(y)), Math.round(Number(h)))
  };
  const cropped = img.crop(rect);
  const big = cropped.resize({ width: Math.round(rect.width * scale), quality: 'best' });
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(path.resolve(out), big.toPNG());
  console.log('SAVED ' + out + ' ' + JSON.stringify(big.getSize()));
  app.exit(0);
});
