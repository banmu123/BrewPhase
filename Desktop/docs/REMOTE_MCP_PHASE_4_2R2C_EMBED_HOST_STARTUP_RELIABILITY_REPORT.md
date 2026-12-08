# Phase 4.2-R2C — EmbedHost 启动可靠性修复与独立测试构建重验

> 性质：**代码修复 + 回归测试 + 重建验收**。未登录、未创建用户/设备、未改服务器、未碰正式数据。
>
> 三句话结论：
> 1. **EmbedHost 的启动错误路径确有缺陷并已修复**（原实现在 listen 之前发生 error 时 Promise 永久 pending），10 条新回归用例覆盖，对修复版 10/10 通过。**缺陷的差分证据由 R2C1 的 legacy control 提供**（同一台 FakeServer：旧逻辑仍 pending、新逻辑 reject）；R2C 原文所称「对原实现 10/10 失败」已撤回，那组结果只反映测试接口不兼容。
> 2. **但它不是 R2B「窗口未创建」的成因**——R2C 实测 `listen` 3 ms 成功，真实阻塞点是 `safeStorage.isEncryptionAvailable()` 触发的 **Keychain 授权弹窗**（同步调用，位于 `createMainWindow()` 之前）。R2B 报告已按此修订。
> 3. **测试 App 已用可信 TLS 通道重建**（未关闭证书校验），产物与 flag=true 构建逐字节一致；但 UI 与 safeStorage 仍因需人工点击系统授权弹窗而 `NOT VERIFIED`。

---

## 1. Git 信息

| 项 | 值 |
|---|---|
| 基线 | `790e01967ab298fac42f4704e1808f5f981b7df7`（= `origin/ops/remote-mcp-phase-4-2r2b-isolated-test-build`） |
| 分支 | `ops/remote-mcp-phase-4-2r2c-embed-host-startup-reliability` |
| 代码提交 | `71cdbab0e437126ee5189e0eb3a576c34b25286d` — `fix(desktop): handle embed host startup errors safely` |
| 文档提交 | 见 §12（`docs(remote-mcp): report phase 4.2r2c startup reliability`） |
| 变更文件 | `Desktop/src/main/embed-host.ts`（+71/−7）、`Desktop/tests/unit/embed-host-startup.test.ts`（新增 209 行）、R2B 报告（措辞修订）、本报告 |
| 工作区 | 干净；无残留 worktree |

---

## 2. EmbedHost：缺陷、复现、修复

### 2.1 原实现的问题

```ts
server.on('error', (error) => {
  if (this.server !== server) return   // ← listen 成功前 this.server 恒为 null
  this.server = null
  this.port = null
  reject(error)
})
```

`this.server` **只在 listen 成功的回调里**才被赋值。于是：

- listen 之前发生 `error`（EACCES / EADDRINUSE / 内核拒绝）时，`this.server === null`，条件 `this.server !== server` 为 **true** → 直接 `return`；
- `reject(error)` 在该分支上**不可达**；
- Promise 既不 resolve 也不 reject → 永久 pending；
- `index.ts:282` 的 `await embedHost.start().catch(...)` 因此永不返回，后续 `applyCsp` / 服务初始化 / `createMainWindow` 全都不执行。

同时另有两个同源问题：`start()` 并发调用会各自 `createServer`（前一台泄漏）；`stop()` 期间挂起的 Promise 无人落定。

> **R2C1 补完**：`stop()` 在「listen 已发出、listening 回调未到」时无法关闭那台尚未登记的 Server、也无法落定 Promise——这一点 R2C 只指出未修复。R2C1 已加取消入口（`abortPending`），`stop()` 会关闭该 Server 并以 `code = EMBED_HOST_CANCELLED` reject，同时同步清空 `starting` 以允许立即重启。详见 `REMOTE_MCP_PHASE_4_2R2C1_EMBED_HOST_LIFECYCLE_AUDIT_REPORT.md`。

### 2.2 确定性复现方式

真实内核上「listen 之前就 error」的时序无法稳定制造，因此按任务书要求引入**测试缝隙**（生产路径不变）：

```ts
export type EmbedHostDeps = { createServer?: typeof createServer }
constructor(private readonly deps: EmbedHostDeps = {}) {}
```

