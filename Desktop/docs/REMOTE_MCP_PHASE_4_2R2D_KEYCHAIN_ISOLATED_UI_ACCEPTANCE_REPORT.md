# Phase 4.2-R2D — 独立 Keychain 身份测试构建与真实 UI / safeStorage 验收

> 性质：**构建 + 只读隔离核对**。未登录、未创建用户/设备、未执行任何 Keychain 授权、未改正式版。
>
> 一句话结论：**独立 Keychain 身份已在构建配置层做成（appName/Bundle/签名全部独立），但本执行环境无法运行任何 Electron 打包 App**——Chromium GPU 进程无法初始化（`sandbox initialization failed: Operation not permitted`）→ 1 秒内 `FATAL: GPU process isn't usable` 自杀。因此 **UI 与 safeStorage 全部 `NOT VERIFIED`**，且运行时 `app.getName()` 也未能取得。

---

## 0. 结论摘要

| 项 | 结果 |
|---|---|
| 独立 appName（配置层） | **PASS**：`BrewPhase Staging R2D`（`productName`），`name = brewphase-desktop-staging-r2d` |
| 独立 Bundle ID | **PASS**：`com.brewphase.desktop.staging-r2d` |
| 与正式版 Keychain 条目名是否可能相同 | **按构建配置推断不同，运行时尚未验证**（条目名由 `app.getName()` 派生，配置层两者已不同；但本阶段进程未活到可观测的时刻，**不得**把配置推断写成运行时事实）。→ **R2F 已在运行时实测确认独立**，见 R2F 报告 §5 |
| 运行时 `app.getName()` | **NOT VERIFIED**（进程 1 秒内 FATAL，主进程来不及响应）→ R2F 已取得：菜单栏 / UA 产品标识 / LaunchServices 注册名三处一致为 `BrewPhase Staging R2D` |
| Keychain Service/Account（运行时） | **NOT VERIFIED**（未出现任何弹窗，也未执行任何 Keychain 查询）→ R2F 已实测：Service `BrewPhase Staging R2D Safe Storage`、Account `BrewPhase Staging R2D Key` |
| 发生 Keychain 授权 | **无**（未点、未输密码、未改 ACL） |
| 正常桌面会话可用性 | **BLOCKED**：本环境 GPU 进程无法初始化 |
| UI 可见性 | **NOT VERIFIED** |
| safeStorage 可用性 / 往返 / 重启持久化 | **NOT VERIFIED**（三项均未执行）→ **R2G 已三项分别验证通过**，见 R2G 报告 §4 |
| 正式版数据与 Keychain | **未受影响**（目录 mtime 未变；未读写正式凭据） |
| P1-1 / P1-2 / P1-3 / P1-4 | 全部**未关闭** |
| WSS | **0/9** |

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `263f1780835029c7407912d6b7be036b05be319d`（=`origin/ops/remote-mcp-phase-4-2r2c1-embed-host-lifecycle-audit`） |
| 分支 | `ops/remote-mcp-phase-4-2r2d-keychain-isolated-ui-acceptance` |
| 代码改动 | **无**（本阶段 docs-only；临时构建改动只在 worktree，已删除） |
| 文档提交 | `docs(remote-mcp): report phase 4.2r2d isolated ui acceptance`（SHA 见 §12） |

---

## 2. 独立身份（构建配置层）

临时 worktree：`~/brewphase-4.2r2d-wt`（detached `263f1780`，构建后已删除）。仅在 worktree 内改：

| 字段 | 正式版（未动） | R2D 测试构建 |
|---|---|---|
| `package.json.name` | `brewphase-desktop` | **`brewphase-desktop-staging-r2d`** |
| `package.json.productName` | （缺失） | **`BrewPhase Staging R2D`** |
| electron-builder `appId` | `com.brewphase.desktop` | **`com.brewphase.desktop.staging-r2d`** |
| electron-builder `productName` | `BrewPhase` | **`BrewPhase Staging R2D`** |
| `directories.output` | `release` | `/Users/banmu/brewphase-staging-test-build-r2d` |
| `publish` | `github(banmu123/BrewPhase, draft)` | `generic → http://127.0.0.1:9/staging-test-disabled` |
| `REMOTE_ACCESS_VISIBLE` / `CLOUD_ACCOUNT_VISIBLE` | `false` / `false` | 临时 `true` / `true`（未提交） |
| Electron | `^45.2.3` → 45.2.3 | **同 45.2.3**（未升级） |

