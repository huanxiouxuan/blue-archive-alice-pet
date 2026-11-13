// 往正在运行的桌面宠物聊天框送字（走宠物的 HTTP 通道 127.0.0.1:47653）
//
//   node tools/pet-send.js "老师，我来啦"            只填进输入框，等你自己按回车
//   node tools/pet-send.js "打开记事本" --send       填完等于按下回车，走一遍 agent 回复
//   node tools/pet-send.js "搜索 量子力学" -s        同上（简写）
//
// 宠物没开时会连接失败并退出码 1；被全屏隐藏时返回 503。
const http = require('http');

const args = process.argv.slice(2);
const send = args.includes('--send') || args.includes('-s');
const text = args.filter((a) => a !== '--send' && a !== '-s').join(' ').trim();

if (!text) {
  console.log('用法: node tools/pet-send.js "要说的话" [--send]');
  process.exit(2);
}

const body = Buffer.from(JSON.stringify({ text, send }), 'utf8');
const req = http.request(
  {
    host: '127.0.0.1',
    port: 47653,
    path: '/chat',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': body.length }
  },
  (res) => {
    let data = '';
    res.on('data', (c) => (data += c));
    res.on('end', () => {
      console.log(res.statusCode + ' ' + data);
      process.exit(res.statusCode === 200 ? 0 : 1);
    });
  }
);

req.on('error', (e) => {
  console.log('连不上宠物（是不是没开？）: ' + e.message);
  process.exit(1);
});
req.end(body);