测试注入一台 `EventEmitter` 风格的 fake server，用 `autoListen: false` 让 listen 回调挂起，再手动 `emit('error')`。对**修复版**：**10/10 通过**。

> **R2C1 撤回**：同一组测试对旧实现跑出的「10/10 失败」**不能**作为缺陷复现证据——旧实现没有 `EmbedHostDeps`，注入被忽略、退回真实 `node:http`，失败只说明**接口不兼容**。真正的差分由 R2C1 的 legacy control harness 提供：在同一台 FakeServer 上，旧逻辑「listen 前 error → 有界等待后仍 pending」、新逻辑「立即 reject」；旧逻辑「pending 期间 stop → 仍 pending 且 Server 从未 close」、新逻辑「取消并 close」。见 `REMOTE_MCP_PHASE_4_2R2C1_EMBED_HOST_LIFECYCLE_AUDIT_REPORT.md` §4。

补充事实（用于澄清 R2B 的误判）：在同一台机器、同一受限 shell 里实测 `EmbedHost.start()` → `RESULT=resolved origin=http://127.0.0.1:60393 elapsed=3ms`。**`listen` 并未被禁止**，R2B 的「环境禁止本地监听」推断不成立。

### 2.3 修复策略

| 变更 | 作用 |
|---|---|
| 引入 `settled` 标志（每次 `startOnce` 闭包一份） | 区分「启动未落定」与「已落定」，使 listen 之前的 error 能直接 reject |
| error 处理改为「仅在 `this.server === server` 时清状态」+ 无条件检查 `settled` | 历史 server 的延迟事件不会污染新 server；已 resolve 后的运行期 error 只清状态不重复 reject |
| listen 回调入口先查 `settled` | 因 error 已落定后，晚到的 listening 回调会 `server.close()` 并退出，不会把状态写成「已启动」 |
| `private starting: Promise<string> \| null` | 并发 `start()` 复用同一 Promise，只 `createServer` 一次；落定后清引用（失败可重试、成功由 server/port 承接） |

保持不变：绑定 `127.0.0.1` + 端口 `0`、失败时调用方回退直链、Host 校验与 CSP、`origin()` 未就绪返回 `null`、`stop()` 语义、成功后的 `start()` 幂等返回同一 origin。

### 2.4 回归测试与退出码

`Desktop/tests/unit/embed-host-startup.test.ts`（新增，10 例）：

| 用例 | 修复版结果 |
|---|---|
| listen 成功 → resolve，origin 一致，只 listen 一次 | PASS |
| listen **之前** error → 立即 reject（不再 pending） | PASS |
| listen 之前 error → 不会二次 reject（无 unhandled rejection） | PASS |
| listen **之后** error → 清状态（`origin()` 变 null），已 resolve 的 Promise 不受影响 | PASS |
| 启动失败后再次 start → 能重新启动 | PASS |
| 重复 start（已成功）→ 同一 origin，不新建 server | PASS |
| 并发 start → 复用同一 Promise，只 createServer 一次 | PASS |
| 历史 server 延迟 error → 不污染新 server | PASS |
| `address()` 拿不到端口 → reject 并关闭 server | PASS |
| 落定后晚到的 listening 回调 → 关闭 server、不写状态 | PASS |

| 命令 | 退出码 | 结果 |
|---|---|---|
| `npx vitest run tests/unit/embed-host-startup.test.ts` | **0** | 10 passed |
| `npx vitest run tests/unit/embed-host.test.ts tests/unit/embed-host-startup.test.ts` | **0** | 2 files / 18 tests passed（既有 8 例含真实 listen、CSP、403、404 未回归） |
| `npx tsc --noEmit -p tsconfig.node.json` | **0** | 无输出 |
| `npx tsc --noEmit -p tsconfig.web.json` | **0** | 无输出 |
| `npx vitest run`（全量） | **0** | **138 files / 2298 tests passed** |

> 全量第一次跑出现 1 个失败（`mcp-protocol.integration.test.ts`：期望 36 个工具、实到 33 个）。根因是 `out/mcp/stdio.mjs` 为 **12-02 15:24** 的旧产物（该测试文件头注释明确要求先 `mcp:build`）。重建后该用例通过，重跑全量 **2298/2298**。与本次改动无关，未修改任何工具定义。

