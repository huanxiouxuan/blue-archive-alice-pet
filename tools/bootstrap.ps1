# 首次运行自动准备运行环境（Node.js + electron 依赖）
#
# 为什么需要这个脚本：
#   发布版不带 node_modules（370MB，且是平台相关的），新用户双击 Start-Pet.bat
#   如果直接进 start-pet.ps1，只会看到一句"没找到 electron，请执行 npm install" ——
#   而多数人根本不知道 npm 是什么。这里把这一步自动化。
#
# 做三件事：
#   1. 已经装好 → 原样交给 start-pet.ps1（行为和你自己电脑上一模一样，不多做任何事）
#   2. 没装 → 找 Node.js；找不到就下便携版到 .runtime\（不装到系统、不碰 PATH、不需要管理员）
#   3. 装依赖 → npm install（走国内镜像，否则 Electron 二进制从 GitHub 下会卡很久）
#
# 设计取舍：
#   - 便携版 Node 而不是"引导用户去官网下载"：少一步就少一半人放弃。
#   - 只下 zip 解压，不跑安装程序：不写注册表、不需要管理员、删 .runtime 就干净卸载。
#   - 失败一律停下来说清楚，不静默重试：首次安装卡住时用户最需要知道"卡在哪一步"。

param([switch]$DryRun, [switch]$NoLaunch)

$ErrorActionPreference = 'Stop'

$root    = Split-Path -Parent $PSScriptRoot
$exe     = Join-Path $root 'node_modules\electron\dist\electron.exe'
$runtime = Join-Path $root '.runtime'
$nodeDir = Join-Path $runtime 'node'
$nodeExe = Join-Path $nodeDir 'node.exe'
$npmCmd  = Join-Path $nodeDir 'npm.cmd'

function Write-Step([string]$text) {
    Write-Host ''
    Write-Host ('  ' + $text) -ForegroundColor Cyan
}

function Fail([string]$what, [string]$hint) {
    Write-Host ''
    Write-Host ('  [失败] ' + $what) -ForegroundColor Red
    if ($hint) { Write-Host ('         ' + $hint) -ForegroundColor Yellow }
    Write-Host ''
    # 非交互环境下 Read-Host 会抛异常，别让它盖掉真正的错误信息
    if (-not $DryRun) {
        try { Read-Host '按回车退出' | Out-Null } catch { }
    }
    exit 1
}

# ── DryRun：只报告状态，不安装也不启动（要放在"已装好就直接启动"之前，
#    否则在装好的机器上 DryRun 会真的把宠物拉起来）──
if ($DryRun) {
    Write-Host ''
    Write-Host '  [DryRun] 只检查，不下载、不安装、不启动：' -ForegroundColor Yellow
    Write-Host ('    electron  : ' + $(if (Test-Path $exe) { '已存在（会直接启动）' } else { '缺失，需要安装' }))
    $sys = Get-Command node -ErrorAction SilentlyContinue
    Write-Host ('    系统 Node : ' + $(if ($sys) { $sys.Source } else { '没有，将下载便携版' }))
    Write-Host ('    便携 Node : ' + $(if (Test-Path $nodeExe) { $nodeExe } else { '尚未下载' }))
    Write-Host ('    安装目录  : ' + $root)
    exit 0
}

# ── 已经装好：不再多做任何事，直接走原来的启动逻辑 ──
if (Test-Path $exe) {
    & (Join-Path $PSScriptRoot 'start-pet.ps1')
    exit $LASTEXITCODE
}

Write-Host ''
Write-Host '  ════════════════════════════════════════' -ForegroundColor Cyan
Write-Host '   女仆爱丽丝 · 首次运行' -ForegroundColor Cyan
Write-Host '   需要先准备运行环境，只有这一次。' -ForegroundColor Gray
Write-Host '  ════════════════════════════════════════' -ForegroundColor Cyan

# ══════════════════════ 第一步：找 node 与 npm ══════════════════════

