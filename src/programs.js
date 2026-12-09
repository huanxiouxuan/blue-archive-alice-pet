/* 这台电脑上装了哪些程序 —— 给"打开任意程序"用的索引。
 *
 * 为什么需要它：原来的「打开 X」只认 pet.config.json 里的 apps 白名单，
 * 老师想开个没登记过的程序就只能自己去手改配置。现在改成：
 * 从**开始菜单 + Get-StartApps + 注册表 App Paths** 建一份清单，说名字就能开。
 *
 * 数据来源（三条都要，各补各的坑）：
 *   1. 开始菜单的 .lnk：中文名最全（"网易云音乐"就是这里来的）
 *   2. Get-StartApps：UWP / 商店应用没有 exe，只能用 AppID 通过 shell:AppsFolder 启动
 *   3. App Paths 注册表：很多命令行工具、游戏只在这里注册（有 exe 但没有开始菜单项）
 *
 * 关键约束：
 *   ★ 只用 PowerShell + 零 npm 依赖（和 procs.js 一致），不许引第三方解析库
 *   ★ 建索引要 3~8 秒，**绝不能在聊天线程里同步等**：先读盘上的旧缓存，
 *     后台重建，重建完替换。第一次没缓存时 ensure() 才等待。
 *   ★ 落盘缓存 24 小时；老师装了新程序不想等一天就点托盘「重新扫描程序」。
 *   ★ 中文输出必须显式 UTF-8，否则 PowerShell 5.1 会把名字写成 "???"（同 procs.js）
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PS_TIMEOUT = 30000;
const MAX_BUFFER = 16 * 1024 * 1024;
const CACHE_TTL = 24 * 60 * 60 * 1000;

/* 明显不是"程序"的条目：卸载器、说明、官网链接之类。
   留着只会让"打开 XX"匹配到垃圾，宁可少几条。 */
const NOISE = /(卸载|uninstall|修复|repair|readme|说明|帮助|help|文档|documentation|许可|license|更新程序|updater?$|官网|website|support|技术支持|cmd ?prompt?快捷)/i;

const PS_SCAN = [
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$items = New-Object System.Collections.ArrayList',
  '$roots = @("$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs", "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs")',
  '$sh = New-Object -ComObject WScript.Shell',
  'foreach ($r in $roots) {',
  '  if (-not (Test-Path -LiteralPath $r)) { continue }',
  '  Get-ChildItem -LiteralPath $r -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {',
  '    $t = ""',
  '    try { $t = [string]$sh.CreateShortcut($_.FullName).TargetPath } catch { $t = "" }',
  '    [void]$items.Add([pscustomobject]@{ name = $_.BaseName; kind = "lnk"; target = $_.FullName; exe = $t })',
  '  }',
  '}',
  'try {',
  '  Get-StartApps -ErrorAction Stop | ForEach-Object {',
  '    [void]$items.Add([pscustomobject]@{ name = [string]$_.Name; kind = "appid"; target = [string]$_.AppID; exe = "" })',
  '  }',
  '} catch {}',
  '$keys = @(',
  '  "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*",',
  '  "HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*",',
  '  "HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*"',
  ')',
  'foreach ($k in $keys) {',
  '  Get-ItemProperty -Path $k -ErrorAction SilentlyContinue | ForEach-Object {',
  '    $exe = [string]$_.\'(default)\'',
  '    if ($exe) {',
  '      $exe = $exe.Trim().Trim([char]34)',
  '      $nm = [System.IO.Path]::GetFileNameWithoutExtension($_.PSChildName)',
  '      [void]$items.Add([pscustomobject]@{ name = $nm; kind = "exe"; target = $exe; exe = $exe })',
  '    }',
  '  }',
  '}',
  'ConvertTo-Json -InputObject @($items) -Compress -Depth 3'
].join('\r\n');

let cacheFile = '';
let mem = null; // { at, entries }
let building = null;

function norm(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/\.lnk$/, '')
    .replace(/[\s\u3000\-_·・.]+/g, '');
}

function init(root) {
  cacheFile = path.join(root || process.cwd(), '.pet-programs.json');
  // 先用盘上的旧缓存顶上：启动瞬间就能"打开 XX"，不用等后台扫完
  const disk = readDisk();
  if (disk) mem = disk;
}

function readDisk() {
  if (!cacheFile) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (!raw || !Array.isArray(raw.entries)) return null;
    return { at: Number(raw.at) || 0, entries: raw.entries.map(decorate).filter(Boolean) };
  } catch (e) {
    return null;
  }
}

function decorate(e) {
  if (!e || !e.name) return null;
  const name = String(e.name).trim();
  if (!name || NOISE.test(name)) return null;
  const kind = e.kind === 'appid' ? 'appid' : e.kind === 'exe' ? 'exe' : 'lnk';
  const target = String(e.target || '').trim();
  if (!target) return null;
  const exe = String(e.exe || '').trim();
  return {
    name,
    kind,
    target,
    exe,
    normName: norm(name),
    normExe: exe ? norm(path.basename(exe)) : ''
  };
}