App 内实际值（`asar extract-file … package.json`）：

```
name        = brewphase-desktop-staging-r2d
productName = BrewPhase Staging R2D
```

Info.plist：

```
CFBundleIdentifier = com.brewphase.desktop.staging-r2d
CFBundleName       = BrewPhase Staging R2D
CFBundleExecutable = BrewPhase Staging R2D
CFBundleShortVersionString = 0.2.5
```

### 2.1 为什么这次能真正隔离

上一轮（R2C）的教训是：**改 Bundle ID 没用**，因为 macOS safeStorage 的条目名由 `app.getName()` 派生，而 `app.getName()` 取 `package.json` 的 `productName`（优先）或 `name`，与 Bundle ID 无关。

因此本轮同时改 `name` **和** `productName`：

| 派生链 | 正式版 | R2D |
|---|---|---|
| `app.getName()`（**配置推导值**） | `brewphase-desktop` | **`BrewPhase Staging R2D`** |
| Keychain Service（**配置推导 → R2F 实测一致**） | `brewphase-desktop Safe Storage` | **`BrewPhase Staging R2D Safe Storage`** |
| Keychain Account（**配置推导 → R2F 实测已纠正**） | `brewphase-desktop` | 推导 `BrewPhase Staging R2D`；**实测 `BrewPhase Staging R2D Key`** |

**这张表整体是配置推导值，不是运行时实测值**——R2D 阶段进程未活到可观测时刻（见 §3）。R2F 实测后有两处修正需要在此登记：

- Service 推导正确；
- Account 推导**少了 ` Key` 后缀**：Electron/Chromium 在 macOS 上写入的 Account 实际是 `<appName> Key`。

---

## 3. 运行时 `app.getName()`：未取得（环境阻断）

### 3.1 尝试与结果

| 方式 | 结果 |
|---|---|
| Playwright `_electron.launch` + `app.evaluate(a => a.getName())` | `TimeoutError`（60 s）——主进程在能响应前已 FATAL |
| 直接执行二进制（3 次：普通 / 沙箱外 / 加 `--disable-gpu`） | 每次均在 **~1 秒内** `FATAL` 退出 |

完整 stderr（三次一致）：

```
sandbox initialization failed: Operation not permitted
Failed to initialize sandbox.
[tray] no icon available, tray disabled
(electron) 'safeStorage.isEncryptionAvailable' is deprecated …
GPU process exited unexpectedly: exit_code=6
Network service crashed or was terminated, restarting service.
…（成对重复 6 轮，每次重启都再报 sandbox initialization failed）…
FATAL:content/browser/gpu/gpu_data_manager_impl_private.cc:389] GPU process isn't usable. Goodbye.
```

### 3.2 判断

- 这是 **Chromium GPU 进程无法初始化**导致的强制退出。R2D 当时只能确认「与 Keychain 无关」，**不能**确认「与 App 代码无关」；
- **R2E 补齐了这一步**：用同一 Electron 45.2.3 跑最小对照程序（不加载 BrewPhase 代码、不碰 safeStorage、不联网），同样在 0.3 秒内出现**完全相同的** `FATAL:content/browser/gpu/gpu_data_manager_impl_private.cc:389] GPU process isn't usable. Goodbye.`。据此才可以说：**该 FATAL 由 Agent 运行环境造成，与 BrewPhase 业务代码无关**（限定范围：本 Agent 运行时；不代表所有 Electron 环境）；
- `--disable-gpu` 无效（GPU 进程仍被拉起，仍失败）；沙箱外执行同样失败（限制来自宿主的进程级 profile，不是本工具的 `sandbox` 参数）；
- **按任务书 §3.1 的闸门**：运行时 appName 未确认 → **停止后续 Keychain 验证**（已停止：未做任何 Keychain 查询、未触发授权）。

---

## 4. Keychain Service / Account：只到"配置层独立"

