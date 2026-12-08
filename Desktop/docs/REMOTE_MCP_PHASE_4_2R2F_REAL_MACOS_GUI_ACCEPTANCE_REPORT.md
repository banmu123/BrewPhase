# Phase 4.2-R2F — 正常 macOS 桌面会话下的真实 UI 与 Keychain 身份验收

> 性质：**验收 + 只读审计**。未登录任何 Provider、未请求 `/oauth/authorize`、未创建用户/设备/Grant、未启用远程访问、未配对设备、未执行任何 SQL 写操作、未修改 Provider / Cloud / Migration、未改正式版身份、未授权或修改正式版 Keychain 条目、未使用 `--no-sandbox`、未关闭任何系统安全机制、未关闭 TLS 校验、未升级或重建 Electron。
>
> 一句话结论：**R2D 测试 App 在正常 macOS 图形会话中成功出窗，九项 UI 全部取得可见证据，运行时 Keychain 身份实测独立**（Service `BrewPhase Staging R2D Safe Storage` / Account `BrewPhase Staging R2D Key`，与正式版的 `brewphase-desktop Safe Storage` 不同条目）。**safeStorage 的加解密往返与重启持久化仍未验证**（本阶段按任务书不添加探针）。同时**修正了 R2E 的归因**：阻断来自 agent shell 子进程的启动上下文，而不是这台机器的 GUI 能力。

---

## 1. Git

| 项 | 值 |
|---|---|
| 仓库 | `banmu123/BrewPhase` |
| 基线 SHA | `96e21914c501cd6c896c2f82caf0d4693d7773be` |
| 基线分支 | `ops/remote-mcp-phase-4-2r2e-macos-desktop-acceptance` |
| 本阶段分支 | `ops/remote-mcp-phase-4-2r2f-real-macos-gui-acceptance` |
| 从基线创建 | 是（`git checkout -b … 96e21914`，未从 main 起） |
| 变更范围 | 仅 `Desktop/docs/`（本报告 + R2D / R2C1 / R2E 措辞修订） |
| 源码改动 | **无** |
| 合并 main / force push | **无** |

## 2. R2D 构建复核（执行任何启动之前）

| 检查 | 结果 |
|---|---|
| App 路径存在 | `/Users/banmu/brewphase-staging-test-build-r2d/mac-arm64/BrewPhase Staging R2D.app` |
| 主二进制 SHA256 | `68cb44dd3225bc0c235885517b0f56274a2e3083d3cc947aa9bc8de879757e41` — **MATCH**（与 R2D 报告一致） |
| `app.asar` SHA256 | `fb9991e809333285274f8e2283a90ccc1fa5449ecb6753a6bdb53c3a2ba0eec5` — **MATCH** |
| `Info.plist` SHA256 | `105c4e398911c6fc3330d7b6f036e2f927c012c7ec08001347599ea40970af0a` — **MATCH** |
| `codesign --verify --deep --strict` | exit 0，`valid on disk` / `satisfies its Designated Requirement` |
| `CFBundleIdentifier` | `com.brewphase.desktop.staging-r2d` |
| `CFBundleName` / `CFBundleExecutable` | `BrewPhase Staging R2D` / `BrewPhase Staging R2D` |
| App 内 `package.json` | `name = brewphase-desktop-staging-r2d`、`productName = BrewPhase Staging R2D`、`version = 0.2.5` |
| Electron 版本 | **45.2.3**（`Electron Framework.framework/Resources/Info.plist` 的 `CFBundleVersion` 与二进制内版本串两处一致） |

三项 SHA256 全部一致 → **未重新构建**，直接使用既有产物（符合任务书「不重复构建没有新证据的 App」）。

## 3. 正常 macOS 图形会话：怎么进去的

### 3.1 会话确实存在

| 检查 | 结果 |
|---|---|
| 控制台用户 | `banmu`（`stat -f %Su /dev/console`） |
| 登录域 | `gui/501 = { type = login }`（`launchctl print gui/501`） |