---

## 3. Bootstrap 不会被 EmbedHost 失败阻断

`index.ts:282-286` 既有写法是 `await embedHost.start().catch((error) => { console.error(...); embedHost = null })`，且 `createMainWindow` 传的是 `embedHost?.origin() ?? null`。

修复前的问题是 `reject` **不可达**（pending 而非失败），所以 `.catch` 永远不触发；修复后失败路径真正生效：

- `start()` reject → `.catch` 捕获 → `embedHost = null` → `origin()` 不重要（调用处已是 `?.`）；
- 后续 `applyCsp` / 服务初始化 / 窗口创建照常执行；
- 渲染端拿不到 origin 时回退直链播放（`use-embed-host-origin` 既有逻辑）。

第 2.4 节的「listen 之前 error → reject」「失败后再次 start」两条用例即该路径的可执行证明。**`index.ts` 本阶段一字未改**（不在允许改动清单内），也不需要改。

---

## 4. Electron 下载完整性

### 4.1 来源与校验

| 项 | 值 |
|---|---|
| 组件 | `electron-v45.2.3-darwin-arm64.zip`（121,208,238 bytes） |
| 官方发布 | `github.com/electron/electron` tag **v45.2.3**（`draft=false`、`prerelease=false`） |
| 本次构建实际通道 | `ELECTRON_MIRROR=https://registry.npmmirror.com/-/binary/electron/`（**TLS 校验全程开启**） |
| 本地 zip SHA256 | `4d7c429064087a47b855d9bd06c76ead4819b7f02b385de232d4a5c37ecef55f` |

### 4.2 三通道交叉比对

| 通道 | 声明值 | 通道可信度 |
|---|---|---|
| GitHub `SHASUMS256.txt`（v45.2.3） | `4d7c4290…c151e` | **受限**：本机代理对 github.com 做了 TLS 中间人（证书 `issuer=CN=SteamTools Certificate, O=BeyondDimension`），不能单独作为证据 |
| GitHub API `releases/tags/v45.2.3` → asset `digest` | `sha256:4d7c4290…c151e` | 同上（端点不同，但同一网络路径） |
| **npmmirror `SHASUMS256.txt`** | `4d7c4290…c151e`（文件 6740 bytes，与 GitHub 版逐字节同长） | **可信**：证书 `issuer=C=US, O=DigiCert Inc, CN=RapidSSL TLS RSA CA G1`，**未经中间人** |
| 本地 zip 实测 | `4d7c4290…c151e` | — |

结论：**`CHECKSUM MATCH`**。两个互不相关的分发方（GitHub 与阿里云 npmmirror）给出一致的 SHA256，且其中一条通道的 TLS 证书由公共 CA 签发、未被本机代理替换；本地文件与之匹配 ⇒ 判定 Electron 二进制**未被代理替换**。

### 4.3 明确不成立的证明方式

- 解压后 `Electron.app` 的签名是 **`flags=0x20002(adhoc,linker-signed)`、`TeamIdentifier=not set`** —— 这是 Electron 官方 macOS 发布包的常态，**不能**用「有签名」反证来源；
- 打包后的 `Electron Framework.framework` 被 electron-builder 用**我们自己的** Developer ID 重签（`Authority=Developer ID Application: Zhenkang Chen (TGA82PM3DZ)`），更不能作为来源证据。

### 4.4 本阶段未再关闭 TLS

R2B 用过 `NODE_TLS_REJECT_UNAUTHORIZED=0`；R2C 全程未设该变量。第一次直接打包仍因代理 MITM 失败（`unable to verify the first certificate`），改为 `ELECTRON_MIRROR` 指向 npmmirror（真实证书 + 官方镜像）后一次成功，**证书校验始终为开启状态**。

---

## 5. 测试 App

