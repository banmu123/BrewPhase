# BrewPhase 海外产品发布与推广报告

执行日期：2026-12-18
执行人角色：CommitBrew 海外产品发布负责人
产品：BrewPhase（品牌 CommitBrew）
核心原则：真实发布 > 高质量产品介绍 > 有价值的社区曝光 > 单纯收录数量。不虚构、不付费、不重复提交。

---

## 0. 执行前的产品事实核对（所有对外文案的依据）

已实际检查 GitHub 仓库、README、最新 Release、commitbrew.com 官网、仓库内真实截图。关键边界：

| 项目 | 核实的真实状态 |
|---|---|
| iOS App Store | **2.0**（2026-11-17 发布；2026-12-18 在 App Store 公开页核实）—— Coffee + Records + Canvas 三空间全部上架，含库存账本、30 秒快记、端侧洞察、Ask、导出与完整备份；iPhone、iOS 18+、免费、美区、中英双语。 |
| iOS 版本校正 | 本报告初稿依据滞后的 README 写成"1.1 仅 Coffee、2.0 未发布"，已据 App Store 公开页纠正。Xcode `MARKETING_VERSION = 2.0` 与实际上架版本一致。LAN sync / Local MCP 仍为桌面端专属。 |
| Desktop 0.2.5（已发布） | Coffee + Records + Canvas + Local MCP + LAN sync over TLS v2；macOS arm64 已签名/公证/公证票据，Windows x64 未签名。 |
| AI 协作 | 可选的、需显式授权的桌面本地 MCP 网关；**关闭 AI 后产品照样可用**。不是"必须开启的 AI 应用"。 |
| Remote MCP / OAuth / 跨模型 | **未作为正式功能宣传**。历史里有 remote-mcp 的实现/测试文档，但不属于已全面可用的正式能力，文案中一律不宣称。 |
| 账户 / 云 / 同步服务器 | 无账户、无托管数据库、无项目运营的同步服务器。Local-first ≠ 纯离线（链接预览、缩略图、嵌入播放、可选 Ollama、LAN sync 会联网）。 |
| 授权 / 定价 | 仓库**未声明 License**（all rights reserved）——不可称 open source / MIT。产品免费，无付费档。 |
| 品牌理念 | "Your thoughts, experiences, and creations should always belong to you." / 一个人长期积累的表达、思想、经验和创造，应该始终属于他自己。 |

对外定位据此确定：**Local-first Personal Workspace，从 Coffee 切入，延伸到 Records / Canvas / AI Collaboration**，而非"咖啡记录 App"。

---

## 1. 已完成的平台

### 1.1 Product Hunt — Scheduled（已排期发布）
- 账号：zk Chen（@zk_chen，个人 Maker 账号，已登录）
- 产品页：https://www.producthunt.com/products/brewphase?launch=brewphase
- 编辑页：https://www.producthunt.com/posts/brewphase/edit
- 已完成：Name=BrewPhase；Tagline="A quiet, local-first home for coffee, notes and ideas"；Description；**Logo**；**4 张真实截图**（Studio / Coffee / Records / Canvas）；**Maker Comment**（2.0 三空间版本，讲述为何开发、为何 local-first、数据所有权、可选 AI）；定价=Free；身份=I made this。**7 项必填全部完成。**
- 发布状态：**已排期 2026-12-22 12:01am PT**（避开周末、选周二；PH 展示一整天）。账号后台确认 Scheduled：Not scheduled=0 / Scheduled=1。日期可随时改。
- 未购买 upvotes / ads，未制造虚假互动。
- 待本人：launch 当天用 Launch Day dashboard 回复评论、在社交渠道分享真实链接（不索取 upvotes）。

### 1.2 DevHunt — Submitted（已提交，免费永久 Listing）
- 账号：John Rush（已登录）
- Listing：https://devhunt.org/tool/brewphase
- 已完成：Logo + 3 张截图 + 简介 + Slogan + GitHub 链接 + Free 定价 + 类别（AI / AI Coding）+ Maker comment。
- 状态：已进入**免费队列**（nofollow，约 10,658 个产品在前面）。付费方案（$49 dofollow / $19 basic）**未购买**。
- 待本人（可选，免费）：在 X / LinkedIn 发帖并回填链接，每项可前移至少 1000 位——需本人社交账号操作。

