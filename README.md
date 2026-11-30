# 女仆爱丽丝 · 桌面宠物

一只住在 Windows 桌面上的《蔚蓝档案》风格女仆爱丽丝。她只做两件事，但这两件事都做得很认真：

**① 智能陪伴与聊天** —— 接任意 OpenAI 兼容接口，记得你、会看等级、能陪你闲聊，也能听懂「帮我打开记事本」。
**② 快捷运行脚本** —— 一句「跑一下示例脚本」，她就替你在本机执行，输出直接回到聊天框。

外加：点一下会播动作、任务完成会播报（带语音）、可以贴到屏幕边上只露出半张脸。

![爱丽丝](assets/pet.png)

## 快速开始

> ### ⚠️ 运行前先看这三条
>
> 1. **不用自己装 Node.js，但第一次启动必须联网。** 启动脚本会自动下便携版 Node（v22.14.0，约 30MB）和全部依赖（Electron 本体约 280MB）
> 2. **预留 600MB 磁盘空间**（`.runtime\` + `node_modules\`），装完实际占用约 450MB
> 3. **只支持 Windows 10 / 11**，全程不需要管理员权限
>
> 下载走的是国内镜像（npmmirror），不需要自己配源。如果学校 / 公司网络把它挡了，改 `tools/bootstrap.ps1` 里的镜像地址即可（文件顶部有注释）。

**双击 `Start-Pet.bat` 就行。**

第一次运行它会自己把环境准备好，你什么都不用装：

| 步骤 | 做什么 | 耗时 |
|---|---|---|
| 1 | 检查系统里有没有可用的 Node.js，没有就下载**便携版**到 `.runtime\` —— 不装进系统、不改 PATH、不写注册表，删掉这个目录就算卸载干净 | 20～60 秒 |
| 2 | `npm install` 装依赖（npmmirror 源，Electron 本体约 280MB） | 2～5 分钟 |
| 3 | 装完自动启动宠物 | 秒开 |

全程有进度提示，**别关那个黑窗口**，关了就前功尽弃（重跑会接着下）。之后启动都是秒开，不再联网下载。

想手动来也可以：

```bash
npm install
npm start
```

首次运行建议把示例配置复制成正式配置（不配也能跑，走内置默认值）：

```bash
copy pet.config.example.json pet.config.json
```

想让爱丽丝真的能聊天：右键宠物 →「AI 设置…」→ 填 API Key → 点「测试连接」→ 保存。

## 一、智能陪伴与聊天

### 三种对话模式

| 模式 | 怎么进 | 特点 |
|---|---|---|
| **正常模式** | 默认 | 明确指令本地直答（不花 token），认不出来的交给模型 + 工具 |
| **陪伴模式** | 说「你好，爱丽丝」 | 纯聊天，**工具全部锁死**，记忆单独存 `桌面宠物记忆/`，按天一个 JSON，你打开就能读 |
| **预设对话** | 右键「预设对话 → 编辑预设…」 | 一句话绑一个动作，命中时不经模型，零延迟零成本 |

退出陪伴模式说「再见」，或右键「陪伴模式 → 退出」。

### 模型能调用的工具

| 工具 | 作用 |
|---|---|
| `open_app` | 打开白名单里的程序 |
| `open_url` | 打开网址 |
| `pet_control` | 控制宠物自身（说话、移动、隐藏） |
| `web_search` | 联网搜索，问了再答 |
| `calculator` | 安全计算器（手写解析器，不用 eval） |
| `get_pet_state` | 读自己的等级、好感、陪伴天数 |
| `list_processes` / `close_app` | 列进程 / 关程序（**关之前一定先在聊天里问一句**，你回「关闭」才动手） |

**钱是自己说了算的**：设置面板里有当日 token 与花费统计，本地能答的问题一律不走模型。

### 陪伴模式为什么把工具锁死

不是「给了工具再拒绝」，是执行层直接拦住 —— 进入陪伴模式后 `open_app` / `close_app` 根本不在说明书里。想让她干活，先退出陪伴模式。

## 二、快捷运行脚本

把脚本丢进 `scripts/`，在 `scripts/registry.json` 里登记一句触发词，就可以在聊天框里直接喊。

```json
{
  "scripts": [
    {
      "id": "hello",
      "name": "示例脚本",
      "desc": "输出会回给对话框",
      "triggers": ["运行示例脚本", "跑一下示例脚本", "试一下脚本"],
      "kind": "node",
      "target": "scripts/hello.js",
      "args": [],
      "background": false
    }
  ]
}
```

- `kind` 支持 `node` / `electron` / `py` / `bat` / `ps1`
- `background: true` 表示后台跑、不等输出（适合启动器）；`false` 会把输出回显到聊天框（最多 400 字）
- 命中触发词**不走模型**，零 token
- 这份发布版**没有把「跑脚本」开放给模型**：模型看不到任何跑脚本的工具，只有上面这种「触发词命中」的确定性路径。想让它自己判断该跑哪个，把开发版里的 `run_script` 工具接回来即可

**安全边界**（改代码前先读 `src/scripts.js`）：

1. 只认 `scripts/` 目录里的文件，路径穿越和目录外文件一律拒绝
2. 白名单扩展名，其它类型直接拒
3. 前台脚本 30 秒超时（可在 registry 里单条覆盖）
4. 陪伴模式下这条链路整体不可用

仓库里自带一个 `scripts/hello.js` 示例，照着抄一条就能加自己的。

## 其它能力

| 能力 | 说明 |
|---|---|
| **动作** | 点她会随机播一段序列帧（待机飘浮 / 跳跃），播完回静态图；空闲时完全静止，不自己乱动。`assets/anim/shy` 是做好但没启用的第三个动作，把名字加进 `renderer.js` 的 `RANDOM_ACTS` 就会进随机池 |
| **说话** | 点一下弹气泡；任务完成时播报（可配语音文件） |
| **贴边吸附** | 拖到屏幕边缘松手自动吸附，只露出半张脸；鼠标移上去探出来 |
| **等级 / 好感** | 完成任务积累经验，升级、好感上升都会播报 |
| **点击穿透** | 空白处点击穿透到下面的窗口，不挡操作 |
| **全屏隐藏** | 全屏游戏 / 视频时自动藏起来 |
| **HTTP 控制口** | 本机 `127.0.0.1:47653`，`/say` `/done` `/chat`，方便被别的程序调用 |

## 配置文件

`pet.config.json`（从 `pet.config.example.json` 复制）里的主要段落：

| 段 | 作用 |
|---|---|
| `window` / `scale` / `margin` | 窗口尺寸、缩放、贴边距离 |
| `doneLines` / `lines` | 任务完成、随机说的话（可配对应语音） |
| `soundFile` / `doneSound` | 音效文件，放 `assets/sounds/` |
| `apps` | 程序白名单，`exe` 写绝对路径或系统程序名 |
| `closeTargets` | 「关掉边狱巴士」这种口语 → 进程名的映射，没配也能用（走模型列进程） |
| `presets` | 预设对话 |
| `llm` | API Key、Base URL、模型名 |
| `search` | 是否允许联网搜索 |
| `companion` | 陪伴模式的进入 / 退出词、记忆目录 |
| `chat.allowScripts` / `allowClose` | 本地「运行脚本 xxx.js」/ 关程序 这两条路要不要打开 |

`apps` 里加一个自己的程序：

```json
{ "key": "myapp", "name": "我的程序", "exe": "D:\\Tools\\myapp.exe", "words": ["我的程序", "myapp"] }
```

- `name` 给模型看，写成中文全称它才认得出你说的口语
- `words` 给本地匹配用，命中就不走模型

## 目录结构

```
src/
  main.js            主进程：窗口、托盘菜单、贴边吸附、播报口(47653)、IPC
  renderer.js        渲染层：气泡、聊天框、等级面板
  frames.js          序列帧播放器（点击播动作）
  agent.js           对话入口：本地指令 → 预设 → LLM + 工具循环
  llm.js             唯一的 OpenAI 兼容客户端（异常家族、SSE、超时重试）
  tools.js           工具注册表（带 scope 权限分级）
  capabilities.js    本地能力：开程序、开网页、关程序（聊天确认）
  procs.js           进程枚举 / 匹配 / 结束
  text-intent.js     「打开还是关掉」「是不是肯定回答」的判断
  search.js          联网搜索（Bing RSS 解析）
  scripts.js         用户脚本管理（路径白名单 + 超时）
  usage.js           token / 花费记账
  settings.*         AI 设置窗口（含用量面板）
  presets.*          预设对话编辑窗口