| 项 | 值 |
|---|---|
| 路径 | `/Users/banmu/brewphase-staging-test-build-r2c/mac-arm64/BrewPhase Staging Test.app` |
| Bundle ID | `com.brewphase.desktop.staging-test` |
| Product Name / CFBundleName | `BrewPhase Staging Test` |
| CFBundleExecutable | `BrewPhase Staging Test`（从 Info.plist 读取，未假设） |
| 版本 | 0.2.5 |
| Electron | 45.2.3 |
| 签名 | `Developer ID Application: Zhenkang Chen (TGA82PM3DZ)`，hardened runtime，`codesign --verify --deep --strict` **exit 0**；未公证 |
| 主二进制 SHA256 | `353d25082b5b72e97abb2dbfbb7dafcbe8937c1db5f471b9b103cf5aae7312e3` |
| `app.asar` SHA256 | `bd8e31b4d888719aaebd1cdeff4fae3154f7036f884633d289d858e67df4b457` |
| App 内 renderer bundle | `out/renderer/assets/index-C-ut2T0H.js`，2,744,219 B，SHA256 `83dd00183087f84e7716b37c…` |
| worktree 同文件 | 同一 SHA256 ⇒ **与 flag=true 构建逐字节一致** |
| flag=false 旧产物 | **不存在**（asar 内只有上面这一个 renderer 入口） |
| `app-update.yml` | **ABSENT** |

构建命令与退出码：

| # | 命令 | 退出码 |
|---|---|---|
| 1 | `npx vite build --config vite.mcp.config.ts` | 0 |
| 2 | `npx electron-vite build` | 0 |
| 3 | `ELECTRON_MIRROR=https://registry.npmmirror.com/-/binary/electron/ npx electron-builder --mac --dir --config electron-builder.staging.yml -c.mac.identity="Zhenkang Chen (TGA82PM3DZ)"` | **0** |

临时配置（worktree 内，未提交）：`appId`/`productName`/`directories.output` 改独立值，`publish` 由 `github(owner/repo/draft)` 改为 `generic → http://127.0.0.1:9/staging-test-disabled`。

---

## 6. 运行隔离

启动方式（与 R2B 相同，隔离参数是环境变量）：

```bash
mkdir -p "$HOME/Library/Application Support/BrewPhase-staging-4.2r2c"
chmod 700 "$HOME/Library/Application Support/BrewPhase-staging-4.2r2c"

env -u ELECTRON_RUN_AS_NODE \
  BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com \
  BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/BrewPhase-staging-4.2r2c" \
  "/Users/banmu/brewphase-staging-test-build-r2c/mac-arm64/BrewPhase Staging Test.app/Contents/MacOS/BrewPhase Staging Test"
```

真实启动日志：

```
[2026-12-08T02:31:07.527Z] --- app start (0.2.5, darwin) ---
[2026-12-08T02:31:07.528Z] [boot] main module loaded (userData=/Users/banmu/Library/Application Support/BrewPhase-staging-4.2r2c, packaged=true)
[2026-12-08T02:31:07.580Z] [boot] bootstrap begin
[2026-12-08T02:31:07.627Z] [error] [tray] no icon available, tray disabled
```

| 数据 | 实际位置 |
|---|---|
| Electron userData | `…/BrewPhase-staging-4.2r2c`（`packaged=true`，日志确认） |
| `brewphase.db` | `<userData>/brewphase.db`（4096 B 空库，含 `-wal`/`-shm`） |
| 日志 | `<userData>/logs/main.log` |
| `account/` | **不存在**（未登录） |
| `data-location.json` | **不存在** ⇒ 业务数据目录 = userData，无外部路径指向正式库 |
| 同步密钥 `sync-*.pem` | 本次未生成（同步未启用，`restore()` 不建监听） |
| R2B 旧 profile | `…/BrewPhase-staging-4.2r2b` **原样保留**（2.6 MB），未覆盖、未删除 |
| 正式版 | `~/Library/Application Support/BrewPhase` 与其中的 `brewphase.db`，mtime 全程 `Dec 1 10:20:24` **未变** |

---

## 7. UI：未通过，且找到了真正的阻塞点

### 7.1 观察到的事实

启动约 15 秒后截屏，屏幕上出现的是**系统 Keychain 授权弹窗**：

> "BrewPhase Staging Test 想要访问您的钥匙串中的密钥 **'brewphase-desktop Safe Storage'**。若要给予许可，请输入"登录"钥匙串的密码。"

同一张截图里**没有任何 BrewPhase 窗口**。

### 7.2 阻塞链（代码级定位）