---

## 2. 需本人操作的平台（未擅自提交，未虚构结果）

| 平台 | 状态 | 卡点 | 已完成准备 | 本人需做什么 |
|---|---|---|---|---|
| Origin Tech | Blocked | email 必填，用户未提供 | 表单已填：链接=GitHub 仓库、姓名=zk Chen；Turnstile 人机验证已自动通过；sponsored video 未勾选 | 提供一个联系邮箱，点"Write my listing"（免费人工审核约两天） |
| Reddit | Blocked | 账号 Chenzk20 被标记为 application account，页面要求"验证你是真人" | r/SideProject 英文文案已写好（见 ENGLISH_ASSETS.md，仿 BrewPing 旧帖真实风格） | 完成真人验证；发布前复核 subreddit 规则；建议发 r/SideProject，可选 r/indiehackers / r/ChatGPTCoding |
| Hacker News | Blocked | 未登录（提交页明确"You have to be logged in"） | Show HN 草稿已写好（技术向，含 MCP gateway 细节与边界） | 登录 HN 账号后提交 Show HN |
| LaunchNest | Blocked | 未登录（/submit 重定向到 /signin） | 已确认免费 Listing 路径 | 登录/注册后免费提交；不买付费竞价 |
| Uneed | Blocked | 保存需注册/登录账号 | 产品信息已填并**预览成功**（BrewPhase + GitHub 链接，描述抓取正常） | 登录账号保存免费排队；如需 Badge，先确认展示形式、不影响官网品牌 |
| Peerlist | Blocked | 未登录（点击 Launch 弹出登录框） | 项目介绍已复用英文素材 | 登录账号后在最新一周 Launchpad 免费发布 |

说明：以上平台均**未提交、未虚构**。卡点全部是账号登录 / 身份验证 / 本人邮箱——属于任务规则中"必须本人确认"的环节。

---

## 3. 软件分发渠道评估

| 渠道 | 结论 | 依据 |
|---|---|---|
| Homebrew Cask | Draft Ready（不提交，需授权） | macOS arm64 包技术项达标：Developer ID 签名 + 公证 + stapled、sha256 齐全、`prerelease=false`、稳定直链。**Cask 定义草案**：`url` = https://github.com/banmu123/BrewPhase/releases/download/desktop-v0.2.5/BrewPhase-0.2.5-mac-arm64.dmg ，`sha256` = `9f3e3e404ef78f37a5998967623793a1638b69e3bd6655ecd45747b5c8850019` ，`version` = `0.2.5` ，`app` = `BrewPhase.app` ，`homepage` = https://commitbrew.com/ 。但提交需 GitHub PR + 本人账号，且属"发布正式安装包"，按约定需本人授权，未实际提交。注意：0.2.x 仍快速迭代、桌面端是 companion 定位，本人可判断是否等更稳定版本再上 Cask。 |
| WinGet | Rejected（不提交） | Windows x64 安装包**未签名**（SmartScreen 警告，README 明确 Authenticode signing 仍 in progress）。不满足"签名验证符合"前提。待签名完成后再评估。 |

---

## 4. BrewPing 历史渠道复刻情况

从浏览器历史记录中确认 BrewPing 此前实际使用的海外推广渠道：
- **Product Hunt** ✅ 已复刻（BrewPhase 已排期 Dec 22）
- **DevHunt** ✅ 已复刻（免费队列）
- **Origin Tech** ⏸ 已填表，待本人邮箱提交
- **Reddit**（r/SideProject 实发帖）⏸ 文案已备，待本人真人验证后发布

历史中**未发现** LaunchNest / Uneed / Peerlist / Hacker News 的 BrewPing 使用痕迹——这些是本次按任务要求新增的渠道，已逐一评估（见第 2 节）。

---

## 5. 发布素材（真实、按品牌视觉）

