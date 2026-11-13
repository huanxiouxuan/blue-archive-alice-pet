"""生成桌面的「桌面宠物」快捷方式 —— 点击后关掉正在跑的宠物并重新启动。

目标进程：C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe
参数     ：-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File <项目>\\tools\\restart-pet.ps1

依赖 pylnk3（纯 Python 实现的 .lnk 读写库）。手写 .lnk 会缺 LinkTargetIDList，
Shell 不认、双击报「系统无法执行指定的程序」，所以交给库来生成。
安装：
    python -m pip install --index-url https://pypi.org/simple pylnk3

用法：
    python tools/make-shortcut.py                 生成到当前用户桌面
    python tools/make-shortcut.py --out <路径>     指定输出文件
"""

import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PS1 = os.path.join(ROOT, 'tools', 'restart-pet.ps1')
ICON = os.path.join(ROOT, 'icons', 'pet.ico')
PWSH = os.path.join(os.environ.get('SystemRoot', r'C:\Windows'),
                    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
NAME = '桌面宠物'


def desktop_dir():
    return os.path.join(os.environ.get('USERPROFILE', os.path.expanduser('~')), 'Desktop')


def main(argv):
    try:
        import pylnk3
    except ImportError:
        print('缺少 pylnk3，先执行：')
        print('  python -m pip install --index-url https://pypi.org/simple pylnk3')
        return 1

    out = os.path.join(desktop_dir(), NAME + '.lnk')
    if '--out' in argv:
        i = argv.index('--out')
        if i + 1 < len(argv):
            out = argv[i + 1]

    for label, path in (('目标', PWSH), ('重启脚本', PS1)):
        if not os.path.exists(path):
            print('找不到%s：%s' % (label, path))
            return 1
    icon = ICON if os.path.exists(ICON) else None

    args = ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%s"' % PS1)
    lnk = pylnk3.for_file(PWSH, arguments=args, work_dir=ROOT,
                          icon_file=icon, description=NAME)
    os.makedirs(os.path.dirname(out) or '.', exist_ok=True)
    lnk.save(out)

    back = pylnk3.parse(out)
    print('已生成：' + out)
    print('  字节数     : %d' % os.path.getsize(out))
    print('  目标       : %s' % getattr(back, 'path', '?'))
    print('  参数       : %s' % back.arguments)
    print('  工作目录   : %s' % back.work_dir)
    print('  图标       : %s' % back.icon)
    print('  描述       : %s' % back.description)
    print('  目标 IDList: %s' % ('有' if back.shell_item_id_list is not None else '无（会被 Shell 拒绝）'))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