```
index.ts:680  new AccountService({ store: new CredentialStore({ secretBox: { available: () => safeStorage.isEncryptionAvailable() } }) })
index.ts:716  account.restore()
              └→ credentials.ts:109  load() → :110  if (!this.canPersist) …
                  └→ credentials.ts:101  canPersist → secretBox.available() → safeStorage.isEncryptionAvailable()
index.ts:817  const mainWindow = createMainWindow({ devServerUrl, embedHostOrigin: embedHost?.origin() ?? null })
```

`isEncryptionAvailable()` 是**同步 API**，在 macOS 上会确保 Keychain 里有对应的 master key；测试 App 的 bundle id 与创建该条目时的 App 不同（`com.brewphase.desktop.staging-test` vs `com.brewphase.desktop`），ACL 的 designated requirement 不匹配 → 系统弹出授权框并**同步阻塞主进程**。`createMainWindow`（:817）在其后，所以窗口从未创建。

这同时解释了三件此前被误判的现象：日志停在 `[tray]`（之后没有日志点）、主进程不响应 inspector（Playwright `electron.launch` 超时）、截图无窗口。

### 7.3 逐项状态

| 检查 | 结果 |
|---|---|
| 主窗口创建 | **NOT VERIFIED**（被系统授权弹窗阻塞） |
| Cloud Account 入口可见 | **NOT VERIFIED** |
| Remote Access 完整面板可见 | **NOT VERIFIED** |
| 显示 `https://api.phase.commitbrew.com` | **NOT VERIFIED**（主进程已按 `BREWPHASE_CLOUD_BASE_URL` 解析，见 `cloud-client.ts:88-105`） |
| 远程访问开关 / 配对入口 | **NOT VERIFIED**（本阶段本就禁止点击） |
| 正式版不受影响 | **PASS**（目录 mtime 未变，见 §6） |
| 两个 flag 进入产物 | **PASS**（§5 的 bundle SHA256 一致） |

按任务书要求，**不用 bundle hash 代替 UI 可见性判定**，故整体仍为未验证。

### 7.4 解除条件（人工一步）

在弹窗上二选一，任选其一后窗口即会出现：

- 点 **「拒绝」**：`isEncryptionAvailable()` 返回 false → App 继续启动 → 可完成 §7.3 前五项 UI 检查（代价：safeStorage 不可用，登录态不落盘）；
- 点 **「始终允许」**（需输入登录钥匙串密码）：**R2C1 起明确不建议**。该操作会把测试构建的 designated requirement 写入**与正式版同一个** Keychain 条目（见 §8.1），等于让一个未公证、放在仓库外、可被替换的调试构建长期持有该密钥的访问权。若确需验证 safeStorage 持久化，应先在**独立 macOS 用户**或**独立 app name** 的构建下进行，而不是在正式版共用的条目上授权。

本阶段不得代替用户输入密码、不得修改 Keychain 条目或 ACL，故未执行其中任何一种。

### 7.6 Keychain 隔离判定（R2C1 补充）

| 项 | 实测值 | 方法 |
|---|---|---|
| 源码 `Desktop/package.json` 的 `name` | `brewphase-desktop` | 读文件 |
| 正式版 App 内 `package.json` 的 `name` | `brewphase-desktop` | `asar extract-file … package.json` |
| R2C 测试 App 内 `package.json` 的 `name` | `brewphase-desktop` | 同上 |
| 两者 `productName` 字段 | 均缺失（`null`） | 同上 |
| 系统弹窗请求的 Service | **`brewphase-desktop Safe Storage`** | 截图原文 |

**判定：测试 App 与正式版共用同一个 Keychain 条目名。**

- Electron 的 `app.getName()` 取 `package.json` 的 `name`（无 `productName` 时），与 `Info.plist` 的 `CFBundleName`／`CFBundleIdentifier` 无关；
- macOS 侧 safeStorage 的条目名由这个 app name 派生（`<name> Safe Storage`），**不是**由 Bundle ID 派生；
- 因此 `com.brewphase.desktop` 与 `com.brewphase.desktop.staging-test` 这两个**不同的 Bundle ID，指向的是同一条 Keychain 条目**；
- 二者之所以没有直接共享访问权，只因为 Keychain 的 ACL 按**代码签名 designated requirement**（含 Bundle ID + Team ID）逐条授权——R2C 首次启动时的弹窗正是这条 ACL 不认识新构建。

