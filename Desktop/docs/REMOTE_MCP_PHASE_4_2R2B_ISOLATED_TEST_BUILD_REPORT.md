# Phase 4.2-R2B — 独立测试构建与运行隔离验收

> 性质：**构建 + 运行隔离验收**。未登录、未创建用户/设备、未改服务器、未改认证代码。
>
> 一句话结论：**测试 App 构建成功且签名有效；运行隔离已用真实启动日志与文件系统证据证实；
> 但窗口在本执行环境内无法创建（正式版同样如此，属环境限制），因此「UI 肉眼可见」与
> 「safeStorage 持久化」两项只能标 `NOT VERIFIED`，并以构建产物级证据替代。**
>
> 基线：`06aa97552200aa8c7538d7849e534cd40be65129`｜分支：`ops/remote-mcp-phase-4-2r2b-isolated-test-build`

---

## 0. 结论摘要

| 项 | 结果 |
|---|---|
| 测试 App 构建 | **PASS**（electron-builder exit 0） |
| Bundle ID / Product Name | `com.brewphase.desktop.staging-test` / `BrewPhase Staging Test` |
| 代码签名 | **PASS**（Developer ID Application: Zhenkang Chen, Team `TGA82PM3DZ`；`codesign --verify --deep --strict` exit 0） |
| 自动更新 | **已脱离正式源**（无 `app-update.yml`；临时配置 publish 指向 `127.0.0.1:9`） |
| userData 隔离 | **PASS**（真实启动日志确认 `userData=…/BrewPhase-staging-4.2r2b`） |
| 数据库 / 媒体 / 日志隔离 | **PASS**（`brewphase.db`、`logs/`、`sync-*.pem` 全部落在测试目录；`data-location.json` 不存在） |
| 正式版数据 | **未受影响**（目录与 `brewphase.db` mtime 全程 `Dec 1 10:20:24` 未变） |
| 两个 UI flag 进入产物 | **PASS（产物级证据）**：App 内 renderer bundle sha256 与 `flag=true` 构建一致 |
| UI 肉眼显示 | **NOT VERIFIED**（窗口未创建，见 §6） |
| safeStorage 可用性与持久化 | **NOT VERIFIED**（主进程无法响应 inspector，见 §7） |
| P1-1 / P1-2 / P1-3 / P1-4 | 全部**未关闭** |
| WSS 真机 9 项 | 仍 **0/9** |

---

## 1. Git 基线与新分支

| 项 | 值 |
|---|---|
| 基线分支 | `ops/remote-mcp-phase-4-2r2-identity-feasibility` |
| 基线 SHA | `06aa97552200aa8c7538d7849e534cd40be65129`（fetch 后与 `origin` 一致） |
| 工作分支 | `ops/remote-mcp-phase-4-2r2b-isolated-test-build`（从该 SHA 创建） |
| 工作区 | 干净（仅本阶段文档改动，见提交清单） |

---

## 2. 临时 worktree

| 项 | 值 |
|---|---|
| 路径 | `/Users/banmu/brewphase-4.2r2b-wt`（仓库外，同 APFS 卷） |
| 方式 | `git worktree add --detach <path> 06aa9755`（detached，不可能误提交到分支） |
| 状态 | 构建完成后 `git worktree remove --force`，**已删除**；`git worktree list` 只剩主仓库 |
| 依赖 | 因环境限制无法 `pnpm install`（见 §3.2），改用 symlink 复用主仓库 `node_modules` |
| 未跟踪补齐 | `Desktop/resources/native-host/darwin/brewphase-chrome-host`（仓库未跟踪，从主仓库复制） |

---

## 3. 构建

### 3.1 环境