| 层 | 状态 | 依据 |
|---|---|---|
| 配置层 | **独立（PASS）** | `name` / `productName` 与正式版完全不同（§2） |
| 派生名（推断） | `BrewPhase Staging R2D Safe Storage` / `BrewPhase Staging R2D` | Electron 文档 + R2C 实测的 `brewphase-desktop Safe Storage` 规律 |
| 运行时 | **NOT VERIFIED** | 进程活不到能触发 Keychain 的阶段；未出现任何系统弹窗 |

**一个可观察的间接证据**：本轮三次启动**都没有出现 Keychain 弹窗**，而 R2C 的 `brewphase-desktop` 构建每次都会弹。这与「新 appName 对应新条目名、首次创建不需要对旧条目授权」一致。但它**只是间接证据**，不足以判定运行时隔离——按任务书要求，仍标 `NOT VERIFIED`。

**未发生任何授权动作**：没有「始终允许」、没有输入密码、没有改 ACL、没有删除条目、没有读取任何 Keychain 内容（连 `security` 查询都没执行，因为 `find-generic-password` 本身可能触发授权）。

正式版条目 `brewphase-desktop Safe Storage` 的 ACL 未被触碰。

---

## 5. 构建产物

| 项 | 值 |
|---|---|
| 路径 | `/Users/banmu/brewphase-staging-test-build-r2d/mac-arm64/BrewPhase Staging R2D.app` |
| 架构 / 版本 | arm64 / 0.2.5 / Electron 45.2.3 |
| 签名 | `Developer ID Application: Zhenkang Chen (TGA82PM3DZ)`，`flags=0x10000(runtime)`，`codesign --verify --deep --strict` **exit 0**；未公证 |
| 主二进制 SHA256 | `68cb44dd3225bc0c235885517b0f56274a2e3083d3cc947aa9bc8de879757e41`（53,792 B） |
| `app.asar` SHA256 | `fb9991e809333285274f8e2283a90ccc1fa5449ecb6753a6bdb53c3a2ba0eec5`（45,191,243 B） |
| `Info.plist` SHA256 | `105c4e398911c6fc3330d7b6f036e2f927c012c7ec08001347599ea40970af0a`（3,883 B） |
| 内置 renderer | `out/renderer/assets/index-C-ut2T0H.js`，SHA256 `83dd00183087f84e7716b37c…`，与 worktree `flag=true` 构建**逐字节一致** |
| `app-update.yml` | **ABSENT** |

构建命令与退出码：

| # | 命令 | 退出码 |
|---|---|---|
| 1 | `npx vite build --config vite.mcp.config.ts` | 0 |
| 2 | `npx electron-vite build` | 0 |
| 3 | `ELECTRON_MIRROR=https://registry.npmmirror.com/-/binary/electron/ npx electron-builder --mac --dir --config electron-builder.staging.yml -c.mac.identity="Zhenkang Chen (TGA82PM3DZ)"` | **0** |

TLS 校验全程开启（未设 `NODE_TLS_REJECT_UNAUTHORIZED`）。

---

## 6. 启动与隔离

```bash
mkdir -p "$HOME/Library/Application Support/BrewPhase-staging-4.2r2d"
chmod 700 "$HOME/Library/Application Support/BrewPhase-staging-4.2r2d"

env -u ELECTRON_RUN_AS_NODE \
  BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com \
  BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/BrewPhase-staging-4.2r2d" \
  "/Users/banmu/brewphase-staging-test-build-r2d/mac-arm64/BrewPhase Staging R2D.app/Contents/MacOS/BrewPhase Staging R2D"
```

启动日志（三次一致，均来自真实进程）：

```
--- app start (0.2.5, darwin) ---
[boot] main module loaded (userData=/Users/banmu/Library/Application Support/BrewPhase-staging-4.2r2d, packaged=true)
[boot] bootstrap begin
[error] [tray] no icon available, tray disabled
```

`userData` 确认指向 R2D 独立目录。

| 数据 | 位置 | 说明 |
|---|---|---|
| `brewphase.db` | `<userData>/brewphase.db`（4,096 B + `-wal` 968 KB） | 库已建表，说明 bootstrap 走过了 `openDatabase` |
| `logs/main.log` | `<userData>/logs/` | 独立 |
| `sync-cert.pem` / `sync-key.pem` | `<userData>/` | 新生成，未复制正式版 |
| `account/` | **不存在** | 未登录 |
| `data-location.json` | **不存在** | 业务目录 = userData |
| R2B / R2C 旧 profile | 原样保留（2.6 MB / 2.8 MB） | 未删除、未覆盖 |
| 正式版目录 | mtime 仍 `Dec 1 10:20:24` | **未变** |

