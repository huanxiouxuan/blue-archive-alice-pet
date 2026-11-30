// 这里放可以通过聊天调用的脚本。
//
// 用法：
//   1. 在 pet.config.json 里把 chat.allowScripts 改成 true
//   2. 把 .js / .bat / .cmd / .ps1 脚本放进这个文件夹
//   3. 在聊天框里说："运行脚本 hello.js"
//
// 限制：只认这个文件夹里的文件（白名单扩展名），超时 30 秒，
//       输出最多回显 400 字。别放危险操作，爱丽丝会老老实实执行。

console.log('你好，老师！这是爱丽丝跑起来的第一个脚本。');
console.log('当前时间：' + new Date().toLocaleString('zh-CN'));