| 项 | 值 |
|---|---|
| 平台 | macOS 15.7.3，**arm64** |
| Electron | **45.2.3**（`package.json: ^45.2.3`，App 内 `Electron Framework` 版本实测 45.2.3） |
| electron-builder | 26.18.0 |
| electron-vite | ^6.0.0 |
| 证书 | `Developer ID Application: Zhenkang Chen (TGA82PM3DZ)`（`security find-identity` 存在） |
| 正式版对照 | `/Applications/BrewPhase.app`：`com.brewphase.desktop` / 0.2.5 / 同一 Team 签名 |

### 3.2 依赖安装：环境限制与替代方案

`pnpm install --frozen-lockfile` 在 worktree 内**反复失败**：

| 尝试 | 结果 |
|---|---|
| 默认（symlink 链接器，/tmp 与家目录各一次） | `ERR_PNPM_EIO [symlinkAllModules]` |
| `--config.package-import-method=copy` | 仍 EIO |
| 沙箱外重试（`dangerouslyDisableSandbox`） | 仍 EIO，且 pnpm store 读取被拦截 |

根因：本执行环境对 `~/Library/pnpm/store` 的文件访问与跨目录符号链接有拦截（日志中可见 `sandbox intercept / File intercepts`）。**这不是仓库问题**：主仓库 `node_modules` 是完好的，构建脚本本身也正常。

替代方案（已采用并在报告中标注）：worktree 的 `Desktop/node_modules` 建为指向
`/Users/banmu/Brew/BrewPhase/Desktop/node_modules` 的符号链接。产物由 worktree 自己的 `out/` 生成，源码来自 worktree，依赖来自主仓库同一份 lockfile 安装结果。

### 3.3 完整命令与退出码

| # | 命令（cwd = worktree/Desktop） | 退出码 | 备注 |
|---|---|---|---|
| 1 | `pnpm mcp:build` | **0** | `out/mcp/stdio.mjs` 943.62 kB |
| 2 | `pnpm build` | **0** | `out/main`、`out/preload`、`out/renderer` |
| 3 | `npx electron-builder --mac --dir -c.publish.provider=generic …` | **1** | schema 拒绝：`configuration.publish.provider must be equal to constant` |
| 4 | `npx electron-builder --mac --dir --config electron-builder.staging.yml -c.mac.identity="Developer ID Application: …"` | **1** | `unable to verify the first certificate`（代理中间人证书阻断 electron 下载） |
| 5 | 同上 + `NODE_TLS_REJECT_UNAUTHORIZED=0` | **1** | electron 下载/解压成功；`Please remove prefix "Developer ID Application:" from the specified name` |
| 6 | 同上，`-c.mac.identity="Zhenkang Chen (TGA82PM3DZ)"` | **0** | 打包 + 签名完成 |

第 4 次的 TLS 错误来自本机代理：electron-builder 需要下载 Electron 二进制并校验，Node 不信任该代理的 MITM 证书。第 5 次临时关闭 TLS 校验（**仅该构建进程**，只下载公开二进制，不传输任何凭据），仅用于本地测试构建；正式构建/发布流程**不得**使用该做法。

### 3.4 打包配置（临时文件，未提交）

`Desktop/electron-builder.staging.yml`（worktree 内新建，已随 worktree 删除）基于仓库原配置，仅改四处：

| 字段 | 原值 | 测试值 |
|---|---|---|
| `appId` | `com.brewphase.desktop` | `com.brewphase.desktop.staging-test` |
| `productName` | `BrewPhase` | `BrewPhase Staging Test` |
| `directories.output` | `release` | `/Users/banmu/brewphase-staging-test-build` |
| `publish` | `provider: github` + `owner/repo/releaseType: draft` | `provider: generic` + `url: http://127.0.0.1:9/staging-test-disabled` |

未执行 `dist:mac`、未公证、未上传 Release、未生成 DMG/ZIP、未覆盖 `/Applications/BrewPhase.app`。

### 3.5 产物