---

## 7. UI 验收：全部 NOT VERIFIED

窗口从未创建（GPU FATAL 发生在 `createMainWindow` 之前/之中）。截图为桌面与 WorkBuddy 窗口，无任何 BrewPhase 窗口。

| 检查项 | 结果 |
|---|---|
| 主窗口 | **NOT VERIFIED** |
| 设置页 | **NOT VERIFIED** |
| Cloud Account 导航 | **NOT VERIFIED** |
| Remote Access 导航/面板 | **NOT VERIFIED** |
| Cloud 地址显示 | **NOT VERIFIED** |
| 远程访问开关 | **NOT VERIFIED**（未切换） |
| 配对设备入口 | **NOT VERIFIED**（未点击） |
| 诊断信息 | **NOT VERIFIED** |
| 正式版未被启动/修改 | **PASS**（mtime 未变） |
| 两个 flag 进入产物 | **PASS**（renderer bundle SHA256 与 `flag=true` 构建一致） |

按任务书要求：**不用产物 hash 代替 UI 成功**，故整体判定为未验证。

### 7.1 在正常桌面会话里完成验收的命令（可直接执行）

在 **Terminal.app**（用户图形会话，非本 Agent 运行时）中粘贴：

```bash
mkdir -p "$HOME/Library/Application Support/BrewPhase-staging-4.2r2d"
chmod 700 "$HOME/Library/Application Support/BrewPhase-staging-4.2r2d"

env -u ELECTRON_RUN_AS_NODE \
  BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com \
  BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/BrewPhase-staging-4.2r2d" \
  "/Users/banmu/brewphase-staging-test-build-r2d/mac-arm64/BrewPhase Staging R2D.app/Contents/MacOS/BrewPhase Staging R2D"
```

首次启动若出现钥匙串弹窗，**先核对**：

- 请求方应为 `BrewPhase Staging R2D`；
- 条目名应为 **`BrewPhase Staging R2D Safe Storage`**；
- **不应**出现 `brewphase-desktop Safe Storage`。

只有条目名完全匹配时才可授权；若出现正式版条目名，直接拒绝并停止 safeStorage 测试（`BLOCKED: KEYCHAIN IDENTITY NOT ISOLATED`）。

---

## 8. safeStorage：三项全部未执行

| 项 | 结果 |
|---|---|
| `isEncryptionAvailable()` 返回值 | **NOT VERIFIED**（主进程活不到可执行代码的时刻） |
| synthetic dummy 加密 | **未执行** |
| 重启后解密 | **未执行** |
| 清理探针数据 | 无需（未创建） |

未写入 `account/credentials.json`，未创建 `safe-storage-probe/`，未输出任何明文/密文/密钥。

> 说明：本轮**没有**在 worktree 里加 safeStorage 探针代码。原因是 §3 的闸门已判定停止（运行时 appName 未确认），加探针也无从执行；加完再删只会留下未验证的代码痕迹。

---

## 9. 正式版不受影响的证据

| 检查 | 结果 |
|---|---|
| `~/Library/Application Support/BrewPhase` mtime | `Dec 1 10:20:24`（启动前后**完全一致**） |
| 其中 `brewphase.db` mtime | `Dec 1 10:20:24`（未变） |
| 正式版 App 是否被启动 | 否（未执行 `/Applications/BrewPhase.app`） |
| 正式版 Keychain 条目 | 未查询、未授权、未改 ACL、未删 |
| 正式版凭据 | 未读取（R2D 用独立 userData，`account/` 不存在） |

---

## 10. Electron 版本与 P3 兼容性

| 项 | 值 | 依据 |
|---|---|---|
| 项目锁定 / 实际 | `^45.2.3` / **45.2.3** | `package.json` + App 内 `Electron Framework` 版本 |
| 45 主版本最新稳定 | **45.6.1** | `registry.npmjs.org/electron/latest` |
| 46 状态 | **Beta**（`46.0.0-beta.1`） | npm registry 版本序列 |
| 同步 safeStorage API | 已弃用，官方文档写明 **will be removed in Electron 46** | `electronjs.org/docs/latest/api/safe-storage` |
| 本阶段动作 | 不升级、不迁移 | 任务书约束 |