**「始终允许」的实际后果**：把测试构建的 DR 追加进该条目 ACL。之后这个调试构建（未公证、产物在 `~/brewphase-staging-test-build-r2c`、可被任何本地进程替换）就能解密**用同一把 key 加密的任何密文**。它读不到正式版的 `credentials.json`（userData 不同），所以不是"立刻可读正式凭据"，但 ACL 授权是**持久且按构建身份**的，把一个临时验收构建留在正式密钥的信任集合里，属于不应保留的权限扩张。

**结论**：`Bundle ID 不同 ≠ Keychain 隔离`；`独立 userData ≠ Keychain 隔离`。要给测试构建做 safeStorage 持久化验证，必须先满足其一：独立 macOS 用户、独立 app name（改 `package.json.name`，属产品身份变更需评审）、或等 Electron 提供自定义 service 名的能力。

### 7.5 进程退出方式与执行环境限制（补充取证）

收尾时捕获的完整 stderr（启动 `10:31:07`，崩溃 `10:31:25`）显示：

```
sandbox initialization failed: Operation not permitted
Failed to initialize sandbox.
(electron) 'safeStorage.isEncryptionAvailable' is deprecated …
…（约 18 秒静默：与屏幕上 Keychain 授权弹窗的等待期吻合）…
ERROR: Network service crashed or was terminated, restarting service.
ERROR: GPU process exited unexpectedly: exit_code=6
…（成对重复 6 轮）…
FATAL:content/browser/gpu/gpu_data_manager_impl_private.cc:389] GPU process isn't usable. Goodbye.
```

两点必须分开说清：

1. **退出是被外部信号触发的，不是 App 自行崩溃**。`10:31:25` 正是本次会话对该进程执行 `pkill` 的时刻（截图 → 读日志 → pkill），Chromium 在收到 SIGTERM 后子服务连锁退出，最终以 SIGTRAP/abort 结束（shell 报告 `exit 133`）。同样地，R2B 记录的 `exit 143` 也是主动 `pkill` 的结果。**不得把这两个退出码当作产品缺陷**。
2. **但同一份输出也证明本执行环境不适合做 GUI 验收**：Chromium 的 GPU / network 子进程**无法初始化沙箱**（`Operation not permitted`），反复重启 6 次后放弃。即使没有 Keychain 弹窗，这类环境也会让渲染进程行为不可信。因此 §7.3 与 §8 的 `NOT VERIFIED` 不是"没去试"，而是**本环境不具备判定条件**——需在正常桌面会话（LaunchServices / 双击启动）中复核。

---

## 8. safeStorage

| 测试项 | 结果 |
|---|---|
| `isEncryptionAvailable()` 实际返回值 | **NOT VERIFIED**（弹窗未决，调用被阻塞） |
| dummy 加密 / 解密往返 | **NOT VERIFIED** |
| 重启后用同一 App 解密 | **NOT VERIFIED** |
| 正式版 Keychain 是否被改动 | 未做任何写操作；但测试 App 的访问请求**已触发系统弹窗**，未获授权 |

保留的运行时证据：启动 stderr 实际输出 `'safeStorage.isEncryptionAvailable' is deprecated … use 'safeStorage.isAsyncEncryptionAvailable'`，证明代码路径确实调用了同步 API。

**Electron 46 兼容性问题**：`credentials.ts` 走同步 `safeStorage`，Electron 45.2.3 已弃用、46 将移除。登记为 P3-4，本阶段未做大范围异步迁移（按任务书要求）。

未写入 `account/credentials.json`，未使用任何真实 token，未打印明文或密文。

---

## 9. 自动更新（四层分开）

| 能力 | 状态 | 依据 |
|---|---|---|
| electron-updater 发布源 | **已隔离** | `app-update.yml` ABSENT；临时 publish = `generic → 127.0.0.1:9` |
| GitHub Release Discovery | **保留** | `update-service.ts:54-87` 硬编码 `UPDATE_RELEASES_API`，启动后仍会查询公开版本号 |
| 自动下载 / 自动安装 | **不可能** | `downloadUpdate()` 依赖 `app-update.yml`；`autoDownload=false`、`autoInstallOnAppQuit=false` |
| 手动打开 Release 页面 | 保留 | `releaseUrl()` 经白名单校验后 `shell.openExternal` |