function Resolve-Node {
    $n = Get-Command node -ErrorAction SilentlyContinue
    $m = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $m) { $m = Get-Command npm -ErrorAction SilentlyContinue }

    # 1. 系统里已装的（大多数开发者属于这种）
    if ($n -and $m) {
        return @{ node = $n.Source; npm = $m.Source; kind = '系统已安装' }
    }

    # 2. 以前跑本脚本下过的便携版
    if ((Test-Path $nodeExe) -and (Test-Path $npmCmd)) {
        return @{ node = $nodeExe; npm = $npmCmd; kind = '便携版（之前下载过）' }
    }

    return $null
}

# ══════════════════════ 第二步：需要时下载便携版 Node ══════════════════════

function Install-PortableNode {
    $ver  = 'v22.14.0'
    $arch = 'win-x64'
    $name = "node-$ver-$arch"
    $zip  = Join-Path $env:TEMP ($name + '.zip')

    # 先国内镜像，失败再回退官方源
    $urls = @(
        "https://npmmirror.com/mirrors/node/$ver/$name.zip",
        "https://nodejs.org/dist/$ver/$name.zip"
    )

    if (-not (Test-Path $runtime)) { New-Item -ItemType Directory -Path $runtime -Force | Out-Null }

    $ok = $false
    foreach ($url in $urls) {
        try {
            Write-Host ('    来源：' + $url) -ForegroundColor DarkGray
            Write-Host '    正在下载…' -NoNewline
            $wc = New-Object System.Net.WebClient
            $wc.Headers.Add('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')
            $wc.DownloadFile($url, $zip)
            $mb = [math]::Round((Get-Item $zip).Length / 1MB, 1)
            Write-Host (' 完成（' + $mb + ' MB）') -ForegroundColor Green
            $ok = $true
            break
        } catch {
            Write-Host ' 失败' -ForegroundColor Red
            Write-Host ('      ' + $_.Exception.Message) -ForegroundColor DarkGray
        }
    }
    if (-not $ok) {
        Fail 'Node.js 下载失败' '检查网络后重试；或自己装一个 Node.js 22 及以上版本，再双击 Start-Pet.bat'
    }

    Write-Host '    正在解压…' -NoNewline
    $tmp = Join-Path $runtime '_unzip'
    if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }

    # ★ 不用 Expand-Archive：PS 5.1 上它解这个包会抛 IndexOutOfRangeException
    #   （实测，错误还被算到后面的 Write-Host 上，极难查）。直接调 .NET 的
    #   ZipFile，同一个包没问题，且异常信息干净。
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop
        [System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $tmp)
    } catch {
        Write-Host ' 失败' -ForegroundColor Red
        $m = '未知错误'
        if ($_.Exception -and $_.Exception.Message) { $m = [string]$_.Exception.Message }
        Fail ('解压失败：' + $m) '可能是磁盘空间不足，或下载的包不完整。删掉 .runtime 目录后重试'
    }

    try {
        if (Test-Path $nodeDir) { Remove-Item $nodeDir -Recurse -Force }
        New-Item -ItemType Directory -Path $nodeDir -Force | Out-Null
        # zip 内部有一层 node-vXX-win-x64\，把里面的内容提上来
        $inner = Join-Path $tmp $name
        if (-not (Test-Path $inner)) {
            $inner = $tmp   # 有的包没有外层目录，直接就是文件
        }
        Get-ChildItem -Path $inner | Move-Item -Destination $nodeDir -Force
    } catch {
        Write-Host ' 失败' -ForegroundColor Red
        $m = '未知错误'
        if ($_.Exception -and $_.Exception.Message) { $m = [string]$_.Exception.Message }
        Fail ('整理解压结果失败：' + $m) '删掉 .runtime 目录后重试'
    } finally {
        if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
        if (Test-Path $zip) { Remove-Item $zip -Force -ErrorAction SilentlyContinue }
    }
    Write-Host ' 完成' -ForegroundColor Green

    if (-not (Test-Path $nodeExe)) { Fail '解压后没找到 node.exe' '删掉 .runtime 目录再重试' }
}

# ══════════════════════ 主流程 ══════════════════════

$resolved = Resolve-Node
if ($resolved) {
    Write-Step ('[1/3] 找到 Node.js：' + $resolved.kind)
} else {
    Write-Step '[1/3] 没找到 Node.js，正在下载便携版（约 30MB，不装进系统）'
    Install-PortableNode
    # 便携版解压出来的 node.exe 和 npm.cmd 在同一个目录
    $env:Path = $nodeDir + ';' + $env:Path
    $resolved = @{ node = $nodeExe; npm = $npmCmd; kind = '便携版' }
    Write-Host ('    已就绪：' + $nodeDir) -ForegroundColor DarkGray
}