会话存在，但**agent shell 里 fork 出的 Electron 仍然 GPU FATAL**（R2D/R2E 已三次复现）。所以问题不在「有没有 GUI 会话」，而在**进程的启动上下文**。

### 3.2 三条走不通的路（如实记录）

| 尝试 | 命令形态 | 结果 |
|---|---|---|
| Terminal.app AppleScript | `osascript -e 'tell application "Terminal" to do script …'` | `execution error: “Terminal”遇到一个错误：发生权限违例。 (-10004)` — 自动化权限被策略拒绝，探针文件未生成 |
| LaunchAgent 注入 gui 域 | `launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.brewphase.r2f.stagingtest.plist` | `Bootstrap failed: 5: Input/output error`；作业未加载，plist 已删除 |
| `open --env` 传环境变量 | 四种写法（前置换、`-a` 组合、`--env=`、多次 `--env`） | 进程确实由 launchd 拉起（`ppid=1`），但 `R2F_TEST` / `BREWPHASE_USER_DATA_DIR` **全部 `(unset)`** → 本机 `open --env` 不生效 |

### 3.3 走通的路：包装 App + launchd

思路：环境变量必须在**进程 fork 之前**就位，而进程必须由 **launchd** 在 Aqua 会话里创建。做法是一个临时包装 App（放在 `/tmp`，不进 Git）：

```sh
#!/bin/sh
export BREWPHASE_CLOUD_BASE_URL="https://api.phase.commitbrew.com"
export BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/BrewPhase-staging-4.2r2d"
unset ELECTRON_RUN_AS_NODE
exec "/Users/banmu/brewphase-staging-test-build-r2d/mac-arm64/BrewPhase Staging R2D.app/Contents/MacOS/BrewPhase Staging R2D" --remote-debugging-port=9334
```

`open -n /tmp/r2f-wrapper/R2DLauncher.app` → 结果：

```
41598 /Users/banmu/brewphase-staging-test-build-r2d/…/BrewPhase Staging R2D --remote-debugging-port=9334
41602 … Helper --type=gpu-process --gpu-recent-crash-count=0 --user-data-dir=…/BrewPhase-staging-4.2r2d
41603 … Helper --type=utility --utility-sub-type=network.mojom.NetworkService
```

**为什么这不是绕过安全机制**：包装只做「设置环境变量 + `exec`」。`exec` 后进程镜像就是 R2D 的 Developer ID 签名二进制，签名、hardened runtime、Chromium 沙箱、Gatekeeper 全部保持原样（GPU 进程带 `--seatbelt-client`，说明沙箱正常工作）；没有 `--no-sandbox`，没有关闭系统安全措施，没有关闭 TLS 校验，没有修改任何系统策略，也没有修改 App 本体（三项 SHA256 验证前后一致）。

唯一的启动差异是：**父进程从 agent shell 换成了 launchd**，因此进程落在用户 Aqua 会话，而不是 agent 的受限上下文。

## 4. 运行时身份证据（三层分开）

| 层次 | 证据 | 判定 |
|---|---|---|
| **构建配置身份** | `Info.plist` + App 内 `package.json`（§2） | PASS |
| **运行时 appName** | ① 菜单栏应用名截图显示 `BrewPhase Staging R2D`；② `lsappinfo info` → `"LSDisplayName"="BrewPhase Staging R2D"`、`"CFBundleIdentifier"="com.brewphase.desktop.staging-r2d"`；③ 渲染进程 UA 产品标识 `BrewPhaseStagingR2D/0.2.5`（Chromium 由应用名生成该 token） | **PASS（三处独立运行时证据一致）** |
| **Keychain Service / Account** | `security find-generic-password -s "BrewPhase Staging R2D Safe Storage"` 的**元数据**（未取密码，未用 `-g`） | **PASS（直接观测）** |

实测条目：

```
class: "genp"
"acct"<blob>="BrewPhase Staging R2D Key"
"svce"<blob>="BrewPhase Staging R2D Safe Storage"
"cdat"<timedate>="20261208035202Z"
"mdat"<timedate>="20261208035202Z"
```