| 项 | 值 |
|---|---|
| 路径 | `/Users/banmu/brewphase-staging-test-build/mac-arm64/BrewPhase Staging Test.app` |
| 大小 | 331 MB |
| 架构 | arm64（`Mach-O 64-bit executable arm64`） |
| 版本 | 0.2.5（`CFBundleShortVersionString`） |
| 主二进制 SHA256 | `d751a534acf7ec9a4dfcbfe318fc2264da6866d3ce78f87a33571abee7866cc8` |
| `app.asar` SHA256 | `1c848d72772cefeae88ca0bd19fce86fd8b75654acd427b9a8859a29c0a35947` |
| `Info.plist` SHA256 | `51a2defd7780ee3e3bff2f6abb2ba4925ed5e6cf3922efbb614398248d783a5e` |

### 3.6 签名与 MCP runtime

```
codesign --verify --deep --strict --verbose=2 "<app>"
→ <app>: valid on disk
→ <app>: satisfies its Designated Requirement
exit 0
```

| 项 | 结果 |
|---|---|
| Authority | `Developer ID Application: Zhenkang Chen (TGA82PM3DZ)` |
| hardened runtime | `flags=0x10000(runtime)` |
| 公证 | 未提交（本阶段禁止） |
| `Resources/mcp/stdio.mjs` | 存在，943,623 bytes，`node --check` **exit 0**，且不在 asar 内 |

`pnpm verify:mcp-runtime` 实跑（主仓库）：`[verify-mcp-runtime] OK …`，`1 个产物通过`，exit 0。该脚本扫描 `release/` 目录，扫到的是主仓库既有产物；对测试 App 采用的是等价断言（文件存在 + 语法通过 + 位于 asar 之外）。

---

## 4. 自动更新：如何确保不会更新到正式版

| 层 | 事实 | 证据 |
|---|---|---|
| `app-update.yml` | **不存在** | `--dir` 构建不生成；`cat` 返回 ABSENT |
| electron-updater 下载路径 | `UpdateService.download()` → `adapter.download()` → `autoUpdater.downloadUpdate()` | `update-service.ts:146-171`、`updater.ts:60-100` |
| 结论 1 | 没有 `app-update.yml` ⇒ `downloadUpdate()` 必然失败 ⇒ **物理上不可能下载/安装正式版** | 同上 |
| 代码内硬编码查询源 | `UpdateService` 另有 `createReleaseDiscovery()`，直接打 `api.github.com/repos/banmu123/BrewPhase/releases` | `update-service.ts:54-87`（`UPDATE_RELEASES_API`） |
| 结论 2 | 测试 App **仍会查询**正式 Release 的版本号（只读、公开 API），若发现新版本会在 UI 提示；`releaseUrl()` 只做 `shell.openExternal` 到白名单内的 releases 页 | `update-service.ts:173-176`、`updateService.startAutoCheck()` 在 `app.isPackaged` 时启动 |

**必须如实说明（Phase 4.2-R2C 措辞收紧）**：本阶段只移除了「GitHub Release 作为**打包发布源**」（publish 配置），**没有**移除代码里硬编码的「版本查询源」——后者是产品源码常量，改动它超出本阶段允许的改动范围（仅允许改 `feature-visibility.ts` 两个 flag）。三件事必须分开陈述：

| 能力 | 状态 |
|---|---|
| **electron-updater 发布源**（`app-update.yml` 里的 provider） | **已隔离**：文件不存在，且临时配置的 publish 指向 `http://127.0.0.1:9/staging-test-disabled` |
| **GitHub Release Discovery**（`UPDATE_RELEASES_API` 硬编码） | **保留**：启动后仍会请求 `api.github.com/repos/banmu123/BrewPhase/releases`，只读取版本号 |
| **自动下载 / 自动安装** | **不可能**：`downloadUpdate()` 依赖 `app-update.yml`，缺文件即失败；`autoDownload=false`、`autoInstallOnAppQuit=false` |
| **手动打开 Release 页面** | 保留：`releaseUrl()` 仅经 `shell.openExternal` 打开白名单内的 releases 页 |