P3-4 保持：`credentials.ts` 依赖同步 `safeStorage`；异步迁移（`isAsyncEncryptionAvailable` / `encryptStringAsync` / `decryptStringAsync` + 旧密文兼容）为**独立后续工程**。

---

## 11. 对前序报告的两处根因修正

R2C / R2C1 把「窗口未创建」归因于 **Keychain 授权弹窗同步阻塞**。本轮排除了 Keychain（新 appName → 无弹窗）后，进程依然 1 秒内 FATAL，说明该归因**不完整**。准确表述应为**两条并列阻断**：

| # | 阻断 | 触发条件 | 后果 |
|---|---|---|---|
| 1 | **Chromium GPU 进程无法初始化** | 本 Agent 运行时（`sandbox initialization failed: Operation not permitted`），与 App 无关 | 重试 6 次后 `FATAL: GPU process isn't usable` → 进程自杀，窗口永不创建 |
| 2 | **Keychain 授权弹窗同步阻塞** | 仅当访问**已存在**且 ACL 不匹配的条目时（R2C 的 `brewphase-desktop` 场景） | 主进程阻塞在 `isEncryptionAvailable()`，bootstrap 停在 `createMainWindow` 之前 |

R2C 观察到的是 #2（有弹窗 + 无窗口），当时无法区分两者；R2D 在排除 #2 后仍失败，才定位到 #1。**两条都不是产品缺陷**：正式版在用户日常的 LaunchServices 会话里正常。

> **R2E 补充**：#1 的「与 App 无关」在 R2D 时是**待验证的推断**，R2E 用最小 Electron 对照（同 45.2.3、无 BrewPhase 代码、无 safeStorage、无网络）复现了**同一行 FATAL**，才把它升级为结论。仍然限定为「本 Agent 运行时」，不外推到「所有 Electron 环境」。详见 `REMOTE_MCP_PHASE_4_2R2E_MACOS_DESKTOP_ACCEPTANCE_REPORT.md` §3。

---

## 12. 提交与状态

| 内容 | 值 |
|---|---|
| 文档提交 | `docs(remote-mcp): report phase 4.2r2d isolated ui acceptance` |
| 分支 | `ops/remote-mcp-phase-4-2r2d-keychain-isolated-ui-acceptance` |
| 源码改动 | **无**（`package.json` 临时身份、flag、electron-builder 配置、探针脚本均只存在于 worktree，构建后已删除） |

| 风险 | 状态 |
|---|---|
| P0 | **0** |
| P1-1 | **未关闭**（WSS 0/9） |
| P1-2 | **未关闭**（真实 ChatGPT OAuth 未验收） |
| P1-3 | **未关闭**（备份/恢复未演练） |
| P1-4 | **未关闭**（flag 已进产物 ✅；UI 未验证；正式版源码两 flag 仍 `false`） |
| P2-8（Keychain 共用条目） | **已缓解未关闭**：R2D 构建已改为独立 appName，配置层隔离成立；正式版仍为 `brewphase-desktop`，历史 R2C 构建仍与之同名 |
| P3-4（同步 safeStorage API） | 不变 |
| **新增 P3-5** | Agent 运行时无法运行 Electron GUI（GPU 进程被环境拒绝）——验收必须走用户桌面会话 |

---

## 13. 最终闸门

| 项目 | 判定 |
|---|---|
| Keychain 测试隔离 | **配置层 PASS / 运行时 NOT VERIFIED** |
| UI 可见性 | **NOT VERIFIED** |
| safeStorage 可用性 | **NOT VERIFIED** |
| 加密解密 | **未执行** |
| 重启持久化 | **未执行** |
| P1-4 | **未关闭** |
| P1-1 / P1-2 / P1-3 | **未关闭** |
| Phase 4.3 | **未进入** |

**测试 App 构建成功，不代表 Remote MCP 通过验收**；本阶段亦未产生任何可用于关闭 P1 的证据。

---

*Phase 4.2-R2D 完成，等待工程审核。*