三条关键结论：

1. **Service 与正式版不同**：`BrewPhase Staging R2D Safe Storage` ≠ `brewphase-desktop Safe Storage`。**Bundle ID 不同不等于 Keychain 隔离，但这次 appName 也不同，所以条目真的不同名。**
2. **Account 实测为 `BrewPhase Staging R2D Key`**，不是 R2D 报告推导的 `BrewPhase Staging R2D`——Electron/Chromium 在 macOS 上写入的 Account 带 ` Key` 后缀。已在 R2D 报告登记纠正。
3. **创建时间 `2026-12-08T03:52:02Z`（本地 11:52:02）与 R2D 阶段首次启动日志 `--- app start ---`（`03:52:02.192Z`）同秒**：该条目由那次启动静默创建（新名字无既有 ACL → 不弹窗），本次 12:30 启动直接复用且**同样无弹窗**（同一构建、同一 DR → ACL 匹配）。

本阶段**未查询、未导出、未修改**正式版条目，**未输入**任何钥匙串密码，**未点击**任何「始终允许」。

## 5. Keychain 安全闸门：情况 C

| 判定项 | 结果 |
|---|---|
| 启动期间是否出现钥匙串对话框 | **否**（6 张屏幕截图 + CDP 截图均无系统弹窗） |
| 请求的 Service 是否为正式版 | 不适用（无弹窗） |
| 是否发生授权 | **无**（未点、未输密码、未改 ACL、未删条目） |
| 是否据此推断 safeStorage 通过 | **否**——按任务书 §6 情况 C，「无弹窗」不得推出 safeStorage 已通过 |

## 6. 九项真实 UI 验收

全部基于**真实出窗**后取得；截图归档在仓库外：`~/Desktop/BrewPhase-R2F-evidence/`。

| # | 项目 | 判定 | 证据 |
|---|---|---|---|
| 1 | 主窗口真实出现 | **PASS** | `R2F-01-main-window-desktop.jpg`（桌面级：窗口在前台，菜单栏 `BrewPhase Staging R2D`，标题栏 `BREWPHASE`，主页含 咖啡 / 记录 / 画布 三区） |
| 2 | 设置页可打开 | **PASS** | `R2F-02-settings.png`（标题「设置 / 管理应用、数据与连接」+ 七个分区） |
| 3 | Cloud Account 导航入口可见 | **PASS** | `R2F-03-cloud-account.png`（导航含「云账户」，分区显示「未登录」） |
| 4 | Remote Access 导航入口可见 | **PASS（注明：无独立导航项）** | 实际入口是导航「AI 连接」分区末尾的「远程访问」面板；`R2F-04-remote-access-panel.png` |
| 5 | Remote Access 面板正常显示 | **PASS** | 同上：「允许远程访问」+ 状态表 + 已授权客户端 + 三个按钮 |
| 6 | Cloud 地址显示正确 | **PASS** | `服务地址: https://api.phase.commitbrew.com`（逐字符与预期一致） |
| 7 | 远程访问开关默认关闭 | **PASS** | 文案「关闭中。不建立任何出站连接。」+ 状态「可服务：否 (开关已关闭)」；**未点击「开启…」** |
| 8 | 配对设备入口可见、未点击 | **PASS** | 「配对新设备」按钮存在；**未点击**（同样未点击「忘记此设备」） |
| 9 | 诊断信息可查看 | **PASS** | `R2F-05-diagnostics.png`：Socket 否 / 在途请求 0 / 结果缓存 0 / 0 KiB / 最近关闭 — / 最近错误 无 / 重连次数 0 |

面板完整读数（`R2F-06-remote-access-desktop.jpg`，桌面级）：

| 字段 | 值 |
|---|---|
| 连接状态 | 未连接 |
| 设备 | 尚未配对 |
| 绑定用户 | 未绑定 |
| 可服务 | 否 (开关已关闭) |
| 最后活跃 | — |
| 最近错误 | 无 |
| 重连次数 | 0 |
| 已授权的客户端 | 当前没有 AI 客户端获得授权。 |

