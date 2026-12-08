# Phase 4.2-R2E — macOS 桌面会话验收与 Electron GPU 对照诊断

> 性质：**诊断 + 只读审查**。未登录、未建用户/设备、未执行任何 Keychain 授权、未改正式版身份。
>
> 一句话结论：**最小 Electron 对照复现了与 BrewPhase 完全相同的 GPU FATAL**（同文件同行），因此 R2D 的启动失败属于 **Agent 运行环境（具体是 agent shell 子进程的启动上下文）阻断**，与 BrewPhase 业务代码无关；但**本 Agent 运行时**仍不具备 GUI 验收能力，故 UI 与 safeStorage 保持 `NOT VERIFIED`，本阶段判定 **`BLOCKED: GUI SESSION UNAVAILABLE`**。
>
> **⚠ R2F 对本阶段结论的修正（2026-12-08 追加）**：R2F 用**同一份 R2D 构建**、经 launchd（`open`）在 `gui/501` 域内启动，**成功创建窗口并完成九项 UI 验收**。因此本报告的正确读法是：
>
> 1. **被阻断的是 agent shell 子进程的启动上下文，不是这台机器的 GUI 会话能力**——同一台机器、同一个 App，交给 launchd 就能正常渲染（详见 R2F §4）；
> 2. 本阶段的「对照失败」**不能**作为「正常 macOS 桌面会话 UI 验收失败」的证据，也**不能**推出「该机器无法运行 Electron」；
> 3. 本阶段仍然成立的部分：GPU FATAL 与 BrewPhase 业务代码无关（最小对照无业务代码即复现）、以及本报告对 UI / safeStorage 的 `NOT VERIFIED` 判定在当时是准确的。
>
> 本阶段之后，UI 与运行时 Keychain 身份已由 R2F 取得证据；safeStorage 加解密与重启持久化**仍未验证**。

---

## 0. 结论摘要

| 项 | 结果 |
|---|---|
| 最小 Electron 对照（45.2.3，无业务代码） | **失败**：GPU 进程崩溃 6 次 → 同一行 `FATAL: GPU process isn't usable` |
| 对照分类 | 落在「对照失败 + R2D 失败」格 → **Agent 运行时阻断假设得到支持**（限定：agent shell 子进程；**不**外推到本机 GUI 会话，参见抬头 R2F 修正） |
| 是否构建 R2E 新 App | **未构建**（无新证据；任务书要求不重复构建） |
| 运行时 `app.getName()` | **NOT VERIFIED**（进程 0.3 s 内 FATAL） |
| Keychain 授权 | **未发生**（未点、未输密码、未改 ACL、未查询条目） |
| UI 九项 | **全部 NOT VERIFIED** |
| safeStorage 可用性 / 加解密 / 重启持久化 | **三项分别记录，均未执行** |
| 正式版数据与 Keychain | **未受影响**（本轮未启动正式版） |
| P1-1 / P1-2 / P1-3 / P1-4 | 全部**未关闭** |
| WSS | **0/9** |

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `dd0a93eee6983ceb6303e60ce66682b003b79dc9`（=`origin/ops/remote-mcp-phase-4-2r2d-keychain-isolated-ui-acceptance`） |
| 分支 | `ops/remote-mcp-phase-4-2r2e-macos-desktop-acceptance` |
| 源码改动 | **无**（docs-only） |
| 文档提交 | `docs(remote-mcp): report phase 4.2r2e desktop acceptance` |
| 最终 SHA | 见 §12 |

---

## 2. 只读审查（8 项）

| # | 项 | 结果 |
|---|---|---|
| 1 | `Desktop/package.json` | `name = brewphase-desktop`、`productName` **缺失**、`electron = ^45.2.3`（实际安装 **45.2.3**） |
| 2 | electron-builder | `appId = com.brewphase.desktop`、`productName = BrewPhase`、`publish = github(banmu123/BrewPhase, draft)`；`identity` 注释掉（由 CLI/CI 注入） |
| 3 | 两个 flag | `feature-visibility.ts:23-24` 均为 **`false`**（正式版未改）；编译期字面量，无 env 覆盖 |
| 4 | 启动顺序 | `index.ts`：userData 解析（:188-196）→ 单实例锁 → DB → tray → `embedHost.start()`（:282）→ CSP → 服务 → `account.restore()`（:716）→ `createMainWindow`（:817） |
| 5 | `safeStorage` 全部调用点 | 两处业务模块：① `index.ts:688-690`（CredentialStore 的 secretBox）；② `device-identity.ts:126-151`（设备私钥，且已带 async 分支）。调用时序：`account.restore()` → `store.load()` → `canPersist` → `isEncryptionAvailable()`，**早于** `createMainWindow` |
| 6 | `createMainWindow()` 位置 | `index.ts:817`（> `account.restore()` 的 :716） |
| 7 | `BREWPHASE_USER_DATA_DIR` | `index.ts:191`（`app.setPath('userData')`，在单实例锁之前）、`data-location.ts:44`、`media/store.ts:26` |
| 8 | R2D 产物复核 | App 存在；三个 SHA256 **全部与 R2D 报告一致**（见 §5） |

