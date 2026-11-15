@echo off
rem 「退出管理员模式」专用入口 —— 由设置窗口通过 explorer.exe 调用，不要直接双击。
rem 直接双击的效果和 Start-Pet.bat 一样（会申请管理员），这里存在的唯一理由见下。
rem
rem 为什么需要这个文件：
rem   管理员进程启动的任何子进程都会继承管理员令牌，加不加 -Verb 都没用。
rem   Windows 上唯一不改注册表、不建计划任务的降权办法，是让 explorer.exe
rem   （登录时以普通权限运行的 shell）来拉起目标进程。
rem   explorer.exe 不方便直接传命令行参数，所以把它包成一个 bat。
rem
rem 所以整条链是：管理员宠物 → explorer.exe → 本文件 → start-pet.ps1 -NoAdmin → 普通权限宠物
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-pet.ps1" -Force -NoAdmin