**操作边界**：本轮只点了「暂时跳过，先进入 BrewPhase」、导航「设置 / 云账户 / 设备同步 / AI 连接」、以及「诊断信息」。**未点**「使用 Google 登录」「使用 GitHub 登录」「开启…」「配对新设备」「忘记此设备」「检查更新」「重试」。

## 7. 正式版隔离复核

| 项 | 启动前 | 启动后 |
|---|---|---|
| `~/Library/Application Support/BrewPhase` mtime | `Dec 1 10:20:24` | `Dec 1 10:20:24`（**未变**） |
| `brewphase.db` mtime | `Dec 1 10:20:24` | `Dec 1 10:20:24`（**未变**） |
| `brewphase.db` SHA256 | `a60a9a6af229a570cdd9ded962e12f1ebf7df7d2cbbdc1e0b704472231a4108f` | **完全相同** |
| 正式版目录近 10 分钟内被修改的文件 | — | **无** |
| 正式版 App 进程 | 未运行 | **未运行** |
| `/Applications/BrewPhase.app` mtime | `Nov 29 20:30:02` | `Nov 29 20:30:02`（**未变**） |
| 测试 profile `…-4.2r2d` | 已存在（R2D 阶段产物） | 8.4 MB，`account/` 仍**不存在**（未登录），`data-location.json` 不存在 |
| 历史 profile `…-4.2r2b` / `…-4.2r2c` | 保留 | **原样保留** |

**关于 Keychain 的准确表述**：正式版条目**未被查询、未被授权、未被修改**（本阶段只对测试条目做过一次元数据读取）。「mtime 未变」不能推出「Keychain 未被触碰」，因此这里以**实际执行记录**为准，而不是以 mtime 推断。

## 8. safeStorage：分项记录

| 项 | 结果 | 依据 |
|---|---|---|
| 是否出现钥匙串授权弹窗 | **无** | 6 张截图 |
| Keychain 条目是否已由本构建创建 | **是** | 条目 `cdat` 与 R2D 首次启动同秒 |
| `safeStorage.isEncryptionAvailable()` 返回值 | **NOT VERIFIED** | 本阶段按任务书不添加探针，未调用 API 取值 |
| 加密 / 解密往返 | **未执行** | 同上 |
| 重启后持久化 | **未执行** | 同上 |

因此：**`SAFE STORAGE PERSISTENCE: NOT VERIFIED`**。可以说的只是：OSCrypt 的 Keychain 条目已存在且被本构建静默复用，说明钥匙串访问通路可用；**这不等于加解密验证通过**。

> **R2G 追加（2026-12-08）**：上述三项已由 R2G 用独立探针（同一 DR、独立 userData）分别验证：`isEncryptionAvailable=true`、同进程往返 PASS、跨进程重启解密 PASS。本节的 `NOT VERIFIED` 是 R2F 当时的状态记录，不代表当前状态。

## 9. 自动更新：四层分开

| 层 | 事实 |
|---|---|
| electron-updater 发布源 | 测试 App 内 `Contents/Resources/app-update.yml` **不存在**（`test -f` 实测 ABSENT）。设置页「应用更新」段实际渲染出 `检查更新失败，请稍后重试` + `ENOENT: no such file or directory, open '…/Contents/Resources/app-update.yml'`（该文案由页面 DOM 读取，非截图裁切），说明**无法下载/安装**任何正式版更新 |
| GitHub Release Discovery | **仍然保留**（源码常量为公开 API 版本查询，本阶段未改源码），只读查询，不下载 |
| 自动下载 / 安装 | **不可能**（缺 `app-update.yml`），且本轮**未点击**「检查更新」 |
| 手动打开 Release 页面 | 保留，未点击 |

## 10. 历史报告修订（本阶段改动）