- 统一英文素材（14 项产品资料 + PH Maker Story + Show HN + Reddit 文案）：`launch-assets/ENGLISH_ASSETS.md`
- 进度跟踪表：`launch-assets/LAUNCH_TRACKER.md`
- Logo：`launch-assets/images/logo/brewphase-logo-1024.png`（1024×1024，米色底 + 咖啡豆 + 环形，来自 App Icon）
- 截图（真实产品 UI，非虚构）：
  - Desktop 1920×1141：Studio / Coffee / Records / Canvas（`launch-assets/images/screenshots/other/`）
  - iPhone 414×900：today's pick / flavour over time / brew log（`launch-assets/images/screenshots/ph/`）
- 未制作 GIF / 演示视频：仓库内无现成演示视频，未用虚构素材替代；如需可由本人录制后补。

---

## 6. 已公开发布的页面 / 审核中的页面

- **已公开（Listing 已生效）**：https://devhunt.org/tool/brewphase （免费队列，nofollow）
- **已排期（Dec 22，未到 launch 日）**：https://www.producthunt.com/products/brewphase?launch=brewphase
- **审核中**：无（Origin Tech 尚未提交）
- **反向链接（backlink）**：DevHunt 为 **nofollow**，不传递 SEO 权重；升级为 dofollow DR 71 需付费，未购买。其余平台尚未发布，暂无反向链接。

---

## 7. 费用与付费项

本次执行**未花费任何费用**。所有遇到付费选项的地方均选择免费路径并记录：
- Product Hunt：未购买 Ads / upvotes
- DevHunt：未购买 $49 dofollow / $19 basic，选择 Free queue
- Origin Tech：未勾选 $49 sponsored video
- Uneed：不买 fast-track
- LaunchNest：不买付费竞价
- Homebrew / WinGet：免费渠道，无付费

---

## 8. 后续推广建议

1. **优先解锁本人卡点**：完成 Reddit 真人验证、提供 Origin Tech 邮箱、登录 HN / LaunchNest / Uneed / Peerlist。这些是零成本高价值的曝光，卡点都在账号验证。
2. **Product Hunt launch 日**：已排期 Dec 22 12:01am PT；当天用 Launch Day dashboard 在线回复评论、分享真实链接，不买互动、不索取 upvotes。日期可随时改。
3. **DevHunt 免费前移**：用本人 X / LinkedIn 发帖并回填链接，可免费前移 1000+ 位。
4. **内容型曝光**：以本地优先 + 数据所有权 + 可选授权 AI 网关为技术叙事，投 Show HN 和 r/SideProject；BrewPhase 的 MCP gateway（无 TCP listener、无 SQL、无 delete tool）是真实且能吸引开发者的点。
5. **官网增强**：commitbrew.com 的 BrewPhase 板块目前定位是"coffee journal"，若要突出 Personal Workspace / PKM / AI Collaboration，建议本人更新官网文案（属修改生产网站核心配置，需授权）。
6. **分发渠道**：待 Windows 安装包完成 Authenticode 签名后再评估 WinGet；Homebrew Cask 是否提交由本人判断时机（0.2.x 仍在快速迭代）。
7. **合规提醒**：仓库无 License；若未来对外强调 open source，需先补 LICENSE 文件。

---

## 9. 需要本人明确授权 / 操作的事项汇总

- [x] Product Hunt：已排期 Dec 22 12:01am PT（已完成，日期可改）
- [ ] Product Hunt：launch 当天在线回复评论、分享真实链接
- [ ] Origin Tech：提供联系邮箱（免费提交，Turnstile 已过）
- [ ] Reddit：完成"验证你是真人"，复核 r/SideProject 规则后发布
- [ ] Hacker News / LaunchNest / Uneed / Peerlist：登录对应账号（或用 Google 登录）后完成免费提交
- [ ] DevHunt（可选）：用本人社交账号发帖前移
- [ ] Homebrew Cask：确认是否授权提交 PR（发布正式安装包）
- [ ] 官网文案升级（可选，需授权修改生产网站）