scripts/             用户脚本 + registry.json（自带 hello 示例）
assets/              图片、序列帧动作、音效
tools/               开发与测试脚本
```

## 开发与测试

```bash
node tools/test-main-smoke.js      # 主进程冒烟（假 electron 加载 main.js）
node tools/test-companion.js       # 预设对话 + 陪伴模式边界
node tools/test-companion-search.js # 陪伴模式联网搜索（真实联网）
node tools/test-open-app-llm.js    # 模型自主开程序的链路
node tools/scripts-test.js         # 脚本清单：匹配 / 拒绝 / 超时 / 回传
node tools/close-confirm-test.js   # 关程序的「先问再关」链路（自带靶子进程）
node tools/test-balance.js         # 余额查询的端点与解析
```

`tools/screen-snap.js` 等截图脚本会启动一个**同名的 Electron 实例**，用之前必须先隔离 `userData`，否则会把正在运行的宠物挤崩（脚本开头有说明）。

## 本仓库不包含什么

| 不包含 | 原因 |
|---|---|
| `pet.config.json` | 里面有 API Key，只提交 `pet.config.example.json` |
| `桌面宠物记忆/` | 陪伴模式的私人对话 |
| `netlogin/` | 校园网登录，与本机账号强绑定。代码里已做兼容：**删掉它宠物依然完整可用**，只是「连校园网」会提示未接入 |
| 自己的脚本 | `scripts/` 只带 `hello.js` 示例，其余留给你自己写 |
| `codeloom/` | 另一个项目，只作设计参考 |

## 致谢

对话循环、错误分类、重试策略的设计参考了 [codeloom](https://github.com/lk23276/codeloom) 这个 FastAPI LLM 服务，本项目用 Node 重写并嵌进 Electron。

角色形象属于《蔚蓝档案》（Blue Archive）及其版权方，本仓库仅作学习用途。

## License

MIT