---

## 3. GPU 对照实验（本阶段核心）

### 3.1 对照程序

放在仓库外 `/tmp/r2e-min-electron`（不提交）：

- 使用 `Desktop/node_modules/electron/dist/Electron.app`（**45.2.3**，与项目锁定版本一致）；
- 不加载任何 BrewPhase 代码、**不 import `safeStorage`**、不访问网络；
- 独立 userData：`--user-data-dir=/tmp/r2e-min-electron/ud`；
- 只创建一个 480×320 的 `BrowserWindow`，`loadURL('data:text/html,<h1>R2E minimal electron OK</h1>')`；
- 记录 `electron` / `appVersion` / `platform` / `arch` / `userData` / `ready` / `windows` / `ready_to_show` / `window_loaded`。

### 3.2 运行结果（两次，第二次延长到 20 s）

主进程自身日志：

```
[R2E] electron=45.2.3 appVersion=0.0.0
[R2E] platform=darwin arch=arm64
[R2E] userData=/private/tmp/r2e-min-electron/ud
[R2E] ready
[R2E] windows=1
```

stderr（与 BrewPhase **逐字相同的失败模式**）：

```
sandbox initialization failed: Operation not permitted
Failed to initialize sandbox.
GPU process exited unexpectedly: exit_code=6
Network service crashed or was terminated, restarting service.
…（成对重复 6 轮，每轮都再报 sandbox initialization failed）…
FATAL:content/browser/gpu/gpu_data_manager_impl_private.cc:389] GPU process isn't usable. Goodbye.
```

关键：**`ready_to_show` 与 `window_loaded` 从未出现** —— 主进程起来了、`BrowserWindow` 对象建出来了（`windows=1`），但渲染进程起不来，页面从未绘制。

### 3.3 分类判定

| 最小 Electron | R2D App | 本次落在 | 结论 |
|---|---|---|---|
| **失败，出现相同 GPU FATAL** | 失败 | ✅ | **Agent / 宿主运行环境阻断假设得到支持** |
| 成功 | 失败 | — | — |
| 成功 | 成功 | — | — |
| 失败 | 成功 | — | — |

限定范围：**只说明「本 Agent 运行时」不可用于 GUI 验收**，不外推到「所有 Electron 环境」（正式版在用户日常 LaunchServices 会话中正常工作，本身即反例）。

### 3.4 为什么不再构建 R2E App

任务书要求「不要反复构建没有新证据的相同 App」。本阶段对 R2D 产物的复核显示：源码未变、身份未变、产物 SHA256 未变，唯一缺的证据是**能在图形会话里跑起来**——这靠再构建一次拿不到。故本阶段只做诊断与 Runbook。

---

## 4. 四类证据分离（本阶段的方法论要求）

| 证据类 | 状态 | 依据 |
|---|---|---|
| **A. Agent 运行时 GUI** | **不可用（实测）** | R2D 三次 + R2E 对照两次，全部 GPU FATAL |
| **B. 正常 macOS GUI 会话** | **未获得** | 本 Agent 运行时无该能力；需用户在 Terminal.app 执行（§8）。→ R2F 已用 launchd（`open`）在该会话内取得（R2F §4） |
| **C. GPU 对照实验** | **已完成（对照失败）** | §3，同一行 FATAL，支持环境假设 |
| **D. Keychain 授权** | **未发生** | 未点「始终允许」、未输密码、未改 ACL、未查询条目 |

**A 与 B 不可互相替代**：A 的失败不能推断 B 会失败；B 的成功也不能反推 A 可用。同理 **C 只解释 A**，**D 完全未开始**。

---

## 5. R2D 产物与签名复核

