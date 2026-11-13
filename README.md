# 女仆爱丽丝 · 桌面宠物

一只住在 Windows 桌面上的《蔚蓝档案》风格女仆爱丽丝。会说话、会开程序、会联网搜索，还有一个只陪你聊天的「陪伴模式」。

![爱丽丝](assets/pet.png)

## 它能做什么

| 能力 | 说明 |
|---|---|
| **桌面常驻** | 透明无边框窗口，始终置顶，可拖动、可穿透点击，全屏时自动隐藏 |
| **说话** | 点一下弹出气泡，任务完成时播报（带语音） |
| **聊天** | 右键「聊一聊」打开对话框，接任何 OpenAI 兼容接口（DeepSeek / Kimi / 硅基流动 / vLLM / Ollama） |
| **会开程序** | 说「打开记事本」直接执行；说「帮我把加速器开起来」由模型自己判断并调用工具 |
| **联网搜索** | 问天气、新闻、最近发生的事，它会去搜了再答 |
| **陪伴模式** | 说「你好，爱丽丝」进入纯聊天模式，**不能操作电脑**，记忆单独存 |
| **等级 / 好感** | 完成任务积累经验，升级时播报 |
| **预设对话** | 一句话绑定一个动作（开程序 / 跑脚本 / 说固定的话），零 token 消耗 |

## 快速开始

**双击 `Start-Pet.bat` 就行。**

第一次运行会自动准备环境，不需要你手动装任何东西：

1. 检查有没有 Node.js。没有就下载一个**便携版**到 `.runtime\`（约 30MB）——不装进系统、不改 PATH、不需要管理员权限，删掉这个目录就算卸载干净
2. 自动 `npm install` 下载依赖（走国内镜像，Electron 本体约 250MB）
3. 装完自动启动

首次安装大概 2–5 分钟，全程有进度提示，别关那个黑窗口。之后就秒开了。

> 如果弹 UAC 你点了「取消」，宠物会用普通权限启动，照样能用 —— 只是「让爱丽丝点某些管理员程序」那个功能会失效（本项目没有这类程序，所以通常没影响）。

想手动来也可以：

```bash
npm install
npm start
```

首次运行前，建议把示例配置复制成正式配置（不配也能跑，走内置默认值）：

```bash
cp pet.config.example.json pet.config.json     # Windows: copy pet.config.example.json pet.config.json
```

想让爱丽丝真的能聊天，右键宠物 →「AI 设置…」→ 填 API Key → 点「测试连接」→ 保存。

> 程序表里如果加了需要管理员权限的程序（比如某些加速器、游戏平台），宠物本身也要以管理员身份启动，否则会出现「说打开了但没反应」。

## 三种对话模式

### 1. 正常模式

「打开记事本」「我几级了」「现在几点」这类明确的指令**本地直接处理**，不花 token、几十毫秒返回。

只有本地认不出来的说法才交给模型。模型能调用的工具：

- `open_app` 打开白名单里的程序
- `open_url` 打开网址
- `pet_action` 控制宠物自身（移动、隐藏）
- `net` 校园网登录（本项目未附带该模块，见下方说明）
- `run_script` 跑 `scripts/` 里的脚本（默认关闭）
- `web_search` 联网搜索
- `calculator` 安全计算器（手写解析器，不用 eval）
- `get_pet_state` 读自己的等级、好感、陪伴天数

### 2. 陪伴模式

- **进入**：说「你好，爱丽丝」，或右键菜单「陪伴模式 → 进入」
- **退出**：说「再见」，或右键菜单点「退出」
- **记忆**：写在 `桌面宠物记忆/` 里，按天一个 JSON 文件，你打开就能读
- **限制**：只剩联网搜索这一个工具。开程序、跑脚本、连校园网全部不可用，而且**不是「给了工具再拒绝」，是执行层直接拦住**

### 3. 预设对话

右键「预设对话 → 编辑预设…」，一句话绑一个动作。命中时不经模型，零延迟零成本。

## 配置文件

`pet.config.json`（可从 `pet.config.example.json` 复制）里的主要段落：

| 段 | 作用 |
|---|---|
| `window` / `scale` / `margin` | 窗口尺寸、缩放、贴边距离 |
| `doneLines` / `lines` | 任务完成、随机说的话（可配对应语音） |
| `soundFile` / `doneSound` | 音效文件，放 `assets/sounds/` |
| `apps` | 程序白名单，`exe` 写绝对路径或系统程序名 |
| `presets` | 预设对话 |
| `llm` | API Key、Base URL、模型名 |
| `search` | 是否允许联网搜索 |
| `companion` | 陪伴模式的进入/退出词、记忆目录 |

`apps` 里加一个自己的程序：

```json
{ "key": "myapp", "name": "我的程序", "exe": "D:\\Tools\\myapp.exe", "words": ["我的程序", "myapp"] }
```

- `name` 给模型看，写成中文全称它才认得出你说的口语
- `words` 给本地匹配用，命中就不走模型

## 目录结构

```
src/
  main.js            主进程：窗口、托盘菜单、HTTP 控制口(47653)、IPC
  renderer.js        渲染层：气泡、聊天框、等级面板
  agent.js           对话入口：本地指令 → 预设 → LLM + 工具循环
  llm.js             唯一的 OpenAI 兼容客户端（异常家族、SSE、超时重试）
  tools.js           工具注册表（带 scope 权限分级）
  search.js          联网搜索（Bing RSS 解析）
  capabilities.js    本地能力：开程序、开网页、控制窗口
  scripts.js         用户脚本管理
  settings.*         AI 设置窗口
  presets.*          预设对话编辑窗口
tools/               开发与测试脚本
assets/              图片与音效
```

## 开发与测试

```bash
node tools/test-agent-fc.js           # Function Calling 循环结构（假 LLM 服务）
node tools/test-companion.js          # 预设对话 + 陪伴模式边界
node tools/test-companion-search.js   # 陪伴模式联网搜索（真实联网）
node tools/test-open-app-llm.js       # 模型自主开程序的链路
node tools/test-balance.js            # 余额查询的端点与解析
node tools/test-main-smoke.js         # 主进程冒烟（假 electron 加载 main.js）
```

`tools/screen-snap.js` 等截图脚本会启动一个**同名的 Electron 实例**，用之前必须先隔离 `userData`，否则会把正在运行的宠物挤崩（脚本开头有说明）。

## 本仓库不包含什么

为了让仓库可以公开分享，以下内容**有意没有收录**：

| 不包含 | 原因 |
|---|---|
| `pet.config.json` | 里面有 API Key，只提交 `pet.config.example.json` |
| `桌面宠物记忆/` | 陪伴模式的私人对话 |
| `scripts/` | 用户自己的脚本 |
| `netlogin/` | 校园网登录，与本机账号强绑定。代码里已做兼容：**删掉它宠物依然完整可用**，只是「连校园网」会提示未接入 |
| `codeloom/` | 另一个项目，只作设计参考 |

## 致谢

对话循环、错误分类、重试策略的设计参考了 [codeloom](https://github.com/lk23276/codeloom) 这个 FastAPI LLM 服务，本项目用 Node 重写并嵌进 Electron。

角色形象属于《蔚蓝档案》（Blue Archive）及其版权方，本仓库仅作学习用途。

## License

MIT