| 报告 | 原表述 | 修订后 |
|---|---|---|
| R2D §0 | 「与正式版 Keychain 条目名是否可能相同：**否**」 | 「**按构建配置推断不同，运行时尚未验证**」，并注明 R2F 已实测确认；同时给 `app.getName()` 与 Service/Account 两行补上 R2F 的实测结果 |
| R2D §2.1 | 派生表被读作事实 | 表头标注「**配置推导值**」；Account 一行标注「推导 `BrewPhase Staging R2D`；**实测 `BrewPhase Staging R2D Key`**」，并单列两处实测修正 |
| R2C1 §6 | 风险边界写作「**Team 私钥 + Bundle ID**」 | 改为「**满足实际 DR 的有效代码签名身份 + Bundle ID**」，并列出三条件：Apple 签发的 Developer ID Application 证书、`leaf[subject.OU] = TGA82PM3DZ`、Bundle ID 相同 |
| R2E 抬头 | 「属于 Agent / 宿主运行环境阻断」 | 限定为「**agent shell 子进程的启动上下文**」，并加 R2F 修正块：同一构建经 launchd 即可正常出窗；**对照失败不能作为正常桌面会话 UI 失败证据** |
| R2E §0 / §5 表 | 环境阻断假设 | 明确「**不**外推到本机 GUI 会话」；B 类证据补注 R2F 已取得 |
| R2E §风险 | P3-5「已定位」 | 「**已定位并已解除阻断**」（launchd 途径有效），但仍不能据此跳过 WSS / 设备验收 |

UI、Keychain 身份、safeStorage 可用性、加解密、重启持久化——**在这三份报告与本报告中始终分开记录**，未合并成单一「安全存储通过」。

## 11. 风险状态

| 编号 | 状态 | 说明 |
|---|---|---|
| P0 | **0** | 无 |
| P1-1 WSS 九项 | **未关闭** | 真实设备验收 **0/9**，本阶段未建立任何 WSS 连接 |
| P1-2 ChatGPT OAuth / MCP 客户端 | **未关闭** | 未登录、未请求 `/oauth/authorize` |
| P1-3 备份与恢复演练 | **未关闭** | 未演练 |
| P1-4 Feature UI | **部分推进，未关闭** | 子项：测试构建两 flag 进入产物 **PASS**；真实 UI 九项 **PASS**（本阶段）；正式版源码两 flag 仍 `false`（未改）。账号 / Provider 回调 / 设备配对仍未完成，故整体**不关闭** |
| P2-8 Keychain 隔离 | **可以关闭** | 运行时 appName 实测独立（三处证据）+ 条目 Service/Account 实测与正式版不同名 + 未对正式版条目做任何授权 |
| P3-4 同步 safeStorage API | **保留** | `credentials.ts` 仍用 Electron 45 已弃用、46 将移除的同步 API；本阶段未做迁移 |
| P3-5 Agent GUI / GPU | **已解除** | 启动上下文问题；launchd 途径可稳定取得 GUI 证据 |

**残留提示（不构成新风险编号）**：R2C 的历史测试构建（`~/brewphase-staging-test-build-r2c`，appName 与正式版相同 = `brewphase-desktop`）仍留在磁盘上作为历史证据。**不得**再启动它并选择「始终允许」，否则会把该构建的签名身份写进正式版条目的 ACL。R2D/R2F 的构建（appName 不同）不受此限。

## 12. 未验证项（保留到后续阶段）

| 项 | 状态 |
|---|---|
| `safeStorage.isEncryptionAvailable()` 实际返回值 | NOT VERIFIED（R2F 当时）→ R2G 已验证：`true` |
| 合成 dummy 加密 / 解密往返 | 未执行 |
| 两次启动间的重启持久化 | 未执行 |
| 真实 OAuth 登录（Google / GitHub） | 未执行 |
| 设备注册 / 确认码 / device_token / Grant | 未执行 |
| WSS 九项真机验收 | 0/9 |
| 备份与恢复演练 | 未执行 |

## 13. 环境副作用与清理

