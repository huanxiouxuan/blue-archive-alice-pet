# 以管理员身份启动桌面宠物（爱丽丝）。
#
# 为什么需要管理员：AALC 的清单写死 requireAdministrator，它一定是管理员进程；
# Windows 不允许普通权限进程往管理员窗口注入鼠标事件（UIPI 会静默丢弃），
# 所以“让爱丽丝点 Link Start”要求爱丽丝自己也是管理员。
# 宠物以管理员启动后，它启动的 AALC、点击脚本都继承管理员权限，全程不再弹 UAC。
#
# 注意：宠物是单实例的。如果还有一个「普通权限」的旧实例在跑，
# 新启动的管理员实例会立刻被单实例锁顶掉。
# 这里【不会】自动杀掉旧实例 —— 上一版那样做会在弹 UAC 之前就把宠物杀掉，
# 一旦你取消 UAC，桌面上就什么都不剩了。要强杀请加 -Force。

param([switch]$DryRun, [switch]$Force, [switch]$NoAdmin)

$root = Split-Path -Parent $PSScriptRoot
$exe  = Join-Path $root 'node_modules\electron\dist\electron.exe'

if (-not (Test-Path $exe)) {
    Write-Host '没找到 electron，先在项目目录执行：npm install' -ForegroundColor Red
    if (-not $DryRun) { Read-Host '按回车退出' | Out-Null }
    exit 1
}

# 正在运行的宠物主进程（排除 --type= 的渲染/GPU 子进程）
$old = @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
         Where-Object { $_.CommandLine -and $_.CommandLine -like "*$root*" -and $_.CommandLine -notlike "*--type=*" })

$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
# -NoAdmin 是「退出管理员模式」用的：普通权限启动，不申请 UAC。
# 注意它只能由**本来就是普通权限**的进程调用（我们借 explorer.exe 做到），
# 否则子进程会继承管理员令牌，加不加 -Verb 都一样是管理员。
$verb = if ($NoAdmin) { $null } elseif ($isAdmin) { 'Open' } else { 'RunAs' }
$oldIds = if ($old.Count) { ($old.ProcessId -join ', ') } else { '没有' }
$oldHow = if ($Force) { '会先关掉' } else { '需你手动退出，或用 -Force' }
$oldDesc = if ($old.Count) { $oldIds + '（' + $oldHow + '）' } else { '没有' }

if ($DryRun) {
    Write-Host ("项目根   : " + $root)
    Write-Host ("electron : " + $exe)
    Write-Host ("当前权限 : " + $(if ($isAdmin) { '已是管理员' } else { '普通权限（启动时会弹一次 UAC）' }))
    Write-Host ("旧实例   : " + $oldDesc)
    Write-Host ("启动方式 : " + $(if ($verb) { '-Verb ' + $verb } else { '不加 -Verb（继承调用者权限）' }))
    exit 0
}

if ($old.Count -gt 0 -and -not $Force) {
    Write-Host ("宠物正在运行（PID " + $oldIds + "）。" ) -ForegroundColor Yellow
    Write-Host '请在托盘/右键菜单里选「退出」，然后再运行本脚本；' -ForegroundColor Yellow
    Write-Host '或者加 -Force 参数让我直接关掉它：' -ForegroundColor Yellow
    Write-Host ('  powershell -NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Force') -ForegroundColor DarkGray
    Write-Host ''
    Write-Host '（不擅自杀进程，是因为上一版会在弹 UAC 之前就把宠物杀掉：' -ForegroundColor DarkGray
    Write-Host '  你一旦取消 UAC，就什么都不会剩下。）' -ForegroundColor DarkGray
    Read-Host '按回车关闭' | Out-Null
    exit 0
}

if ($old.Count -gt 0) {
    Write-Host ("按 -Force 要求，先关掉正在运行的宠物（PID " + $oldIds + "）…") -ForegroundColor Yellow
    foreach ($p in $old) {
        try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop }
        catch { Write-Host ("关不掉 PID " + $p.ProcessId + "：" + $_.Exception.Message) -ForegroundColor Red }
    }
    Start-Sleep -Milliseconds 900
}

if ($NoAdmin) {
    Write-Host '以普通权限启动爱丽丝（不申请管理员权限）…' -ForegroundColor Green
}
elseif ($isAdmin) { Write-Host '以管理员权限启动爱丽丝…' }
else {
    Write-Host '需要管理员权限，正在申请 UAC（就这一次，之后不再问）…' -ForegroundColor Yellow
    Write-Host '如果弹窗里鼠标点「是」没反应，用键盘：Alt+Y（是）或 Tab 选中按钮再按回车。' -ForegroundColor Cyan
}

# 关键：不能直接 Start-Process electron.exe —— 那样 GUI 进程会挂在当前控制台上，
# 关掉这个黑窗口就把宠物一起带走了（踩过）。改走 cmd 的 start：
# start 相当于双击，子进程不继承控制台，窗口关掉宠物也活着。
function Start-PetDetached([string]$Verb) {
    $inner = '/c start "" "' + $exe + '" "' + $root + '"'
    $sp = @{ FilePath = $env:ComSpec; ArgumentList = $inner; WorkingDirectory = $root; ErrorAction = 'Stop' }
    if ($Verb) { $sp.Verb = $Verb }
    Start-Process @sp | Out-Null
}

try {
    Start-PetDetached $verb
    Write-Host '已启动，这个窗口可以关掉了（宠物不会跟着退）。' -ForegroundColor Green
} catch {
    Write-Host ('提权没成：' + $_.Exception.Message) -ForegroundColor Red
    Write-Host '退回普通权限启动，至少宠物还在。' -ForegroundColor Yellow
    Start-PetDetached $null
}
Start-Sleep -Milliseconds 1200