| 项 | 值 | 与 R2D 报告 |
|---|---|---|
| 路径 | `/Users/banmu/brewphase-staging-test-build-r2d/mac-arm64/BrewPhase Staging R2D.app` | 一致 |
| 主二进制 SHA256 | `68cb44dd3225bc0c235885517b0f56274a2e3083d3cc947aa9bc8de879757e41` | **一致** |
| `app.asar` SHA256 | `fb9991e809333285274f8e2283a90ccc1fa5449ecb6753a6bdb53c3a2ba0eec5` | **一致** |
| `Info.plist` SHA256 | `105c4e398911c6fc3330d7b6f036e2f927c012c7ec08001347599ea40970af0a` | **一致** |
| Bundle ID / 名称 / 版本 | `com.brewphase.desktop.staging-r2d` / `BrewPhase Staging R2D` / 0.2.5 | 一致 |
| Electron Framework | **45.2.3** | 一致 |

### 5.1 三个 App 的**实际** Designated Requirement（`codesign -d -r -`）

```
# 正式版 /Applications/BrewPhase.app
identifier "com.brewphase.desktop" and anchor apple generic
  and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */
  and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */
  and certificate leaf[subject.OU] = TGA82PM3DZ

# R2D
identifier "com.brewphase.desktop.staging-r2d" and …（其余完全相同）

# R2C（历史构建）
identifier "com.brewphase.desktop.staging-test" and …（其余完全相同）
```

三者**只有 `identifier` 不同**，锚定条件与 Team（`leaf[subject.OU] = TGA82PM3DZ`）完全一致。

**由此得到的准确结论**（替换 R2C1 先前的简化说法）：

- DR **不含叶子证书指纹**，只要求「Apple 锚定 + 该 Team 签发的 Developer ID 证书」；
- 所以风险边界是 **「满足实际 DR 的有效代码签名身份 + Bundle ID」**（三条件：Apple 签发的 Developer ID Application 证书、`leaf[subject.OU] = TGA82PM3DZ`、Bundle ID 相同），而不是「必须同一张叶子证书」——同一 Team 下**换发/续期后的新证书**签出同名 Bundle ID，同样满足 DR；
- 未签名、ad-hoc、Bundle/Team 不匹配的替换程序**不会**继承 ACL。

---

## 6. UI 与 safeStorage：分项记录（全部未验证）

### 6.1 UI 九项

| # | 项目 | 结果 |
|---|---|---|
| 1 | 主窗口创建并可见 | **NOT VERIFIED** |
| 2 | 设置页可打开 | **NOT VERIFIED** |
| 3 | Cloud Account 导航入口 | **NOT VERIFIED** |
| 4 | Remote Access 导航入口 | **NOT VERIFIED** |
| 5 | Remote Access 面板显示 | **NOT VERIFIED** |
| 6 | Staging 地址显示 | **NOT VERIFIED** |
| 7 | 开关默认状态（应关闭） | **NOT VERIFIED**（未切换） |
| 8 | 配对入口可见（不点击） | **NOT VERIFIED** |
| 9 | 诊断信息可查看 | **NOT VERIFIED** |

不以产物 hash、启动日志、`windows=1` 替代真实 UI 截图。对照程序 `windows=1` 但 `window_loaded` 从未出现，正是「对象建出来 ≠ 窗口可见」的反例。

### 6.2 safeStorage 三项（互相独立，不可合并）

| 项 | 结果 | 说明 |
|---|---|---|
| 可用性（`isEncryptionAvailable()` 返回值） | **NOT VERIFIED** | 主进程活不到可执行代码 |
| 加解密往返（synthetic dummy） | **未执行** | 依赖上一项 |
| 重启持久化（第二次启动解密） | **未执行** | 依赖前两项 |

未写入 `account/`、未创建 `safe-storage-probe/`、未输出任何明文或密文。按任务书，本阶段**未**在 worktree 添加探针代码（加了也无从执行）。

---

## 7. Keychain：本阶段未触及

| 项 | 状态 |
|---|---|
| R2D Service 预期名 | `BrewPhase Staging R2D Safe Storage`（**配置层推导值**） |
| 运行时确认 | **NOT VERIFIED** |
| 是否出现任何弹窗 | **否**（两次 R2E 对照不含 safeStorage；R2D 三次启动亦无弹窗） |
| 是否授权 | **否** |
| 是否查询/导出/修改条目 | **否**（未执行任何 `security` 命令） |
| 正式版条目 | 未触碰 |

**必须坚持的区分**：配置层隔离 **PASS**（appName/Bundle/DR 三者已实质不同），**不等于**运行时隔离 PASS。后者需要在真实 GUI 会话里看到弹窗并核对条目名。