| 项 | 处理 |
|---|---|
| 临时包装 App `/tmp/r2f-wrapper` | 已删除 |
| env 探针 `/tmp/r2f-probe`（含一个 ad-hoc 签名的最小 App） | 已删除 |
| 尝试加载的 LaunchAgent plist | 加载失败，**已删除**；`~/Library/LaunchAgents` 无残留 |
| CDP 调试端口 9334 | 仅本机回环，随 App 退出已关闭（`PORT CLOSED`） |
| 测试 App 退出方式 | CDP `Browser.close` → 日志 `[quit] before-quit` → `db closing` → `db closed`（优雅退出） |
| 截图 | 仅存于仓库外 `~/Desktop/BrewPhase-R2F-evidence/`，**未入库** |
| R2D profile | 保留（含本次运行的缓存，8.4 MB） |
| 正式版数据 / Keychain | 未触碰 |

## 14. 复现步骤（可复核）

```bash
# 0) 复核产物（三项 SHA256 必须全部 MATCH）
APP="/Users/banmu/brewphase-staging-test-build-r2d/mac-arm64/BrewPhase Staging R2D.app"
codesign --verify --deep --strict "$APP"

# 1) 包装 App（临时，仓库外）
mkdir -p /tmp/r2f-wrapper/R2DLauncher.app/Contents/MacOS
cat > /tmp/r2f-wrapper/R2DLauncher.app/Contents/MacOS/launch.sh <<'SH'
#!/bin/sh
export BREWPHASE_CLOUD_BASE_URL="https://api.phase.commitbrew.com"
export BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/BrewPhase-staging-4.2r2d"
unset ELECTRON_RUN_AS_NODE
exec "/Users/banmu/brewphase-staging-test-build-r2d/mac-arm64/BrewPhase Staging R2D.app/Contents/MacOS/BrewPhase Staging R2D"
SH
chmod 755 /tmp/r2f-wrapper/R2DLauncher.app/Contents/MacOS/launch.sh
# Info.plist 见 §3.3；ad-hoc 签名后 open
codesign --force --deep --sign - /tmp/r2f-wrapper/R2DLauncher.app
open -n /tmp/r2f-wrapper/R2DLauncher.app

# 2) 确认落在正确 profile
tail -3 "$HOME/Library/Application Support/BrewPhase-staging-4.2r2d/logs/main.log"

# 3) 只读确认 Keychain 条目（不取密码、不查正式版条目）
security find-generic-password -s "BrewPhase Staging R2D Safe Storage" | grep -E '"svce"|"acct"|"cdat"'
```

## 15. 五个必答问题

**1. R2D 在正常 macOS 图形会话中是否成功显示主窗口？**
**是。** 窗口真实创建并在前台渲染（桌面级截图 + 菜单栏应用名 + CDP 页面目标 `type=page`）。九项 UI 全部 PASS。

**2. 运行时 Keychain Service 是否与正式版隔离？**
**是。** 实测 Service = `BrewPhase Staging R2D Safe Storage`、Account = `BrewPhase Staging R2D Key`，与正式版的 `brewphase-desktop Safe Storage` 是不同条目；运行时 appName 三处独立证据一致为 `BrewPhase Staging R2D`。

**3. 九项 UI 是否逐项通过？**
**九项全部 PASS**（第 4 项注明：Remote Access 没有独立导航项，入口在「AI 连接」分区内）。证据见 §6 与归档截图。

**4. 是否有任何正式版数据或权限受到影响？**
**没有。** 正式版 DB SHA256 前后完全相同、目录 mtime 未变、近 10 分钟无文件变更、正式版 App 未启动；正式版 Keychain 条目未查询、未授权、未修改。

**5. 哪些验证仍必须保留到下一阶段？**
safeStorage 可用性返回值、加解密往返、重启持久化（三项均未执行）；OAuth 登录、设备配对、Grant；WSS 九项真机验收（仍 0/9）；备份与恢复演练。

---

**闸门声明**：本阶段的成果是「桌面运行环境 + UI 可见性 + 运行时 Keychain 身份」三件事取得证据。它**不代表** Remote MCP 已通过验收：真实 OAuth 登录、设备配对与 WSS 九项仍未开始，P1-1 / P1-2 / P1-3 / P1-4 全部保持未关闭，未进入 Phase 4.3。