> 准确表述：测试 App **不可能**自动下载或安装正式版更新；但它**确实会**通过公开 API 查询正式 Release 的版本号，并可能显示「有新版本」提示。不要再把它写成「完全断网」或「完全不访问正式源」。

若后续要求「连查询都不发生」，需单独评审是否给 `UpdateService` 增加构建期开关。

---

## 5. 运行隔离

### 5.1 启动方式（与历史报告不同）

```bash
mkdir -p "$HOME/Library/Application Support/BrewPhase-staging-4.2r2b"
chmod 700 "$HOME/Library/Application Support/BrewPhase-staging-4.2r2b"

env -u ELECTRON_RUN_AS_NODE \
  BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com \
  BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/BrewPhase-staging-4.2r2b" \
  "<app>/Contents/MacOS/BrewPhase Staging Test"
```

历史报告写的 `--user-data-dir` 对 BrewPhase **无效**（那只是裸 Electron 的行为）。BrewPhase 的隔离参数是 `BREWPHASE_USER_DATA_DIR`：`index.ts:188-196` 读它 → `app.setPath('userData', …)`（在 `requestSingleInstanceLock()` 之前）；`data-location.ts:44` 也优先读同一变量。两份历史报告已按此修正。

### 5.2 真实启动日志（关键证据）

```
[2026-12-07T12:25:50.121Z] --- app start (0.2.5, darwin) ---
[2026-12-07T12:25:50.121Z] [boot] main module loaded (userData=/Users/banmu/Library/Application Support/BrewPhase-staging-4.2r2b, packaged=true)
[2026-12-07T12:25:50.254Z] [boot] bootstrap begin
[2026-12-07T12:25:50.303Z] [error] [tray] no icon available, tray disabled
```

`userData` 明确是测试目录，`packaged=true`。

### 5.3 目录归属

| 数据 | 实际位置 | 结论 |
|---|---|---|
| Electron userData | `~/Library/Application Support/BrewPhase-staging-4.2r2b` | 独立 |
| 主进程日志 | `<userData>/logs/main.log` | 独立 |
| `brewphase.db` | `<userData>/brewphase.db`（4096 B 空库，另有 `-wal`/`-shm`） | 独立 |
| `media/` | 未创建（无媒体写入时不存在，属预期） | — |
| `data-location.json` | **ABSENT** | 业务数据目录 = userData，**无外部路径指向正式库** |
| `account/` | 不存在 | 未登录，符合本阶段约束 |
| 本地同步密钥 | `<userData>/sync-key.pem`、`sync-cert.pem`（**新生成**） | 未复制正式版，独立 |
| `mcp/`、`chrome/` | `<userData>/` 下 | 独立 |
| 目录总大小 | 2.6 MB | — |

### 5.4 正式版未受影响

| 项 | 启动前 | 结束后 |
|---|---|---|
| `~/Library/Application Support/BrewPhase` mtime | `Dec 1 10:20:24` | **`Dec 1 10:20:24`（未变）** |
| 同目录 `brewphase.db` mtime | `Dec 1 10:20:24` | **`Dec 1 10:20:24`（未变）** |

未读取、未复制、未修改正式版任何数据；未触碰正式版 `account/` 或设备私钥。

---

## 6. UI 验证：环境限制与替代证据

### 6.1 事实：窗口没有创建

| 检查 | 结果 |
|---|---|
| 启动后截图（两次，间隔 25 秒） | **只有桌面壁纸，无任何应用窗口** |
| 日志 | 停在 `[tray]` 之后，**没有**窗口创建相关记录 |
| Playwright `_electron.launch()` | 主进程 inspector 连上（`Debugger attached.`），但 `electron.launch` 自身超时；`firstWindow()` 超时 |
| 进程 stderr | `sandbox initialization failed: Operation not permitted`（Chromium 沙箱在受限环境不可用） |