Write-Step '[2/3] 检查依赖'

# ★ Electron 的二进制默认从 GitHub 下载，国内经常几十 KB/s 甚至超时。
#   换成镜像后同一台机器基本能跑满带宽；npm 包本身也走镜像。
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
$npmArgs = @('install', '--no-audit', '--no-fund', '--registry=https://registry.npmmirror.com')

Write-Host '    正在安装（首次约 2-5 分钟，取决于网速）…' -ForegroundColor Yellow
Write-Host '    请不要关闭这个窗口。' -ForegroundColor Yellow
Write-Host ''

Push-Location $root
try {
    & $resolved.npm @npmArgs
    $code = $LASTEXITCODE
} catch {
    Pop-Location
    Fail ('npm install 出错：' + $_.Exception.Message) '把上面的错误信息发给我，或手动在项目目录执行：npm install'
}
Pop-Location

if ($code -ne 0) {
    Fail ('npm install 返回错误码 ' + $code) '常见原因：网络不稳、公司代理拦截、磁盘空间不足。删掉 node_modules 重试一次'
}

# ══════════════════════ 补下载 Electron 本体 ══════════════════════
# ★ 实测：npm install 只装了 13 个 npm 包，electron 自己的 postinstall
#   （下载 250MB 的 dist）**没有执行**，而且 npm 还返回 0，看起来像成功。
#   原因可能是 npm 版本策略、代理、或 install script 被静默跳过 —— 不管哪种，
#   用户看到的就是"装完了但打不开"。所以这里不信 postinstall，装完自己验一次，
#   缺了就手动跑 electron/install.js 补上。这一步很关键，别删。
if (-not (Test-Path $exe)) {
    $installJs = Join-Path $root 'node_modules\electron\install.js'
    if (Test-Path $installJs) {
        Write-Host ''
        Write-Host '    npm 没有自动下载 electron 本体（约 250MB），正在补下载…' -ForegroundColor Yellow
        Write-Host '    走国内镜像，通常 1-3 分钟。' -ForegroundColor Gray
        Push-Location (Split-Path -Parent $installJs)
        try {
            & $resolved.node $installJs
        } catch {
            # 失败不在这里终止，下面的统一检查会给出更明确的提示
            Write-Host ('    补下载出错：' + $_.Exception.Message) -ForegroundColor Red
        } finally {
            Pop-Location
        }
    } else {
        Fail '安装结果里找不到 electron/install.js' '删掉 node_modules 目录后重试；还不行就把错误发给我'
    }
}

# ══════════════════════ 第三步：确认并启动 ══════════════════════

Write-Step '[3/3] 确认安装结果'

if (-not (Test-Path $exe)) {
    Fail '依赖装完了，但还是找不到 electron.exe' '手动执行：npm install  然后把报错发给我'
}

$sizeMb = [math]::Round(((Get-ChildItem (Join-Path $root 'node_modules') -Recurse -File -ErrorAction SilentlyContinue |
    Measure-Object -Property Length -Sum).Sum) / 1MB, 0)
Write-Host ('    依赖目录 ' + $sizeMb + ' MB，electron 就位') -ForegroundColor Green

Write-Host ''
Write-Host '  ════════════════════════════════════════' -ForegroundColor Green
Write-Host '   环境准备完成。' -ForegroundColor Green
Write-Host '   以后再点 Start-Pet.bat 就会直接启动，不会再装。' -ForegroundColor Gray
Write-Host '  ════════════════════════════════════════' -ForegroundColor Green
Write-Host ''

if ($NoLaunch) {
    Write-Host '  （-NoLaunch：只装环境，不启动宠物）' -ForegroundColor Yellow
    exit 0
}

# 交给原来的启动脚本：它负责单实例判断、提权、脱离控制台这些事。
# 如果弹 UAC 你点了「取消」，它会自动退回普通权限启动，宠物照样能用。
& (Join-Path $PSScriptRoot 'start-pet.ps1')
