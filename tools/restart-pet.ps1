# 关掉正在运行的桌面宠物，然后以管理员权限重新启动它。
#
# 由桌面的「桌面宠物」快捷方式调用（powershell -WindowStyle Hidden -File 本脚本），
# 点快捷方式不会闪黑框。
#
# 流程：
#   0. 自己不是管理员 → 立刻申请提权（只弹这一次 UAC），提权后重跑本脚本
#   1. 找到本项目的主进程
#   2. 结束它，等它真正退出（否则新实例会被单实例锁顶掉，静默退出、什么也不发生）
#   3. 用 ShellExecute 重新启动（等价双击，不挂在控制台上）→ 新宠物继承管理员权限
#
# 为什么必须提权：AALC（边狱巴士）的清单写死 requireAdministrator，Windows 的 UIPI
# 不允许普通权限进程往管理员窗口投递鼠标事件，所以宠物必须是管理员才能点它的按钮。
#
# 查找主进程的坑：宠物以管理员运行时，普通权限读不到它的 CommandLine（返回空），
# 只按命令行匹配会「看不见它」，于是新实例被锁挡掉、退出码 0。
# 这里对读不到命令行的主进程做兜底：用 --type= 子进程的 ParentProcessId 反推。
#
# 排查问题看项目根目录的 .restart-pet.log。

param([switch]$Elevated, [switch]$DryRun)

$root = Split-Path -Parent $PSScriptRoot
$exe  = Join-Path $root 'node_modules\electron\dist\electron.exe'
$log  = Join-Path $root '.restart-pet.log'

function Write-Log([string]$msg) {
    try {
        ("{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg) |
            Out-File -FilePath $log -Append -Encoding utf8
    } catch { }
}

function Get-PetProcs {
    $all = @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue)
    $ids = @{}
    foreach ($p in $all) {
        $cmd = [string]$p.CommandLine
        if ($cmd.Length -gt 0 -and $cmd.Contains($root)) {
            if ($cmd -notlike '*--type=*') {
                $ids[[int]$p.ProcessId] = $true          # 主进程命令行可读
            } else {
                $ids[[int]$p.ParentProcessId] = $true    # 子进程 → 反推主进程
            }
        }
    }
    # 兜底：命令行和子进程都读不到时（管理员实例 + 普通权限脚本，UIPI 会挡住），
    # 改问 TCP —— 主进程独占监听 47653，占着这个端口的 electron.exe 就是它。
    # 这条判据不依赖任何权限，比命令行反推可靠。
    try {
        $conn = Get-NetTCPConnection -LocalPort 47653 -State Listen -ErrorAction SilentlyContinue
        foreach ($c in @($conn)) {
            if ($c -and $c.OwningProcess) { $ids[[int]$c.OwningProcess] = $true }
        }
    } catch { }
    @($all | Where-Object { $ids.ContainsKey([int]$_.ProcessId) })
}

if (-not (Test-Path $exe)) {
    Write-Log "找不到 electron.exe：$exe"
    exit 1
}

$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if ($DryRun) {
    $who = if ($isAdmin) { '管理员' } else { '普通（真跑时会先申请管理员）' }
    Write-Host ("当前权限     : $who")
    $old = @(Get-PetProcs)
    if ($old.Count) {
        Write-Host ("识别到主进程 : " + (($old.ProcessId) -join ', '))
    } else {
        Write-Host '识别到主进程 : 没有在运行'
    }
    exit 0
}

# ── 0. 先把自己提成管理员 ─────────────────────────────
# 提权请求被取消时【不】动现有宠物：宁可什么都没发生，也不要留下「旧的关了、新的没起来」。
if (-not $isAdmin -and -not $Elevated) {
    Write-Log '当前不是管理员，申请提权重跑'
    $arg = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Elevated' -f $PSCommandPath
    try {
        Start-Process 'powershell.exe' -ArgumentList $arg -Verb RunAs -ErrorAction Stop | Out-Null
        exit 0
    } catch {
        Write-Log "提权被取消，本次不重启（宠物保持原样）：$($_.Exception.Message)"
        exit 1
    }
}

# ── 1. 关掉旧实例 ─────────────────────────────────────
$old = @(Get-PetProcs)
foreach ($p in $old) {
    try {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
        Write-Log "已结束旧实例 PID $($p.ProcessId)"
    } catch {
        Write-Log "结束 PID $($p.ProcessId) 失败：$($_.Exception.Message)"
    }
}

# ── 2. 等旧实例真正退出 ───────────────────────────────
for ($i = 0; $i -lt 40; $i++) {
    if (@(Get-PetProcs).Count -eq 0) { break }
    Start-Sleep -Milliseconds 200
}
Start-Sleep -Milliseconds 300

# ── 3. 重新启动（继承当前的管理员权限）────────────────
# 先清掉会干扰 Electron 的环境变量：
#   ELECTRON_RUN_AS_NODE=1 → electron.exe 会当纯 Node 跑，main.js 里 ipcMain 变 undefined，直接崩。
#   NODE_OPTIONS           → 可能带 --require 预加载外部模块。
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Remove-Item Env:\NODE_OPTIONS -ErrorAction SilentlyContinue

# UseShellExecute = true 等价于在资源管理器里双击：新进程不继承本脚本的控制台，
# 所以不会出现「关掉窗口把宠物带走」的问题。
try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.Arguments = '"' + $root + '"'
    $psi.WorkingDirectory = $root
    $psi.UseShellExecute = $true
    $psi.WindowStyle = 'Normal'
    [void][System.Diagnostics.Process]::Start($psi)
    $who = if ($isAdmin) { '管理员' } else { '普通' }
    Write-Log "已重新启动（权限：$who）"
    exit 0
} catch {
    Write-Log "启动失败：$($_.Exception.Message)"
    exit 1
}