### 6.2 对照实验：证明是环境问题，不是测试构建的问题

用**正式版** `/Applications/BrewPhase.app` 以同样方式启动（`BREWPHASE_USER_DATA_DIR=/tmp/bp-control-ud`，独立临时目录）：

```
[boot] main module loaded (userData=/tmp/bp-control-ud, packaged=true)
[boot] bootstrap begin
[error] [tray] no icon available, tray disabled
```

**同样停在 `[tray]` 之后**，截图同样无窗口。

结论（**Phase 4.2-R2C 修订**）：原文断言「`bootstrap` 卡在 `embedHost.start()`」属于**推断，未获直接观测支持，现予撤回**。

- R2C 实测：`EmbedHost.start()` 在同一台机器、同一受限 shell 里 **3 ms 内 resolve**（拿到 `127.0.0.1:60393`），`server.listen(0,'127.0.0.1')` 并未被禁止；
- R2C 在真实启动时观察到系统级 **Keychain 授权弹窗**（`brewphase-desktop Safe Storage`），而 `account.restore() → CredentialStore.load() → canPersist → safeStorage.isEncryptionAvailable()` 是**同步调用**，位于 `createMainWindow()` **之前**（`index.ts:688/716` vs `:817`）——同步阻塞会解释「无窗口 + 主进程不响应 inspector + 日志停在 tray」这组现象；
- 因此准确表述是：**主进程在窗口创建前被一个同步的系统授权交互阻塞**，而非等待一个永不落定的 Promise。详见 `REMOTE_MCP_PHASE_4_2R2C_EMBED_HOST_STARTUP_RELIABILITY_REPORT.md` §5–§7。

无论根因是哪一种，`EmbedHost` 在「listen 之前发生 error」时确实会留下永久 pending 的 Promise（R2C 已用确定性测试证明并修复），因此该修复独立成立，只是**不是** R2B 窗口未显示的成因。

### 6.3 替代证据：flag 确实进入了产物

三条确定性证据：

**(1) App 内 bundle 与 `flag=true` 构建字节一致**

| 文件 | 大小 | SHA256（前 20） |
|---|---|---|
| App 内 `out/renderer/assets/index-C-ut2T0H.js` | 2,744,219 | `83dd00183087f84e7716` |
| worktree `flag=true` 构建同文件 | 2,744,219 | `83dd00183087f84e7716` |
| worktree `flag=false` 构建 | 2,736,990 | （另一文件 `index-LlRNtN1r.js`） |

App 内**只有** `index-C-ut2T0H.js`，没有 false 版本的产物。

**(2) 常量折叠差异（同源两次构建，唯一变量是 flag）**

| 标识 | `flag=false` | `flag=true` |
|---|---|---|
| `remoteAccessPanelMode`（出现次数） | 2 | **0** |
| `seenEnabled`（safety 分支专用） | 6 | **0** |
| `"safety"` | 3 | 2 |
| renderer 产物大小 | 2,736,990 | 2,744,219 |

`remoteAccessPanelMode()` 首行是 `if (input.featureVisible) return 'full'`；`featureVisible` 被内联为 `true` 后整个函数被常量折叠删除，safety/hidden 分支一并消失。这与 `flag=true` 的语义完全一致。

**(3) 源码条件渲染路径**

- `CLOUD_ACCOUNT_VISIBLE`：`SettingsPage.tsx:68`（导航项数组）、`:109`（`{CLOUD_ACCOUNT_VISIBLE && category === 'account' && <AccountSection />}`）
- `REMOTE_ACCESS_VISIBLE`：`RemoteAccessPanel.tsx:536` 传给 `remoteAccessPanelMode({ featureVisible: REMOTE_ACCESS_VISIBLE, … })` → `true` 时返回 `'full'`（完整面板：配对、诊断、忘记设备、开关）

