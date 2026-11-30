'use strict';
/**
 * 验证「AI 设置」里的「今日花费」卡片。
 *
 * 用的是**真实文件**：src/settings.html + src/settings-preload.js + src/settings.js，
 * 只有 IPC 那头是假的（返回一组编好的数据 + 真实 src/usage.js 的记账结果），
 * 所以能一起验到 preload 桥、渲染逻辑、排版有没有问题。
 *
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS electron tools/diag-settings-usage.js
 *
 * 跑完会在 .shots/settings-usage.png 留一张截图，并把卡片文字打到 stdout。
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '.shots');
const usage = require(path.join(ROOT, 'src', 'usage.js'));

/* 编几条账：一条有默认价、一条没价、一条用配置价，正好覆盖三种显示分支 */
usage.record({ model: 'deepseek-chat', promptTokens: 18234, completionTokens: 612, cfg: {} });
usage.record({ model: 'deepseek-chat', promptTokens: 24110, completionTokens: 980, cfg: {} });
usage.record({ model: 'gpt-5-unknown', promptTokens: 900, completionTokens: 300, cfg: {} });
usage.record({
  model: 'qwen-plus',
  promptTokens: 500000,
  completionTokens: 120000,
  cfg: { prices: { qwen: { in: 0.8, out: 2 } } }
});
usage.flush();

const FAKE_CONFIG = {
  enabled: true,
  apiKey: 'sk-test-1234',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  maxTokens: 600,
  maskedKey: 'sk-****1234'
};

// 处理器在**模块顶层**注册（真实 main.js 也是 require 时就注册），
// 免得渲染层比 whenReady 先跑，拿到一个"没有处理器"的假阴性。
ipcMain.handle('llm:get-config', () => FAKE_CONFIG);
ipcMain.handle('llm:save-config', () => ({ ok: true }));
ipcMain.handle('llm:test', () => ({ ok: true, detail: '假数据' }));
ipcMain.handle('llm:balance', () => ({ ok: false, unsupported: true, error: '诊断模式不查余额' }));
ipcMain.handle('pet:privilege', () => ({ ok: true, known: true, admin: true }));
ipcMain.handle('pet:privilege-switch', () => ({ ok: false, error: '诊断模式' }));
ipcMain.handle('settings:close', () => {});
ipcMain.handle('llm:usage', () => usage.today({ prices: { qwen: { in: 0.8, out: 2 } } }));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 460,
    height: 780,
    show: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(ROOT, 'src', 'settings-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.setMenuBarVisibility(false);
  // 渲染层的报错也打出来，别让问题藏在暗处
  win.webContents.on('console-message', (e, level, msg) => {
    if (level >= 2) console.log('  [渲染层]', msg);
  });
  await win.loadFile(path.join(ROOT, 'src', 'settings.html'));

  // 等渲染层的 bind() 把首屏数据填完
  await new Promise((r) => setTimeout(r, 1200));

  const dump = async (tag) => {
    const r = await win.webContents.executeJavaScript(`(() => {
      const t = (id) => { const e = document.getElementById(id); return e ? e.textContent.trim() : '<缺元素 ' + id + '>'; };
      const sub = document.getElementById('usageSub');
      const card = document.querySelector('.usage');
      return {
        main: t('usageMain'), sub: sub.textContent.trim(),
        balance: t('balanceMain'),
        permBadge: t('permBadge'),
        cardH: Math.round(card.getBoundingClientRect().height),
        btn: !!document.getElementById('btnUsage'),
        scrollH: document.querySelector('.body').scrollHeight,
        clientH: document.querySelector('.body').clientHeight,
        // 文字有没有被裁：内容比盒子高就是裁了
        subClip: sub.scrollHeight > sub.clientHeight + 1
          ? '是（' + sub.scrollHeight + ' > ' + sub.clientHeight + '）'
          : '否（' + sub.scrollHeight + 'px / ' + sub.clientHeight + 'px）'
      };
    })()`);
    console.log(`\n[${tag}]`);
    console.log('  今日花费 :', JSON.stringify(r.main));
    console.log('  副标题   :', JSON.stringify(r.sub));
    console.log('  卡片高度 :', r.cardH, 'px   刷新按钮:', r.btn);
    console.log('  副标题裁字:', r.subClip);
    console.log('  内容溢出 :', r.scrollH > r.clientH ? `是（${r.scrollH} > ${r.clientH}，靠滚动看，正常）` : '否');
    console.log('  （对照）额度卡片:', JSON.stringify(r.balance), ' 权限徽章:', JSON.stringify(r.permBadge));
    return r;
  };

  const first = await dump('首屏（打开就显示）');

  // 点一下「刷新」，确认按钮接对了、且不会把卡片打回初始态
  await win.webContents.executeJavaScript(`document.getElementById('btnUsage').click()`);
  await new Promise((r) => setTimeout(r, 400));
  const afterClick = await dump('点「刷新」之后');

  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
  const shot = path.join(OUT, 'settings-usage.png');
  const img = await win.webContents.capturePage();
  fs.writeFileSync(shot, img.toPNG());
  console.log('\n截图:', shot);

  // 自清理：这些账是编出来的，别留在用户的真账本里
  usage.reset();
  try { fs.unlinkSync(usage.LEDGER); } catch (e) {}
  console.log('已清掉诊断用的假账（.pet-usage.json 不存在才算干净）');

  const pass = first.main.indexOf('¥') === 0 && afterClick.main === first.main
    && first.btn && first.permBadge.indexOf('当前') === 0 && first.subClip.indexOf('否') === 0;
  console.log(pass ? '\n✅ 通过' : '\n❌ 有问题，看上面');
  app.exit(pass ? 0 : 1);
});
