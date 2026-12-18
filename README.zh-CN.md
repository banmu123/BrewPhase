# BrewPhase

> [English](README.md) | 简体中文

<p align="center">
  <img src="BrewPhase/Assets.xcassets/AppIcon.appiconset/icon-1024.png" alt="BrewPhase 应用图标" width="112" />
</p>

**一杯咖啡的安静角落，也是它周围那些事的落脚处。**

BrewPhase 起初是一本咖啡笔记：从烘焙日期跟着一包豆走到最后一杯，看风味怎么变化，从自己冲过的杯子里学到东西。它正在变得更宽一点——你记下的文字、收藏的链接、留下的图片，都可以放进来，再摆进一块属于你自己的空间。

*记录咖啡，也记录生活。时间久了，这些属于自己的数据，会慢慢变成一个你想回去看看的地方。*

<div align="center">

[![App Store](https://img.shields.io/badge/App%20Store-BrewPhase%202.0-0D96F6?logo=appstore&logoColor=white)](https://apps.apple.com/us/app/brewphase/id6815591631)
[![macOS arm64](https://img.shields.io/badge/Download-macOS%20arm64-30372f?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/banmu123/BrewPhase/releases/download/desktop-v0.2.5/BrewPhase-0.2.5-mac-arm64.dmg)
[![Windows x64](https://img.shields.io/badge/Download-Windows%20x64-30372f?style=for-the-badge&logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0iI2ZmZiIgZD0iTTAgMGgxMS4zNzd2MTEuMzcySDB6bTEyLjYyMyAwSDI0djExLjM3MkgxMi42MjN6TTAgMTIuNjIzaDExLjM3N1YyNEgwem0xMi42MjMgMEgyNFYyNEgxMi42MjN6Ii8%2BPC9zdmc%2B&logoColor=white)](https://github.com/banmu123/BrewPhase/releases/download/desktop-v0.2.5/BrewPhase-0.2.5-win-x64.exe)
[![GitHub Stars](https://img.shields.io/github/stars/banmu123/BrewPhase?style=social)](https://github.com/banmu123/BrewPhase)
[![Desktop Release](https://github.com/banmu123/BrewPhase/actions/workflows/desktop-release.yml/badge.svg)](https://github.com/banmu123/BrewPhase/actions/workflows/desktop-release.yml)
![iOS](https://img.shields.io/badge/iOS-18.0%2B-000000?logo=apple&logoColor=white)
![macOS](https://img.shields.io/badge/macOS-arm64-000000?logo=apple&logoColor=white)
[![License](https://img.shields.io/badge/license-not%20yet%20declared-lightgrey)](#-许可)

</div>

`Desktop Release` 徽章指向一个真实存在的工作流，但它是**打包**工作流：只在推送 `desktop-v*`
tag 或手动触发时运行。本仓库目前还没有「每次 push 都跑测试」的 CI。

> **这份 README 讲的是哪个版本？** App Store 上架的是 **2.0**（2026-11-17 发布），iPhone 上的
> 本地优先三空间工作区：Coffee、Records、Canvas，含库存账本、30 秒快记、端侧洞察、导出与完整备份。
> 桌面端（`desktop-v0.2.5`）额外提供宽屏工作区、局域网同步与可选的 Local MCP 网关。
> Records / Canvas / 同步**已于 iOS 2.0 上架**。详见[平台状态](#-平台状态)。

## ⬇️ 下载

<p>
  <a href="https://apps.apple.com/us/app/brewphase/id6815591631"><img src="https://img.shields.io/badge/App%20Store-BrewPhase%202.0-0D96F6?style=for-the-badge&logo=appstore&logoColor=white" alt="在 App Store 下载 BrewPhase" /></a>
  <a href="https://github.com/banmu123/BrewPhase/releases/download/desktop-v0.2.5/BrewPhase-0.2.5-mac-arm64.dmg"><img src="https://img.shields.io/badge/⬇%20macOS%20arm64-.dmg-30372f?style=for-the-badge&logo=apple&logoColor=white" alt="下载 macOS 版 BrewPhase" /></a>
  <a href="https://github.com/banmu123/BrewPhase/releases/download/desktop-v0.2.5/BrewPhase-0.2.5-win-x64.exe"><img src="https://img.shields.io/badge/⬇%20Windows%20x64-.exe-30372f?style=for-the-badge&logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0iI2ZmZiIgZD0iTTAgMGgxMS4zNzd2MTEuMzcySDB6bTEyLjYyMyAwSDI0djExLjM3MkgxMi42MjN6TTAgMTIuNjIzaDExLjM3N1YyNEgwem0xMi42MjMgMEgyNFYyNEgxMi42MjN6Ii8%2BPC9zdmc%2B" alt="下载 Windows 版 BrewPhase" /></a>
  <a href="https://github.com/banmu123/BrewPhase"><img src="https://img.shields.io/badge/Source-GitHub-30372f?style=for-the-badge&logo=github&logoColor=white" alt="在 GitHub 查看源码" /></a>
</p>

| 端 | 获取方式 |
|---|---|
| **iPhone · iOS 18+** | **[App Store 上的 BrewPhase 2.0](https://apps.apple.com/us/app/brewphase/id6815591631)** —— 免费，美区，中英双语；含 Coffee + Records + Canvas、库存账本、快记、导出与完整备份 |
| **macOS · 桌面端** | **[BrewPhase Desktop 0.2.5 — macOS arm64](https://github.com/banmu123/BrewPhase/releases/tag/desktop-v0.2.5)** — 正式发版前安全加固：局域网设备同步升级为 **TLS**（自签证书身份、配对二维码交付指纹、手机侧证书 pinning——同步协议 v2，不存在明文回退）；应用内自动更新闭环；圆桌工作区、Agent Journey、Local MCP、内嵌 YouTube 播放恢复。Developer ID 签名，**已公证并 stapled**；仅 Apple Silicon。 |
| **Windows · 桌面端** | **[BrewPhase Desktop 0.2.5 — Windows x64](https://github.com/banmu123/BrewPhase/releases/tag/desktop-v0.2.5)** — NSIS `.exe` + `.sha256` + `latest.yml`（自动更新元数据），未签名（SmartScreen 会提示，选择仍要运行即可）。与 macOS 版同等的安全加固（LAN 同步 TLS v2），并**恢复内嵌 YouTube 播放**（错误 153）、X 链接卡片显示推文图片。0.2.4 新增：关闭窗口不再退出，而是收进系统托盘（透明采集宿主一并隐藏），且打包版托盘图标可正常解析（可执行文件图标兜底）。0.2.5 新增：打包版 YouTube 内嵌灰屏彻底修复——embed origin 不再在启动时固化为 `127.0.0.1:0`、文档级 CSP 放行回环 frame、导航守卫识别 `youtube-nocookie.com`，三层拦截全部打通，播放器正常渲染。含 Local MCP runtime（`stdio.mjs` 独立于 asar，安装后自检通过）；Windows 11 实机验证 + CI 构建。 |
| **Linux · 桌面端** | 无产物。配置里保留了 `AppImage` target，仅此而已，未构建、未验证。 |
| **源码** | `git clone https://github.com/banmu123/BrewPhase.git` |

[Releases 页面](https://github.com/banmu123/BrewPhase/releases)已发布 **desktop-v0.2.5**、**desktop-v0.2.4**、**desktop-v0.2.3**、**desktop-v0.2.1**、**v0.2.0（首个正式版）** 与五个更早的 desktop prerelease，均可匿名下载：
**desktop-v0.2.5**（2026-11-29）打包版 YouTube 内嵌灰屏彻底修复：embed origin 不再在启动时固化为
`127.0.0.1:0`、文档级（meta）CSP 放行回环 frame、导航守卫识别 `youtube-nocookie.com`——0.2.4 中
把播放器拦成灰屏的三层 CSP 拦截链全部打通；
**desktop-v0.2.4**（2026-11-28）Windows：关闭窗口不再退出，而是收进系统托盘（透明采集宿主
一并隐藏，不留隐形顶层窗口）；打包版托盘图标通过可执行文件图标兜底解析，非 dev 模式下托盘也能正常显示；
**desktop-v0.2.3**（2026-11-28）三项用户可见修复：YouTube 内嵌播放不再黑屏（包装页此前把
YouTube 校验用的 Referer 剥掉了）、更新检查失败后 5 分钟自动重试（此前要等一天）、更新
提醒条内进度条下的空白消除；
**desktop-v0.2.2**（2026-11-28）正式发版前安全加固：局域网同步升级 TLS（同步协议 v2——配对二维码交付证书指纹、手机侧 pinning、无明文回退）、移除渲染端可触达的任意脚本 IPC、凭据恒定时间比较、设备注册唯一约束；内嵌 YouTube 播放恢复（错误 153）；X 卡片显示推文图片；
**desktop-v0.2.1**（2026-11-27）应用内自动更新闭环（下载 / 安装 / 重启）、设置页醒目更新入口与主窗口主动提醒；Windows 版含 Local MCP runtime 与自动更新所需的 `latest.yml`；
**v0.2.0**（2026-11-26）圆桌工作区（多网页面板同屏、拆出为独立窗口再归位）、Agent Journey（AI 会话记录、证据产物、按需 Diff）、Local MCP（16 项权限逐项可见、四档预设）、局域网设备同步；macOS 为 Developer ID 签名（**未公证**，首启需右键 → 打开）的 arm64 `.dmg`/`.zip`，Windows 为实机构建的未签名 x64 NSIS `.exe`（含 Local MCP runtime，`.sha256` 校验文件齐备）；
**desktop-v0.1.4**（2026-11-16）新增每张 AI 卡片的本地工作区（笔记 / 参考文件 / 上下文构建）、右侧竖栏
布局与本地回复智能；macOS 为已签名 + 公证 + staple 的 arm64 `.dmg`/`.zip`，Windows 为未签名的 x64 NSIS
`.exe`；
**desktop-v0.1.3**（2026-11-15）同样是签名 + 公证 + staple 的 macOS 包，首次加入版本感知
（设置 → 常规 → 检查更新）与未签名的 Windows x64 `.exe`；
**desktop-v0.1.2** 的 macOS 包只签名未公证
（当时 Apple 因团队协议返回 403，首次启动需右键 → 打开）；
**desktop-v0.1.1**（2026-11-11）为此前已公证 + staple 的 macOS 构建；
**desktop-v0.1.0**（2026-11-10）是第一批 macOS 与 Windows 构建。
**desktop-v0.2.5 已取代 desktop-v0.2.4 成为最新版本。** Windows 包暂无 Authenticode 签名，SmartScreen
会提示风险（选择「仍要运行」即可）；macOS 0.2.5 已公证并 stapled，双击即可打开；0.2.2 只签名未公证，首启需右键 → 打开。0.1.3 / 0.1.4 也已公证，双击即可打开。0.2.2 同时包含正式发版前安全加固
（`docs/security/PRE_RELEASE_SECURITY_AUDIT.md`）；0.2.1 手机/桌面与 0.2.2 桌面的局域网同步**有意不兼容**
（同步协议 v1 → v2——两端都需要升级）。iOS 应用内的下载入口就指向这个 Releases 页面——没有需要
两边同步的外部下载站。

MCP 在 macOS 上完整可用；Windows 从 0.2.0 起**带上 Local MCP runtime**（`stdio.mjs`
独立于 asar 打包，安装后可被外部客户端 spawn，打包自检已覆盖）。Named Pipe 权限等
Windows 侧运行时行为尚未在实机完整验证。

分步安装说明——SHA-256 校验、首次启动行为、数据目录、升级与卸载——见
**[docs/INSTALL.zh-CN.md](docs/INSTALL.zh-CN.md)**。带日期的权威记录见
[docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md)。

## 📸 截图

### 桌面端 · 0.1.4

<p align="center">
  <img src="docs/screenshots/desktop-studio-zh.jpg" alt="BrewPhase 桌面端 —— 工作室首页：咖啡架、画布与记录库" width="100%" />
</p>
<p align="center">
  <img src="docs/screenshots/desktop-coffee-zh.jpg" alt="BrewPhase 桌面端 —— 单包豆的档案、冲煮记录与风味窗口" width="32%" />
  <img src="docs/screenshots/desktop-records-zh.jpg" alt="BrewPhase 桌面端 —— 记录库：链接、图片、文字与视频" width="32%" />
  <img src="docs/screenshots/desktop-canvas-zh.jpg" alt="BrewPhase 桌面端 —— 把记录摊在画布上" width="32%" />
</p>
<p align="center">
  <sub><b>工作室首页</b> · <b>咖啡</b> · <b>记录</b> · <b>画布</b> —— 取自 0.1.4 构建，1440×900，中文界面</sub>
</p>

### iPhone · App Store 2.0（展示的是 1.1 时期截图）

<p align="center">
  <img src="docs/screenshots/appstore-01-todays-pick.jpg" alt="BrewPhase 今日推荐" width="27%" />
  <img src="docs/screenshots/appstore-03-flavour-over-time.jpg" alt="BrewPhase 风味变化" width="27%" />
  <img src="docs/screenshots/appstore-04-brew-log.jpg" alt="BrewPhase 冲煮记录" width="27%" />
</p>
<p align="center">
  <sub><b>iPhone 上的 BrewPhase</b> &nbsp;·&nbsp; 今日推荐 &nbsp;·&nbsp; 风味变化 &nbsp;·&nbsp; 冲煮记录 —— 1.1 时期抓取的 App Store 官方截图；当前上架版本为 2.0（Coffee + Records + Canvas）</sub>
</p>

桌面端这几张取自**已发布的 0.1.4 预览版**，跑的是种子演示库（3 包豆、7 条记录、2 块画布、3 次冲煮）。
卡片没有一张是贴图或 Mock——全部按真实记录渲染。可复现：在 `Desktop/` 下跑
`README_SHOTS=1 npx playwright test readme-shots`，八张截图会重新生成到 `$TMPDIR`。同一套界面的英文
截图是 `desktop-*-en.jpg`，供 `README.md` 使用。**没有 Windows 截图**——Windows 构建从未在 Windows
真机上跑过，见[平台状态](#-平台状态)。

iPhone 那三张是 1.1 时期抓取的 App Store 官方截图，保留作历史参考；**当前上架版本为 2.0**，
新增 Records 与 Canvas。[`docs/screenshots/`](docs/screenshots/) 里 01–10 那批较早的
模拟器截图拍于三空间改版之前，保留作验收证据，不作为产品展示图。

## BrewPhase 是什么，不是什么

**BrewPhase 不是一个要先打开 AI 才好用的应用。** 它的底子是你自己的数据：冲过什么、存过什么、注意到什么。
AI 接入是桌面端上一扇可选的、需要显式授权的门；把门关上，这个应用照样完整、照样值得用。

它也不是云服务。没有账号，没有托管数据库，也没有项目方运营的同步服务器。iPhone 用自己的 SwiftData 库，
桌面端用自己的 SQLite 文件和媒体目录。你选择把两端连起来时，它们在局域网里直接对话。

```mermaid
flowchart TB
  subgraph phone["iPhone · BrewPhase iOS · 本机 SwiftData"]
    coffee["Coffee 咖啡"]
    records["Records 记录"]
    canvas["Canvas 画布"]
  end
  subgraph desk["桌面端 · Electron · 本机 SQLite + 媒体目录"]
    sync["局域网同步服务"]
    app["Coffee / Records / Canvas"]
    bridge["MCP Bridge"]
  end
  agent["已授权的 AI 客户端<br/>Codex · WorkBuddy"]
  web["链接元数据与播放器<br/>可选的外部 HTTPS"]
  coffee -->|"快照 + 变更日志"| sync
  records -->|"快照 + 变更日志"| sync
  canvas -->|"快照 + 变更日志"| sync
  sync --> app
  app <--> bridge
  bridge <-->|"stdio + 本地 socket"| agent
  app -.->|"仅在添加链接时"| web
```

三个模块回答三个不同的问题。**Coffee** 问「我有什么豆、怎么冲的、什么时候该喝」；**Records** 问「我收过什么，
以后还找不找得回来」；**Canvas** 问「把这些东西放到一起，会看出什么」。合在一起，流水账才慢慢变成个人的空间——
不是信息流，不是数据看板，也不是一个需要你为它单独维护的知识库。

**明确不做**：账号与云同步、社交信息流、AI 自动替你整理数据，以及把 Canvas 做成流程图或白板工具。

## ✨ 核心功能

App Store 商品页对应的是 **2.0 版本**：Coffee、Records、Canvas 都已在 iPhone 上架，
连同库存台账、30 秒快记、设备端洞察、问一问、导出与完整备份。桌面端额外提供宽屏工作区、
局域网同步与可选的 Local MCP 网关。下面的清单描述当前 2.0 工作区；Local MCP 为桌面端专属且需主动启用。

### ☕ Coffee 咖啡

- **每一包豆** —— 烘焙商、产地、处理法、烘焙度、烘焙与开封日期、剩余克数；库存是台账，按冲煮实际用掉的克数扣减。
- **风味阶段** —— 可编辑的规则从烘焙日期推导养豆期、黄金窗口与衰退期，也能在窗口最好时提醒你。这些是冲煮建议，不是保质期。
- **冲煮与品鉴** —— 手法、粉量、水量、水温、时间、研磨、粉水比、评分与笔记；风味时间线、冲煮历史，还有 30 秒快速记录。
- **你自己的规律** —— 设备端从高分杯次与参数区间得出洞察；「问一问」会检索内置咖啡知识库和你自己的记录。高级设置里可自行配置 Ollama 服务。
- **数据带得走** —— JSON / CSV 导出，以及含图片的完整备份和恢复（带完整性校验）。

### 🗂 Records 记录

- 四种载体：**链接、图片、视频、文字**，导入的媒体持久化在本机。
- 多对多标签、全文搜索，以及按载体和标签筛选。
- GitHub、YouTube、B 站、X、通用网页与本地媒体各有差异化卡片；拿不到元数据就走 fallback，绝不编造。
- 链接元数据由桌面主进程抓取，带 SSRF 防护、DNS 校验、逐跳重定向检查与体积上限；结果写进独立的派生表，
  因此自动补全既不会制造假冲突，也不会覆盖你自己写过的标题。

### 🧩 Canvas 画布

- 无限画布，可平移缩放；节点保存的是**世界坐标**，缩放不会改动你的布局。
- 从 Records 添加素材、拖动与选中节点、给节点写备注；同一条记录可以出现在多块画布上——节点是一次摆放，不是副本。
- 多块画布，缩略图按真实节点包围盒计算。

### 🖥 桌面协同版

- Electron 应用，同样三个模块，宽屏布局，本机 SQLite 数据库。
- 作为局域网同步的 **Host**：配对二维码、增量变更日志、媒体分块传输（SHA-256 校验 + 断点续传）、冲突上报、
  设备撤销，以及有明确范围的「清空同步内容」。
- 中英双语界面；macOS / Windows / Linux 的打包配置已就位。

### 🤖 MCP / AI Action Gateway

- 让你**授权过**的 AI 客户端（Codex、WorkBuddy 或任意 MCP 客户端）在有限范围内读写 BrewPhase 数据：
  18 个工具，覆盖 Records 读写、Coffee 只读与 Canvas 受控写入。
- **逐客户端授权**，8 种 scope。Token 只显示一次，通过环境变量传给服务端，桌面端只保存 SHA-256 哈希。
- MCP Server 走 **stdio**；再经**本地 Unix domain socket** 连到 Electron 主进程。不监听 TCP，不暴露公网端点。
- 写操作记入 `mcp_operation_log` 审计，带幂等键与乐观并发。**没有 SQL、没有文件系统、没有删除工具、没有媒体上传**；
  MCP 写入是桌面本地的，不会回传 iOS。
- 完整配置见 [`Desktop/README.md`](Desktop/README.md#mcpai-action-gateway)，信任边界见
  [`Desktop/docs/MCP_SECURITY.md`](Desktop/docs/MCP_SECURITY.md)。

## 🔄 产品工作方式

有四条边界值得分开看：

| 边界 | 流过什么 | 怎么走 |
|---|---|---|
| **本机存储** | 不出设备 | iOS：App 沙盒里的 SwiftData。桌面端：Electron `userData` 下的 `brewphase.db`（SQLite）与媒体目录。 |
| **局域网** | iPhone → 桌面端的同步数据与媒体 | 局域网**明文 HTTP**（首选端口 47821）。一次性配对码、每设备独立 Bearer token，写请求带时间戳 + nonce + HMAC 签名。 |
| **可选的外部 HTTPS** | 链接元数据、远程预览图、嵌入式播放器、可选的自配 Ollama | 仅在你添加链接、打开播放器或显式配置 Ollama 时发生。桌面端抓取有 SSRF 防护；播放器只放行 YouTube 与 B 站域名。 |
| **MCP 本地进程通信** | 本地 AI 客户端与桌面应用之间的受限工具调用 | stdio → Unix domain socket → Electron 主进程，不使用网络端口。 |

1. 手机上，Coffee、Records、Canvas 共用一份本地 SwiftData 存储。
2. 桌面端有语义一致的实体，但存在自己的 SQLite 里；它还有自己派生的元数据，从不直接读手机的数据库文件。
3. 配对用短时、一次性的码换取设备 token；同步先发快照，再发变更日志，媒体按 256 KB 分块传输并做整文件哈希校验。
4. 冲突是**上报**给你裁决，不静默按「最后写入者胜」处理。撤销设备会作废其 token；清空会删除桌面端的同步内容，
   包括你在 Mac 上自己录入的咖啡数据。
5. MCP 是另一条独立、默认关闭的路径，它不会把桌面端变成公网服务器。

**本地优先不等于完全不联网。** 核心咖啡记录断网可用，也没有遥测；但链接预览、远程缩略图、嵌入式播放器、
可选 Ollama 与局域网同步都会用到网络。局域网这一段是**未加密的 HTTP**，HMAC 保护的是完整性与防重放，
不提供机密性。TLS 在计划中，尚未落地。

## 📦 平台状态

| 平台 | 状态 | 说明 |
|---|---|---|
| **iOS · App Store** | **已发布 Available** —— [2.0](https://apps.apple.com/us/app/brewphase/id6815591631)（2026-11-17） | 仅 iPhone，iOS 18.0+，免费，美区；含 Coffee + Records + Canvas、库存台账、快记、端侧洞察、问一问、导出与完整备份。局域网同步为桌面端功能，iOS 状态见 [PROJECT_STATUS.md](docs/PROJECT_STATUS.md)。 |
| **iOS · `main`** | **跟随已发布的 2.0 工作区** | Coffee + Records + Canvas 已在 App Store 商品页。`main` 上更新的工作均为 2.0 之后的增量。 |
| **macOS · 桌面端** | **已发布（desktop-v0.2.5）** | arm64 `.dmg` / `.zip` 在 `desktop-v0.2.5`（局域网同步 TLS——同步协议 v2；应用内自动更新闭环；圆桌工作区、Agent Journey、Local MCP），Developer ID 签名，已公证并 stapled。`desktop-v0.2.3` 为上一个正式版。没有 Intel 构建。 |
| **Windows · 桌面端** | **已发布（desktop-v0.2.5），未签名** | NSIS x64 `.exe` + `latest.yml` 在 `desktop-v0.2.5`——CI 构建（Windows 单测已解除阻塞：git 隔离环境 autocrlf 修复 + 平台限制用例显式 skip），叠加 Windows 11 实机验证。关闭窗口收进系统托盘（采集宿主一并隐藏），打包版托盘图标可正常解析。内嵌 YouTube 播放通过回环包装页恢复（错误 153）；0.2.5 修复打包版剩余灰屏（三层 CSP 拦截：origin 快照、meta CSP 回环、youtube-nocookie 守卫）。含 Local MCP runtime（打包自检通过）。无 Authenticode 证书。 |
| **Linux · 桌面端** | **暂不支持** | 配置里保留 `AppImage` target；无构建、无验证。 |
| **MCP** | **已构建，未发布** | 仅桌面端。macOS / Linux 走 Unix socket；Windows Named Pipe 权限未验证，不提供 TCP 退化。 |

「已构建」只表示能从本仓库产出产物，**不等于**可以公开获取。最低系统版本、测试数量、签名细节与已知限制统一维护在
**[docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md)**，其他文档不重复这些容易过时的数据。

## 🚀 开始使用

### 1. 在 iPhone 上

安装 [BrewPhase 2.0](https://apps.apple.com/us/app/brewphase/id6815591631)（iOS 18.0+）。加一包豆、填上烘焙日期，
再记一次冲煮，风味时间线就会自己长出来。Records 与 Canvas 在同一个 App 内。不需要账号，也不需要登录。

### 2. 桌面端

直接从上面的[下载](#-下载)安装：macOS 用已公证 + staple 的 `.dmg`，Windows 用最新的 `.exe`。
分步说明——SHA-256 校验、Gatekeeper / SmartScreen 行为、数据目录、升级与卸载——都在
**[docs/INSTALL.zh-CN.md](docs/INSTALL.zh-CN.md)**（[English](docs/INSTALL.md)）。

想改代码或从源码运行：

```bash
git clone https://github.com/banmu123/BrewPhase.git
cd BrewPhase/Desktop
pnpm install
pnpm dev            # 开发模式，带 HMR
```

[`Desktop/package.json`](Desktop/package.json) 里的其他脚本：

```bash
pnpm typecheck      # node + web 两套 tsc 配置
pnpm test           # Vitest 单测 + 集成测试
pnpm build          # electron-vite 构建
pnpm start          # 预览构建产物
pnpm e2e            # Playwright + 真实 Electron（本机，需要图形会话）
pnpm dist           # electron-vite build + 当前平台的 electron-builder
pnpm dist:mac       # macOS 发布包：签名 + app/DMG 公证 + staple + sha256（需要 APPLE_KEYCHAIN_PROFILE）
pnpm mcp:build      # 独立 stdio MCP server -> out/mcp/stdio.mjs
```

CI 用的是 **Node 22 + pnpm 10.34.5**。不要在开发实例还开着时跑 `pnpm e2e`——两者会争抢单实例锁与同一个
userData 目录。

### 3. 让 iPhone 与桌面端配对

两台设备需要在同一个 Wi-Fi 下。

1. 桌面端打开 **设置 → 设备同步**，显示配对二维码。
2. iPhone 上用 Coffee 首页的「连接桌面端」卡片，或 **更多 → 数据 → 桌面同步** 扫码。
3. 二维码一次性使用、两分钟有效。配对后，手机上的变更会推送到桌面端；v1 的同步是**单向（iOS → 桌面端）**。

冲突裁决与设备撤销的细节见
[`Desktop/docs/REAL_DEVICE_SYNC_GUIDE.md`](Desktop/docs/REAL_DEVICE_SYNC_GUIDE.md) 和
[`Desktop/docs/SYNC_PROTOCOL.md`](Desktop/docs/SYNC_PROTOCOL.md)。真机端到端联调仍在进行中，见[路线图](#-路线图)。

### 4. 需要的话，再接 MCP

在桌面端 **设置 → AI 连接** 里创建带 scope 的客户端 token，再把 MCP 客户端指向 `out/mcp/stdio.mjs`。
可直接复制的 `config.toml` / `mcp.json` 在
[`Desktop/README.md`](Desktop/README.md#mcpai-action-gateway)，这里不重复。

## 🔒 隐私与安全

- **无账号、无遥测。** 两端都没有接入分析、广告、崩溃上报或远程配置 SDK。你的记录留在 iOS 沙盒，或桌面端的
  SQLite + 媒体目录里。
- **Token。** iOS 配对 token 存在 Keychain，不进 `UserDefaults`；桌面端 `devices` / `mcp_clients` 表只存
  `sha256(token)`。MCP token 只显示一次，通过环境变量传给服务端，不放在命令行参数里。
- **权限收窄。** 每个 MCP 客户端有独立 token 和 8 种 scope 的子集；每次请求都在 Electron 主进程重新校验，
  写调用记入 `mcp_operation_log`，且不记录正文、token 或路径。没有 SQL、文件或删除工具。
- **Electron 加固。** `contextIsolation`、sandbox、渲染层关闭 Node 集成、Zod 校验 IPC 并核对 sender、
  自定义媒体协议、CSP。
- **局域网这一段是明文 HTTP，尚无 TLS。** Bearer token、时间戳、nonce 与 HMAC-SHA256 签名用于身份校验和防重放，
  **不加密载荷**。请在你信任的网络里做配对和同步。
- **可选的外网出口。** 添加链接会抓取元数据（有时还有远程预览图），打开播放器会加载 YouTube 或 B 站嵌入页；
  「问一问」可以被指向你自己配置的 Ollama 服务，此时问题文本和检索片段会发往那个地址。核心咖啡记录不依赖以上任何一项。
- **隐私政策。** 源文件是 [`docs/privacy.html`](docs/privacy.html)（中英双语）。公开地址
  `https://banmu123.github.io/BrewPhase/privacy.html` **当前是 404**，因为本仓库尚未启用 GitHub Pages；
  这份政策也早于 `main` 里的 Records / Canvas / 同步功能，在这些能力发布前需要更新。两项都记在
  [PROJECT_STATUS.md](docs/PROJECT_STATUS.md) 里。

「本地优先」说的是数据放在哪里、由谁掌控，不是「一个数据包都不会离开设备」的承诺。

## 🏗️ 架构

- **iOS** —— SwiftUI + SwiftData，Swift 5，iOS 18+，仅 iPhone。纯逻辑在 `Core/`；`RAG/` 放设备端检索、诊断与
  「问一问」引擎（Core ML / Natural Language）；`knowledge/` 是人工整理的咖啡知识库。界面文案统一走 `L()`，
  由 `Tools/Localization/` 生成中英两张 `.lproj` 表。
- **桌面端** —— Electron 45 + electron-vite、React 19、TypeScript、Vite。`main` 持有 SQLite
  （better-sqlite3 + Drizzle）、局域网同步服务、元数据抓取与 MCP Bridge；`renderer` 是 React 应用，
  Canvas 用 Konva，状态用 Zustand；`preload` 只暴露一层经过 Zod 校验的窄 IPC。
- **同步** —— v1 协议跑在局域网 HTTP 上：一次性配对、Bearer 身份、HMAC 签名写入、快照 → 变更日志 →
  媒体分块，冲突显式上报。
- **MCP** —— 独立 stdio Server（MCP SDK），通过 `0700` 目录 / `0600` 权限的 Unix socket 与 Electron 主进程
  用 NDJSON 通信；Windows 走 Named Pipe（ACL 限当前用户）。不监听 TCP。
- **安全模型** —— 两份互补文档：
  [`Desktop/docs/SECURITY_MODEL.md`](Desktop/docs/SECURITY_MODEL.md)（Electron 边界）与
  [`Desktop/docs/MCP_SECURITY.md`](Desktop/docs/MCP_SECURITY.md)（AI 客户端边界）。

```
BrewPhase/                 # iOS 应用 —— SwiftUI + SwiftData
├── App/                   # 入口、Schema、语言管理
├── Features/              # Coffee · Records · Canvas · Settings · Bean · Brew · Ask …
├── Models/ · Core/        # @Model 实体 · 纯领域逻辑
├── RAG/ · Services/       # 设备端检索 · 链接与媒体服务
├── Sync/ · Shared/        # 局域网同步客户端 · 组件 · 主题 · 工具
├── Resources/ · Assets.xcassets/
└── en.lproj/ · zh-Hans.lproj/
BrewPhaseTests/            # XCTest 测试
Desktop/
├── src/main/              # SQLite · 同步服务 · MCP Bridge · 元数据 · 窗口
├── src/preload/ · src/renderer/ · src/shared/ · src/mcp/
├── tests/ · docs/ · build/ · electron-builder.yml
docs/                      # PROJECT_STATUS · 隐私政策 · 设计系统 · 截图
knowledge/                 # 咖啡知识库与来源登记
Tools/                     # 本地化 · 模拟器/截图 · 分析脚本
.github/workflows/         # 桌面端打包工作流
```

## 🧩 Life Path Skill（跨 Agent）

`skills/brewphase-life-path/` 是一个独立的 Agent Skill：借真实人物的可验证人生路径
来理解一个人的处境，而不是给励志语录。任何支持 skill 的 Agent 都能用。BrewPhase
Desktop 是可选的——接上后它能读你自己已确认的方向与工作上下文。

### 用 npx 装

```bash
npx skills add banmu123/BrewPhase
```

### 或者让 Agent 自己装

把这段贴给 Agent：

> 帮我安装 BrewPhase Life Path skill：
> https://github.com/banmu123/BrewPhase
> 读 `skills/brewphase-life-path/references/install.md`，按里面的步骤安装。

那份文件是写给 Agent 看的：找 skills 目录、决定用软链还是复制、逐个核对文件是否
到位，并处理可选的那一步 MCP 接入。

### WorkBuddy

WorkBuddy 从 `~/.workbuddy/skills/`（或 `<workspace>/.workbuddy/skills/`）读 skill：

```bash
git clone https://github.com/banmu123/BrewPhase ~/BrewPhase
ln -s ~/BrewPhase/skills/brewphase-life-path ~/.workbuddy/skills/brewphase-life-path
```

然后重启 WorkBuddy，发一句应该会命中：> 我在现在这份工作里待了六年，说不上差，
但也不觉得自己在往哪里走。

如果回答里是几个不同地域时代的人、带成立条件和代价，说明装上了。

Windows 上 `ln -s` 需要开发者模式。等价写法、不建软链直接复制的做法、以及失败
排查表，都在 [adapters/workbuddy](skills/brewphase-life-path/adapters/workbuddy/README.md)。

### Codex

Codex 从 `.agents/skills/`（或 `.codex/skills/`）读仓库级 skill。在仓库根执行：

```bash
ln -s ../../skills/brewphase-life-path .agents/skills/brewphase-life-path
```

前提是这个仓库就在该工作区内。详见
[adapters/codex](skills/brewphase-life-path/adapters/codex/README.md)。

### 接 BrewPhase MCP（可选）

这一步才让 skill 能读**你自己的**方向，而不只是对话里说的话：

1. BrewPhase Desktop → **设置 → AI 连接** → 建客户端 → 授权 `direction:read`
   （读工作上下文再加 `work_context:read`）
2. 复制 token（只显示一次），把 stdio server 加进 Agent 的 MCP 配置，
   `args` 指向 `Desktop/out/mcp/stdio.mjs`
3. 在 Agent 的连接器设置里**信任**这个 server——新写入的条目不会自己启动

完整 JSON、各 scope 含义与错误码见
[references/brewphase-mcp.md](skills/brewphase-life-path/references/brewphase-mcp.md)。
Agent 不能改你已确认的方向，只能写草稿，由你在应用内确认。

skill 的完整文档：[skills/brewphase-life-path/README.zh-CN.md](skills/brewphase-life-path/README.zh-CN.md)。

## 📚 文档

客观状态——系统要求、发行情况、测试数量、签名、已知限制——只维护在
**[项目状态](docs/PROJECT_STATUS.md)** 一处。其余文档入口：

| 主题 | 文档 |
|---|---|
| **项目状态（权威）** | [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md) |
| **安装说明** —— iPhone、macOS、Windows | [docs/INSTALL.zh-CN.md](docs/INSTALL.zh-CN.md) · [English](docs/INSTALL.md) |
| **截图**（可重新生成） | [docs/screenshots/](docs/screenshots/) · 在 `Desktop/` 下跑 `README_SHOTS=1 npx playwright test readme-shots` |
| **桌面端开发文档** | [Desktop/README.md](Desktop/README.md) |
| 产品范围 | [Desktop/docs/PRODUCT_SCOPE.md](Desktop/docs/PRODUCT_SCOPE.md) |
| 架构 | [Desktop/docs/ARCHITECTURE.md](Desktop/docs/ARCHITECTURE.md) |
| 数据模型映射（iOS ↔ 桌面端） | [Desktop/docs/DATA_MODEL_MAPPING.md](Desktop/docs/DATA_MODEL_MAPPING.md) |
| 同步协议 | [Desktop/docs/SYNC_PROTOCOL.md](Desktop/docs/SYNC_PROTOCOL.md) |
| 同步 / 元数据一致性 | [Desktop/docs/SYNC_METADATA_CONSISTENCY.md](Desktop/docs/SYNC_METADATA_CONSISTENCY.md) |
| 真机同步联调指南 | [Desktop/docs/REAL_DEVICE_SYNC_GUIDE.md](Desktop/docs/REAL_DEVICE_SYNC_GUIDE.md) |
| 安全模型（Electron） | [Desktop/docs/SECURITY_MODEL.md](Desktop/docs/SECURITY_MODEL.md) |
| 画布规格 | [Desktop/docs/CANVAS_SPEC.md](Desktop/docs/CANVAS_SPEC.md) |
| MCP 架构 | [Desktop/docs/MCP_ARCHITECTURE.md](Desktop/docs/MCP_ARCHITECTURE.md) |
| MCP 工具（27 个） | [Desktop/docs/MCP_TOOLS.md](Desktop/docs/MCP_TOOLS.md) |
| MCP 安全 | [Desktop/docs/MCP_SECURITY.md](Desktop/docs/MCP_SECURITY.md) |
| Life Path Skill（跨 Agent） | [skills/brewphase-life-path/README.zh-CN.md](skills/brewphase-life-path/README.zh-CN.md) |
| 路线图 | [Desktop/docs/ROADMAP.md](Desktop/docs/ROADMAP.md) |
| 两端功能对齐审计 | [Desktop/docs/FEATURE_PARITY_AUDIT.md](Desktop/docs/FEATURE_PARITY_AUDIT.md) |
| 设计系统 | [docs/design/BrewPhase-Design-System-v1.md](docs/design/BrewPhase-Design-System-v1.md) |
| 工作空间设计 | [Desktop/docs/CAFE_WORKSPACE_DESIGN.md](Desktop/docs/CAFE_WORKSPACE_DESIGN.md) |
| 复用审计（BrewPing → BrewPhase） | [Desktop/docs/BREWPING_REUSE_AUDIT.md](Desktop/docs/BREWPING_REUSE_AUDIT.md) |
| 隐私政策（源文件） | [docs/privacy.html](docs/privacy.html) |
| 咖啡知识库 | [knowledge/SOURCE_REGISTRY.md](knowledge/SOURCE_REGISTRY.md) · [knowledge/_method/METHODOLOGY.md](knowledge/_method/METHODOLOGY.md) |
| 独立审查与分析 | [BrewPhase-Independent-Audit-2026-11.md](BrewPhase-Independent-Audit-2026-11.md) · [BrewPhase-DataConsistency-Phase1-2026-11.md](BrewPhase-DataConsistency-Phase1-2026-11.md) · [BrewPhase-Agent-Phase1-Analysis.md](BrewPhase-Agent-Phase1-Analysis.md) |

## 🤝 开发与贡献

**环境要求**：iOS 需要 macOS + Xcode；桌面端需要 Node 22 + pnpm 10.34.5。

```bash
# 桌面端 —— 本机完整检查
cd Desktop
pnpm install
pnpm typecheck && pnpm test && pnpm build && pnpm e2e

# iOS —— 构建与测试（完整流程见 Tools/run.sh）
xcodebuild test -scheme BrewPhase -destination 'platform=iOS Simulator,name=iPhone 16 Pro'

# 本地化 —— 重新生成并校验两张字符串表
python3 Tools/Localization/generate.py
python3 Tools/Localization/check.py
```

测试数量与统计方式记在 [PROJECT_STATUS.md §4](docs/PROJECT_STATUS.md#4-test--ci-status)，这里刻意不重复。
Playwright e2e 需要图形会话，**没有进 CI**。

**当前 CI**：[`.github/workflows/desktop-release.yml`](.github/workflows/desktop-release.yml) 在 macOS 与 Windows
runner 上跑 typecheck → 单测 → build → 打包，但只在推送 `desktop-v*` tag 或手动触发时执行。安装包始终上传为
artifact；tag 推送额外创建**草稿** Release，手动触发时填写 `release_tag` 则可把安装包上传为**已有 Release**
的资产（`desktop-v0.1.0` 的 Windows 包就是这样补发的）。目前还没有 PR 级 CI。

**贡献方式**：欢迎 issue 和 PR，但仓库暂时没有 `CONTRIBUTING.md`，也还没有声明许可证（见[许可](#-许可)）。
改动较大时建议先开 issue 对齐范围。面向用户的文案必须走 `L()`，并同步两张 `.lproj` 表。

## 🗺️ 路线图

方向，不是承诺。

**`main` 中已实现**（不代表已发布）：Coffee、Records、Canvas、桌面协同版、局域网同步、MCP V1、备份/恢复、
导出、双语界面、打包配置。

**进行中**
- 配对、媒体传输、冲突裁决与设备撤销的真机端到端验证。
- Windows 实机安装与冒烟测试；为 Windows 安装包补 Authenticode 签名。
- 更新隐私政策以覆盖新能力；独立下载页不再列入计划（iOS 应用内直接指向 GitHub Releases）。
- Bonjour 自动发现、局域网同步的 TLS、Intel Mac 构建、更新的自动下载与安装（版本检查提示已实现）。

**计划中**
- 双向同步、桌面端视频播放与系统提醒调度。
- 画布手绘工具——**前提是** iOS 补上对应模型，在此之前不宣称跨端可见。
- 桌面端自动更新。

**不做**：账号、云同步、社交信息流、AI 自动整理你的资料库，以及把 Canvas 变成流程图 / 白板工具。

## ⚠️ 商标说明

Apple、App Store、Xcode、Swift 是 Apple Inc. 的商标；Codex 是 OpenAI 的商标；WorkBuddy、YouTube（Google）、
哔哩哔哩、X、GitHub、Ollama、Electron、React、MCP 等名称与商标归各自权利人所有。此处仅用于说明兼容性或所用技术，
BrewPhase 与上述任何一方均无隶属、背书或赞助关系。

## 📄 许可

**尚未声明许可证。** 本仓库没有 `LICENSE` 文件，GitHub 也未检测到许可证。在维护者补上之前，默认状态是
*保留所有权利*——如需复用、分发 fork 或把代码并入其他项目，请先开 issue 沟通。README 顶部的 `License`
徽章刻意指向这一节，而不是一个不存在的文件。

## 🙏 致谢

- [Swift](https://www.swift.org/)、SwiftUI、SwiftData —— iPhone 应用
- [Electron](https://www.electronjs.org/)、[electron-vite](https://electron-vite.org/)、
  [React](https://react.dev/)、[TypeScript](https://www.typescriptlang.org/)、[Vite](https://vite.dev/) —— 桌面端
- [SQLite](https://www.sqlite.org/) 与 [better-sqlite3](https://github.com/WiseLibs/better-sqlite3)、
  [Drizzle ORM](https://orm.drizzle.team/) —— 桌面端存储
- [Konva](https://konvajs.org/) —— Canvas 渲染；[Zod](https://zod.dev/) —— IPC 校验；
  [Zustand](https://zustand-demo.pmnd.rs/) —— 渲染层状态
- [Model Context Protocol](https://modelcontextprotocol.io/) —— stdio AI 网关
- [Vitest](https://vitest.dev/)、[Playwright](https://playwright.dev/) —— 测试；
  [electron-builder](https://www.electron.build/) —— 打包
- [shields.io](https://shields.io/) —— README 徽章

BrewPhase 自带整理过的咖啡知识库，放在 `knowledge/`，第三方来源登记见
[knowledge/SOURCE_REGISTRY.md](knowledge/SOURCE_REGISTRY.md)。