本阶段未点击更新、未下载、未安装。

---

## 10. 风险状态

| 编号 | 状态 | 说明 |
|---|---|---|
| P0 | **0** | 无 |
| P1-1 | **未关闭** | WSS 真机 9 项仍 **0/9** |
| P1-2 | **未关闭** | 真实 ChatGPT/MCP 客户端 OAuth 未验收 |
| P1-3 | **未关闭** | 备份/恢复未演练 |
| P1-4 | **未关闭（部分推进）** | 三个层面必须分开表述：① 测试构建的两个 flag **已开启并确认进入产物**（bundle SHA256 一致）；② **实际 UI 是否可见 = NOT VERIFIED**（被 Keychain 授权弹窗阻塞）；③ **正式版源码的两个 flag 仍为 `false`**——本阶段任何改动都**没有**开放正式版功能 |
| — | **已修复（R2C + R2C1 补完）** | EmbedHost 两处启动健壮性缺陷：①「listen 前 error → Promise 永久 pending」（R2C 修）；②「start pending 期间 stop() 无法取消、Promise 不落定、Server 泄漏」（R2C1 修，取消错误码 `EMBED_HOST_CANCELLED`）。回归 24 例；缺陷差分由 R2C1 的 legacy control 证明。它不是窗口未创建的成因，但若真实环境发生 listen 失败，会让 bootstrap 永久挂起 |
| P2-1 … P2-7 | 不变 | — |
| P3 | 4 项 | P3-4：`credentials.ts` 依赖 Electron 45 已弃用、46 将移除的同步 safeStorage API |

---

## 11. 历史报告修订

`REMOTE_MCP_PHASE_4_2R2B_ISOLATED_TEST_BUILD_REPORT.md` 改了两处：

| 位置 | 原文 | 修正后 |
|---|---|---|
| §6.2 | 「结论：`bootstrap` 卡在 `embedHost.start()`…在禁止本地监听的受限环境里 `listening` 与 `error` 都不触发」 | **撤回**：标注为未获直接观测的推断；补 R2C 实测（`listen` 3 ms 成功）与真正阻塞点（Keychain 授权弹窗 + 同步调用位于 `createMainWindow` 之前）；同时保留「EmbedHost 的 pending 缺陷真实存在但非本次成因」 |
| §7.1 | 将原因归为 `embedHost.start()` 的 await | 改为「窗口创建前被一个同步的系统授权交互阻塞」 |
| §4 | 「只移除了打包发布源，没有移除查询源」（一段文字） | 改为四层表格：发布源已隔离 / Discovery 保留 / 自动下载不可能 / 手动打开页面保留；并明确「不要再写成完全断网」 |

---

## 12. 提交

| 内容 | 提交 |
|---|---|
| 代码 + 测试 | `71cdbab0` `fix(desktop): handle embed host startup errors safely` |
| 文档 | `docs(remote-mcp): report phase 4.2r2c startup reliability` |

推送分支：`ops/remote-mcp-phase-4-2r2c-embed-host-startup-reliability`（未合并 main，未 force push）。

---

## 13. 未完成 / 需人工的阻断项

1. **UI 可见性**：需在系统 Keychain 弹窗上点「拒绝」或「始终允许」后重启测试 App，再逐项核对 §7.3。
2. **safeStorage 持久化**：同上，且需「始终允许」+ 输入钥匙串密码（本阶段禁止代替用户操作）。
3. Provider 四条回调登记与凭据归属：仍需控制台核对（`STAGING OAUTH PROVIDER NOT VERIFIED` 保持）。
4. 测试账号与设备配对：不存在（`users=2`、`mcp_devices=0` 未变）。
5. WSS 真机 9 项：0/9。

**闸门声明**：本阶段只解决桌面启动可靠性与独立测试构建验收；测试 App 构建成功**不代表** Remote MCP 通过验收，P1 全线仍未关闭。

---

*Phase 4.2-R2C 完成，等待工程审核。未进入 Phase 4.3。*