/** 起一次 PowerShell 把清单拿回来（3~8 秒）。失败返回 { ok:false }，绝不抛。 */
function scan() {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCAN],
      { windowsHide: true, timeout: PS_TIMEOUT, maxBuffer: MAX_BUFFER, encoding: 'utf8' },
      (err, stdout) => {
        const raw = String(stdout || '').trim();
        if (!raw) {
          return resolve({ ok: false, reason: `扫描程序失败：${(err && err.message) || '没有输出'}` });
        }
        let data;
        try {
          data = JSON.parse(raw);
        } catch (e) {
          return resolve({ ok: false, reason: '程序清单解析失败（PowerShell 输出不是 JSON）' });
        }
        const list = (Array.isArray(data) ? data : [data]).map(decorate).filter(Boolean);

        // 同名同目标去重；同名的多条只留第一条（开始菜单的 lnk 优先，中文名最准）
        const seen = new Set();
        const entries = [];
        for (const e of list) {
          const key = e.normName + '|' + e.target.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          entries.push(e);
        }
        resolve({ ok: true, entries });
      }
    );
  });
}

/**
 * 确保有一份可用清单。
 * - 内存/盘上有（哪怕过期）→ 立刻返回，过期就顺手在后台重建
 * - 完全没有 → 等这次扫描（第一次启动会慢 3~8 秒）
 */
function ensure(opts) {
  const o = opts || {};
  const stale = !mem || Date.now() - mem.at > CACHE_TTL;
  if (mem && !o.force) {
    if (stale) refresh();
    return Promise.resolve({ ok: true, entries: mem.entries, stale: true });
  }
  return refresh().then((r) => (r.ok ? { ok: true, entries: mem ? mem.entries : [] } : r));
}

/** 后台重建；正在建就复用一个 promise，别开两个 PowerShell */
function refresh() {
  if (building) return building;
  building = scan()
    .then((r) => {
      if (!r.ok) return r;
      mem = { at: Date.now(), entries: r.entries };
      try {
        if (cacheFile) {
          fs.writeFileSync(
            cacheFile,
            JSON.stringify({ at: mem.at, entries: r.entries.map((e) => ({ name: e.name, kind: e.kind, target: e.target, exe: e.exe })) }),
            'utf8'
          );
        }
      } catch (e) {
        // 写不进去也不影响使用，只是下次启动要重扫
      }
      return { ok: true, count: r.entries.length };
    })
    .finally(() => {
      building = null;
    });
  return building;
}

function all() {
  return mem ? mem.entries : [];
}

function ready() {
  return !!(mem && mem.entries.length);
}

/** 按名字找程序（同步，只查内存）。返回按匹配度排序的候选。 */
function find(query, limit) {
  const q = norm(query);
  if (!q || q.length < 1) return [];
  const out = [];
  for (const e of all()) {
    const n = e.normName;
    let score = 0;
    if (n === q) score = 100;
    else if (e.normExe && e.normExe === q) score = 96;
    else if (n.startsWith(q)) score = 88 - Math.min(12, (n.length - q.length) * 2);
    else if (e.normExe && e.normExe.startsWith(q)) score = 80 - Math.min(12, (e.normExe.length - q.length) * 2);
    else if (n.includes(q)) score = 70 - Math.min(20, (n.length - q.length) * 2);
    else if (e.normExe && e.normExe.includes(q)) score = 62 - Math.min(20, (e.normExe.length - q.length) * 2);
    else if (q.includes(n) && n.length >= 2) score = 55;
    if (score > 0) out.push({ name: e.name, kind: e.kind, target: e.target, exe: e.exe, score });
  }
  out.sort((a, b) => b.score - a.score || a.name.length - b.name.length);
  // 同名去重（开始菜单和 Get-StartApps 会重复），保留分数最高那条
  const seen = new Set();
  const top = [];
  for (const it of out) {
    const k = norm(it.name);
    if (seen.has(k)) continue;
    seen.add(k);
    top.push(it);
    if (top.length >= (limit || 5)) break;
  }
  return top;
}

/** 这条路径是不是索引里真实存在的程序（模型给路径时用它把关）
 *
 * ★ 必须比**完整路径**，不能只比文件名：索引里有 Notepad.exe（商店版）时，
 *   只比文件名会让 C:\随便哪里\Notepad.exe 也"合法"——那就等于放行任意 exe。
 */
function hasPath(p) {
  const want = normPath(p);
  if (!want) return false;
  return all().some((e) => {
    if (e.exe && normPath(e.exe) === want) return true;
    if (e.kind === 'lnk' && normPath(e.target) === want) return true;
    return false;
  });
}

function normPath(p) {
  return String(p == null ? '' : p)
    .trim()
    .replace(/^"|"$/g, '')
    .replace(/\//g, '\\')
    .toLowerCase();
}

function stats() {
  return { ready: ready(), count: all().length, at: mem ? mem.at : 0, file: cacheFile };
}

module.exports = { init, ensure, refresh, find, all, ready, hasPath, stats, norm, CACHE_TTL };