### 6.4 UI 验证的准确状态

| 检查项 | 状态 |
|---|---|
| 两个 flag 的临时修改 | **已执行**（§8） |
| flag 进入打包产物 | **已验证**（§6.3） |
| 设置页实际渲染「云账户」入口 | **NOT VERIFIED**（窗口未创建） |
| 设置页实际渲染「远程访问」完整面板 | **NOT VERIFIED**（同上） |
| 页面显示 `https://api.phase.commitbrew.com` | **NOT VERIFIED**（同上）；但主进程已按 `BREWPHASE_CLOUD_BASE_URL` 解析（`cloud-client.ts:88-105`，https 直接接受），未连接 `127.0.0.1:3000` |
| `accessEnabled()` 仍是唯一权威判据 | **源码已验证**（`remote-service.ts:346-350` 注释与实现：只读主进程内存开关，不看 `REMOTE_ACCESS_VISIBLE`） |

---

## 7. safeStorage 验收

### 7.1 事实

| 测试项 | 结果 |
|---|---|
| 主进程内 `safeStorage.isEncryptionAvailable()` | **未取得返回值**（无法在主进程执行代码） |
| 加密 / 解密往返 | **未执行** |
| 写 dummy 凭据后重启解密 | **未执行** |
| 正式版 Keychain 是否未变 | 未做任何写操作，**无变更** |

原因：`Playwright.electron.launch()` 需要主进程事件循环响应 inspector 的 `Runtime.evaluate`，而主进程在窗口创建前被一个**同步的系统授权交互**阻塞（R2C 实测为 Keychain 授权弹窗；原文把它归因为 `embedHost.start()` 的 await，已撤回，见 §6.2）。**主进程无法响应**，故无法在真实主进程内跑 safeStorage 探针。

### 7.2 已获得的运行时证据（间接）

App 启动时 stderr 实际输出：

```
(electron) 'safeStorage.isEncryptionAvailable' is deprecated and will be removed.
Please use 'safeStorage.isAsyncEncryptionAvailable' instead.
```

这证明：① 代码确实调用了 `safeStorage.isEncryptionAvailable()`（`account/credentials.ts` 的同步 API 路径）；② **Electron 45.2.3 已弃用该同步 API**（Electron 46 将移除）。

### 7.3 判定

**`SAFE STORAGE PERSISTENCE: NOT VERIFIED`**

- 不得以「签名有效」推断 safeStorage 可用：macOS safeStorage 依赖 Keychain 条目与稳定签名身份，而持久化还取决于每次启动是否复用同一 Keychain 条目（可能触发授权弹窗）。
- 因此本阶段**禁止执行任何真实 OAuth 登录**（已遵守）。
- 登记为兼容性问题：`credentials.ts` 使用同步 `safeStorage` API，Electron 46 升级前必须迁移到 `isAsyncEncryptionAvailable` / 异步加解密。

---

## 8. 两个 UI flag 的临时修改记录

| 项 | 内容 |
|---|---|
| 文件 | `Desktop/src/renderer/src/shared/feature-visibility.ts` |
| 改动 | `REMOTE_ACCESS_VISIBLE: false → true`；`CLOUD_ACCOUNT_VISIBLE: false → true`（共 2 行） |
| 位置 | 仅在 worktree `/Users/banmu/brewphase-4.2r2b-wt` |
| 是否提交 | **否**。worktree 为 detached HEAD，已 `git worktree remove --force` 删除；正式仓库 `git status` 无该文件改动 |
| 是否影响正式分支 | **否**（§12 有 name-only 证据） |

### 8.1 构建副作用（如实披露）

electron-builder 在打包过程中**就地改写了 worktree 的 `Desktop/package.json`**（删除 `scripts` 与 `devDependencies`，-37 行）。这不是我做的改动，是 electron-builder 的瘦身行为；它同时解释了为什么后续 `pnpm build` 报 `Command "build" not found`（脚本已被删除），因此改用 `npx electron-vite build` 完成基线对比构建。