---

## 8. 人工验收 Runbook（Terminal.app，可直接执行）

> 前提：在**用户自己的图形会话**里执行（打开 Terminal.app），不是在 Agent 运行时。

### 8.1 启动（UI 验收）

```bash
mkdir -p "$HOME/Library/Application Support/BrewPhase-staging-4.2r2d"
chmod 700 "$HOME/Library/Application Support/BrewPhase-staging-4.2r2d"

env -u ELECTRON_RUN_AS_NODE \
  BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com \
  BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/BrewPhase-staging-4.2r2d" \
  "/Users/banmu/brewphase-staging-test-build-r2d/mac-arm64/BrewPhase Staging R2D.app/Contents/MacOS/BrewPhase Staging R2D"
```

### 8.2 首次弹窗的核对闸门

若出现钥匙串对话框，**先看条目名，再决定**：

| 看到的条目 | 动作 |
|---|---|
| `BrewPhase Staging R2D Safe Storage` | 可授权（仅对这条） |
| `brewphase-desktop Safe Storage` | **立即拒绝**，停止 safeStorage 验收，报 `BLOCKED: KEYCHAIN IDENTITY NOT ISOLATED` |

**不要**为了继续而输入正式版条目密码，也不要修改任何条目 ACL。

### 8.3 记录内容

1. `~/Library/Application Support/BrewPhase-staging-4.2r2d/logs/main.log` 首行是否包含 `userData=…BrewPhase-staging-4.2r2d, packaged=true`；
2. 九项 UI 的截图（设置页需展开「云账户」与「远程访问」）；
3. 弹窗条目的**完整名称**；
4. 若完成授权，再谈 safeStorage 三项——那需要额外一轮 write/read 构建，本阶段未准备。

---

## 9. 报告修订（本轮改动）

| 文件 | 改动 |
|---|---|
| `REMOTE_MCP_PHASE_4_2R2C1_…REPORT.md` | DR 段落重写：引用实测 DR 字符串，明确「不含叶子证书指纹」「风险边界 = 满足实际 DR 的有效代码签名身份 + Bundle ID」，撤回「必须同一张证书」的暗示 |
| `REMOTE_MCP_PHASE_4_2R2D_…REPORT.md` | §3.2 判断：把「与 App 代码无关」从断言改为「待验证」，并注明 R2E 对照后才成立；§11 增加 R2E 补充说明（限定「本 Agent 运行时」） |
| 本报告 | 新增；四类证据分离、UI 九项与 safeStorage 三项分开记录 |

---

## 10. 风险状态

| 编号 | 状态 | 变化 |
|---|---|---|
| P0 | **0** | 无 |
| P1-1 | **未关闭** | WSS 真机 0/9 |
| P1-2 | **未关闭** | 真实 ChatGPT/MCP 客户端 OAuth 未验收 |
| P1-3 | **未关闭** | 备份/恢复未演练 |
| P1-4 | **未关闭** | 子项：flag 已进测试产物 ✅ / **UI 可见性 NOT VERIFIED** / 正式版两 flag 仍 `false` |
| P2-8（Keychain 共用条目） | **已缓解未关闭** | R2D 起独立 appName 已成立（配置层）；运行时未验证；正式版仍 `brewphase-desktop` |
| P3-4（同步 safeStorage API） | 不变 | 独立后续迁移任务 |
| **P3-5（Agent GUI/GPU）** | **已定位并已解除阻断** | 最小 Electron 对照复现同一 FATAL → 确认是 **agent shell 子进程的启动上下文**问题；**R2F 用 launchd 启动同一构建即成功出窗**，说明 GUI 验收不必依赖交互式 Terminal，也不再构成阻断项。仍**不能**据此认为 WSS / 设备验收可跳过 |

---

## 11. 最终闸门

| 项目 | 判定 |
|---|---|
| Keychain 测试隔离 | **配置层 PASS / 运行时 NOT VERIFIED** |
| UI 可见性 | **NOT VERIFIED** |
| safeStorage 可用性 | **NOT VERIFIED** |
| 加密解密 | **未执行** |
| 重启持久化 | **未执行** |
| P1-4 / P1-1 / P1-2 / P1-3 | **全部未关闭** |
| Phase 4.3 | **未进入** |

**本阶段没有产生可用于关闭任何 P1 的证据**；产出的是一份可复核的环境诊断与一份可直接执行的人工 Runbook。

---

*Phase 4.2-R2E 完成，等待工程审核。*
