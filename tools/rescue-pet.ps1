# 桌面宠物急救：结束卡住的实例、清掉被占坏的 GPU 缓存、重新启动。
#
# 什么时候需要它：
#   宠物"消失了"但端口还在响应 —— 多半是渲染进程被挤崩了（RENDER-GONE / CHILD-GONE GPU killed）。
#   窗口是 transparent 的，渲染一死就变成完全透明的"空窗"，看起来像退出了。
#   常见诱因：别的 Electron 脚本用同一个 userData 目录启动了（本项目 tools/ 下的预览脚本
#   必须像 screen-snap.js 那样先 app.setPath('userData', 临时目录)）。
#
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File tools\rescue-pet.ps1
# 会弹一次 UAC（清理别的进程需要管理员权限）。

param([switch]$Elevated)

$root = Split-Path -Parent $PSScriptRoot
$exe  = Join-Path $root 'node_modules\electron\dist\electron.exe'
$log  = Join-Path $root '.rescue-pet.log'
$ud   = Join-Path $env:APPDATA 'alice-maid-pet'

function Log([string]$m) {
    try { ("{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) | Out-File -FilePath $log -Append -Encoding utf8 } catch { }
}

if (-not (Test-Path $exe)) { Log "找不到 electron: $exe"; exit 1 }

$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $isAdmin -and -not $Elevated) {
    Log '申请提权重跑'
    $arg = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Elevated' -f $PSCommandPath
    try {
        Start-Process 'powershell.exe' -ArgumentList $arg -Verb RunAs -ErrorAction Stop | Out-Null
        exit 0
    } catch {
        Log "提权被取消：$($_.Exception.Message)"
        exit 1
    }
}

Log "=== 开始急救（管理员）==="

# 1. 结束所有 electron（包括被杀崩后卡住的）
$procs = @(Get-Process electron -ErrorAction SilentlyContinue)
Log "发现 electron 进程 $($procs.Count) 个"
foreach ($p in $procs) {
    try { $p.Kill(); Log "已结束 PID $($p.Id)" }
    catch { Log "结束 PID $($p.Id) 失败：$($_.Exception.Message)" }
}
for ($i = 0; $i -lt 20; $i++) {
    if (@(Get-Process electron -ErrorAction SilentlyContinue).Count -eq 0) { break }
    Start-Sleep -Milliseconds 300
}
$left = @(Get-Process electron -ErrorAction SilentlyContinue).Count
if ($left -gt 0) { Log "⚠ 仍有 $left 个进程没结束，可能需要重启电脑" }

# 2. 清掉可能被写坏的缓存目录（Electron 会自己重建，删了没有副作用）
$targets = @('GPUCache', 'ShaderCache', 'GrShaderCache', 'Code Cache',
             'DawnGraphiteCache', 'DawnWebGPUCache', 'blob_storage', 'Session Storage', 'lockfile')
foreach ($name in $targets) {
    $p = Join-Path $ud $name
    if (Test-Path $p) {
        try { Remove-Item $p -Recurse -Force -ErrorAction Stop; Log "已清理 $name" }
        catch { Log "清理 $name 失败：$($_.Exception.Message)" }
    }
}

# 3. 重新启动（ShellExecute = 等价双击，不挂在脚本的进程树上）
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Remove-Item Env:\NODE_OPTIONS -ErrorAction SilentlyContinue
try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.Arguments = '"' + $root + '"'
    $psi.WorkingDirectory = $root
    $psi.UseShellExecute = $true
    [void][System.Diagnostics.Process]::Start($psi)
    Log '已重新启动宠物'
} catch {
    Log "启动失败：$($_.Exception.Message)"
    exit 1
}