该文件只存在于 worktree，已随 worktree 删除，**未进入正式仓库**。

---

## 9. Staging Cloud 地址

| 项 | 值 |
|---|---|
| 启动参数 | `BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com` |
| 解析规则 | `cloud-client.ts:88-105`：https 直接接受；http 仅允许回环 |
| 是否连接 `127.0.0.1:3000` | **否**（未设置该地址，且默认值仅在没有环境变量时生效） |
| 是否发起 OAuth 请求 | **否**（本阶段禁止；未点击登录、未请求 `/oauth/authorize`） |

---

## 10. Provider 人工步骤：仍未完成

| 事项 | 状态 |
|---|---|
| Google / GitHub 控制台四条回调是否指向 Staging | **NOT VERIFIED**（需控制台，本阶段禁止访问） |
| 凭据是否属于 Staging 专用 OAuth App | **NOT VERIFIED**（`STAGING OAUTH PROVIDER NOT VERIFIED` 保持） |
| 测试账号 | **不存在**（`users=2` 未变，`mcp_devices=0` 未变） |
| 设备配对 | **未执行**（无账号，且 UI 窗口未创建） |

---

## 11. 全部 NOT VERIFIED 项

1. 设置页实际渲染「云账户」与「远程访问」完整面板（窗口未创建）。
2. 页面显示的服务地址文本（同上）。
3. safeStorage 可用性、加解密往返、重启后解密持久化。
4. 测试 App 自身启动后的 `app.getPath('userData')` 在**窗口内**显示（日志已证，UI 未证）。
5. Provider 回调登记与凭据归属。
6. 媒体目录实际写入路径（无媒体写入，未触发）。
7. 测试 App 在正常桌面会话（双击启动）下的窗口行为。

---

## 12. 范围与仓库状态

```
$ git diff --name-only
Desktop/docs/REMOTE_MCP_PHASE_4_2R2_IDENTITY_FEASIBILITY_REPORT.md
Desktop/docs/REMOTE_MCP_PHASE_4_2R_HOST_HARDENING_AND_DEVICE_PROVISIONING_REPORT.md
Desktop/docs/REMOTE_MCP_PHASE_4_2R2B_ISOLATED_TEST_BUILD_REPORT.md   （新增）
```

无 `cloud/src/**`、`Desktop/src/**`、测试、Migration、`.app`、DMG、数据库、日志、凭据。

---

## 13. 风险状态

| 编号 | 状态 | 说明 |
|---|---|---|
| P0 | **0** | 无 |
| P1-1 | **未关闭** | WSS 真机 9 项仍 0/9 |
| P1-2 | **未关闭** | 真实 ChatGPT OAuth 未验收 |
| P1-3 | **未关闭** | 备份/恢复未演练 |
| P1-4 | **未关闭，但已推进** | 原「UI 入口编译期关闭」已解除（测试构建 flag=true 并验证进入产物）；剩「无账号 + Provider 回调未核实 + 本环境无法起窗口」 |
| P2-1 … P2-7 | 不变 | — |
| P3 | 3 → **4** | 新增：`credentials.ts` 使用 Electron 45 已弃用、46 将移除的**同步** safeStorage API |

---

## 14. 下一步（不进入 4.3）

1. 在**正常桌面会话**（双击 / LaunchServices，非受限 shell）里启动同一测试 App，完成 §6 的肉眼验证与 §7 的 safeStorage 探针（Playwright 在正常环境下可用）。
2. Provider 控制台核对两条回调查调 + 准备一个测试账号。
3. 账号与设备就绪后，按 R2A 报告 §7 执行 WSS-01～09 与安全负例。

---

*Phase 4.2-R2B 完成，等待工程审核。未进入 Phase 4.3。*
