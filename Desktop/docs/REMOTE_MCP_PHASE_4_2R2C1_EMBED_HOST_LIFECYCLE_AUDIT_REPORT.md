# Phase 4.2-R2C1 — EmbedHost 生命周期补完、差分测试纠正与 Keychain 隔离审计

> 性质：**代码补完 + 测试纠正 + 只读安全审计**。未构建新 App、未登录、未创建设备、未触碰任何 Keychain 授权。
>
> 三句话结论：
> 1. `stop()` 在「listen 已发出、listening 回调未到」时确实无法取消启动（Promise 永久 pending、Server 泄漏），**已补完**，取消语义为 `code = EMBED_HOST_CANCELLED`。
> 2. R2C 声称的「对原实现 10/10 FAIL 即证明缺陷」**不成立**（那是接口不兼容），已撤回；改用 **legacy control harness** 做真差分：同一台 FakeServer 上，旧逻辑仍 pending、新逻辑立即 reject。
> 3. **Keychain 未隔离**：两个 App 的 `package.json.name` 都是 `brewphase-desktop`，macOS 条目按 app name 派生 ⇒ 正式版与测试 App 共用 `brewphase-desktop Safe Storage`，只靠 ACL 的代码签名区分。`Bundle ID 不同 ≠ Keychain 隔离`。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `6423cf1714c666567c2e6f263d6c886ed9d739ca`（=`origin/ops/remote-mcp-phase-4-2r2c-embed-host-startup-reliability`） |
| 分支 | `ops/remote-mcp-phase-4-2r2c1-embed-host-lifecycle-audit` |
| 代码提交 | `fix(desktop): cancel pending embed host startup safely` |
| 文档提交 | `docs(remote-mcp): audit embed host lifecycle and keychain isolation` |
| 最终 SHA | 见 §11 |

---

## 2. stop() 的原始问题与修复

### 2.1 原问题（R2C 只指出、未修）

```ts
stop(): void {
  this.server?.close()   // ← listening 回调之前 this.server 还是 null
  this.server = null
  this.port = null
}
```

`this.server` 只在 listening 回调里赋值。于是「`listen()` 已发出、回调未到」这段窗口内：

- `stop()` 关不到那台 Server（`this.server` 为 null，`?.close()` 静默跳过）→ **Server 泄漏**；
- `start()` 的 Promise 无人落定 → **永久 pending**；
- `this.starting` 仍指向该 Promise → 之后 `start()` 复用它，拿到一个永不完成的启动；
- 迟到的 listening 回调仍会执行 `this.server = server` → 把已 stop 的实例写成「运行中」。

### 2.2 修复设计

引入**每次启动一份的取消入口** `abortPending`，与已有的 `settled`／`closed` 一起构成三段状态：

```ts
private abortPending: ((reason: Error) => void) | null = null

// startOnce 内：
const settle = (fn) => { if (settled) return; settled = true; this.abortPending = null; fn() }
const closeServer = () => { if (closed) return; closed = true; try { server.close() } catch {} }

this.abortPending = (reason) => {
  if (settled) return
  settle(() => reject(reason))     // 取消错误，不是网络错误
  closeServer()                    // 关掉这台尚未登记的 Server
  if (this.server === server) { this.server = null; this.port = null }
}

// stop()
const abort = this.abortPending
if (abort) {
  this.abortPending = null
  this.starting = null             // 同步清空 → stop 后立即 start 不会复用已取消的 Promise
  abort(cancelledError())
  return
}
this.server?.close()
this.server = null
this.port = null
```

取消错误有独立错误码，不伪装成网络错误：

```ts
export const EMBED_HOST_CANCELLED = 'EMBED_HOST_CANCELLED'
// Error('embed host start cancelled by stop()') + { code: EMBED_HOST_CANCELLED }
```

同时保持：`closeServer` 幂等（`closed` 标志），因此「abort 关一次 + 迟到 listening 又关一次」不会变成两次 close；`settle` 只落定一次；`listen` 之后的运行期 error 仍只清状态、不 reject 已 resolve 的 Promise。

`index.ts` **一字未改**：它的 `await embedHost.start().catch(...)` 本来就能接住 reject（只是以前 reject 不可达）。

---

## 3. 新增生命周期测试清单

`Desktop/tests/unit/embed-host-startup.test.ts`（24 例：10 原有 + 10 生命周期 + 4 差分）

| # | 场景 | 断言 |
|---|---|---|
| 1 | start pending → stop | reject，`code = EMBED_HOST_CANCELLED`；`closeCalls = 1`；`origin()` null |
| 2 | start pending → stop → 迟到 listening | `origin()` 仍 null；`closeCalls` 仍 1（不重复 close） |
| 3 | start pending → stop → 迟到 error | 只落定 1 次；随后新 start 仍能成功 |
| 4 | start pending → stop → **立即**再次 start | 返回**不同**的 Promise，新 Server 正常 listen |
| 5 | start 成功 → stop | `closeCalls = 1`，`origin()` null |
| 6 | start 成功 → stop → start | 新 Server、新 origin |
| 7 | stop 连续两次 | 幂等：`closeCalls` 不变 |
| 8 | 并发 start → stop | 两个调用拿到同一 Promise，均 reject；只 close 一次 |
| 9 | listen error → stop | Promise 只落定一次，`closeCalls = 1` |
| 10 | listening → stop 边界时序 | 先成功（origin 正确）再 stop（origin null） |

有界等待：`settleState(promise, ms=120)` 返回 `pending | resolved | rejected`，用于「本应 pending」的断言；其余用例用 `await expect(...).rejects`，均有界，无悬挂测试。

---

## 4. legacy control 差分（R2C 表述纠正）

### 4.1 为什么 R2C 的「10/10 FAIL」不算证据

旧实现没有 `EmbedHostDeps` 构造参数。同一组测试跑在旧文件上时，注入的 fake server 被忽略、退回真实 `node:http`，于是 10 条断言全部因为**行为契约不同**而失败——这只证明「新测试跑不了旧实现」，**不能证明旧错误路径被复现**。R2C 报告三处相关表述已撤回（§1 摘要 / §2.2 / §10 风险表）。

### 4.2 legacy control harness

在测试文件内复刻旧实现中**与本次错误及 stop 生命周期有关的控制流**（`server.on('error')` 的 `this.server !== server` 早退判断、listening 回调里赋值 `this.server`、以及只关 `this.server` 的 `stop()`），其余部分（请求处理、Host 校验、响应头）不复制，仅测试用、不进生产、不进历史：

```ts
class LegacyEmbedHost {
  private server: FakeServer | null = null
  private port: number | null = null
  start(): Promise<string> {
    ...
    server.on('error', (error) => {
      if (this.server !== server) return   // ← 旧判断原样保留
      this.server = null; this.port = null; reject(error)
    })
    ...
  }
  stop(): void { this.server?.close(); this.server = null; this.port = null }
}
```

它接受同一个 `FakeServer`，因此新旧两套逻辑可以喂**完全相同**的时序。

### 4.3 差分结果（4 例，全部通过）

| 场景 | 旧逻辑（LegacyEmbedHost） | 新逻辑（EmbedHost） |
|---|---|---|
| listen 之前 error | 有界等待 120 ms 后 **`pending`**（缺陷复现） | 立即 **`rejected`** |
| pending 期间 stop | 仍 **`pending`**，且 `closeCalls = 0`（Server 从未关闭） | **`rejected`**（`EMBED_HOST_CANCELLED`），`closeCalls = 1` |

这四例即「旧实现的缺陷真实存在」与「新实现已修复」的**同条件对照**，取代了 R2C 那句不严谨的表述。

---

## 5. Keychain：Service / Account 命名核对（只读）

| 检查项 | 结果 | 方法 |
|---|---|---|
| 源码 `Desktop/package.json` `name` | `brewphase-desktop` | 读文件 |
| 正式版 App 内 `package.json` `name` | `brewphase-desktop` | `asar extract-file … package.json` |
| R2C 测试 App 内 `package.json` `name` | `brewphase-desktop` | 同上 |
| 两个 App 的 `productName` 字段 | 均为空（`null`） | 同上 |
| 两个 App 的 Bundle ID | `com.brewphase.desktop` / `com.brewphase.desktop.staging-test` | `Info.plist` |
| 系统弹窗请求的 Service | **`brewphase-desktop Safe Storage`** | R2C 截图原文 |

命名规则（据 Electron 行为与实测）：

- `app.getName()` 在打包版取 `package.json` 的 `name`（`productName` 缺失时），**与 `Info.plist` 的 `CFBundleName`／`CFBundleIdentifier` 无关**；
- macOS 侧 safeStorage 的 Keychain 条目名由该 app name 派生：`<app name> Safe Storage`；
- 实测弹窗名称与此完全吻合，因此**Service / Account 均由 app name 决定，不由 Bundle ID 决定**。

官方文档同时确认了两条与本阶段直接相关的语义（`electronjs.org/docs/latest/api/safe-storage`）：

> "Note that on macOS, access to the system Keychain is required and these calls can **block the current thread** to collect user input."

> "On macOS, your app should be code signed for `safeStorage` to behave consistently. Without a valid, consistent signature, macOS may not recognize different builds of your app as the same application, which can cause the Keychain to re-prompt the user for permission on every update."

第一条正是 R2C 观察到的「窗口未创建 + 主进程不响应」的机制来源；第二条说明为什么换了 Bundle ID 的新构建会被当成「另一个 app」。

---

## 6. 正式版与测试版：Keychain 隔离判定

**判定：不隔离（共享条目名），仅靠 ACL 区分。**

| 维度 | 是否隔离 | 说明 |
|---|---|---|
| userData / 数据库 / 日志 | **是** | `BREWPHASE_USER_DATA_DIR` 独立（R2B/R2C 已验证） |
| Keychain 条目名 | **否** | 两者都是 `brewphase-desktop Safe Storage` |
| Keychain 访问权 | **仅按 ACL 区分** | ACL 记录的是代码签名 designated requirement（含 Bundle ID + Team ID）；Bundle ID 不同 ⇒ 首次访问需用户授权 |

**「始终允许」的实际后果**：把测试构建的代码签名身份追加进该条目 ACL。macOS 的 ACL 依据 **Designated Requirement（DR）**判定。R2E 用 `codesign -d -r -` 读到的**实际** DR（三个构建结构相同，只有 identifier 不同）：

```
designated => identifier "com.brewphase.desktop"  /* 各构建自己的 Bundle ID */
           and anchor apple generic
           and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */
           and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */
           and certificate leaf[subject.OU] = TGA82PM3DZ
```

据此准确表述（R2E 修正，替换先前「证书 + Bundle ID」的简化说法）：

- **不是**「任意本地进程替换 App 就能读取」——未签名、ad-hoc 签名、或 Bundle/Team 不匹配的替换程序**不会**自动继承该 ACL，系统会重新询问或直接拒绝；
- 但 **DR 不含叶子证书的指纹**，只要求「Apple 锚定 + 该 Team（`leaf[subject.OU]`）签发的 Developer ID 证书」。因此**同一 Team 下任一有效 Developer ID 证书**（包括证书续期后换的新证书）签出的**同名 Bundle ID** 构建，都满足同一 DR 而被静默放行——不是「必须同一张叶子证书」；
- 风险边界因此是 **「满足实际 DR 的有效代码签名身份 + Bundle ID」**，而不是「一张特定的叶子证书」，也不是「任意同名文件」。落到本项目，这个「有效代码签名身份」的具体条件是：
  1. 由 Apple 签发的 **Developer ID Application** 证书（`anchor apple generic` + 两个 Developer ID 扩展字段存在）；
  2. 证书的 **Team ID = `TGA82PM3DZ`**（`certificate leaf[subject.OU]`）；
  3. **Bundle ID 相同**（`identifier` 子句）。

  三条同时满足才被系统认作同一身份。证书续期/换发不改变 Team ID，因此新证书签出的同名 Bundle 仍满足同一 DR；反之，换了 Team、换了 Bundle ID、或 ad-hoc/未签名，都不满足。
- 测试构建放在 `~/brewphase-staging-test-build-r2c`（未公证、可被覆盖）只是让「替换文件」更容易，真正的门槛是那三条件的组合，其核心是 **Team 的 Developer ID 私钥**。

它读不到正式版 `credentials.json`（userData 不同），所以不是"立刻可读正式凭据"，但 ACL 授权是**持久且按签名身份**的——把临时验收构建留在正式密钥的信任集合里，属于不应保留的权限扩张。

**因此本阶段明确：**

1. **不执行**任何 Keychain 授权（未点「始终允许」、未输密码、未改 ACL、未删条目、未读明文）；
2. **不建议**在共用条目上做 safeStorage 持久化验证；
3. 后续要做，须先满足其一：**独立 macOS 用户**、**独立 app name**（改 `package.json.name`，属产品身份变更，需单独评审）、或等 Electron 提供自定义 service 名的能力。

**需要纠正的常见误解**（本阶段实测）：
- ❌「换了 Bundle ID 就是另一个 Keychain 条目」——不成立；
- ❌「独立 userData 就把 safeStorage 隔离了」——不成立（key 在 Keychain，不在 userData）。

---

## 7. R2C 报告修订

`REMOTE_MCP_PHASE_4_2R2C_EMBED_HOST_STARTUP_RELIABILITY_REPORT.md` 共改 6 处：

| 位置 | 改动 |
|---|---|
| §0 摘要第 1 条 | 撤回「原实现 10/10 失败」，改为「差分证据由 R2C1 legacy control 提供」 |
| §2.1 尾注 | 新增 R2C1 补完说明（stop 取消入口 + `EMBED_HOST_CANCELLED`） |
| §2.2 末段 | 撤回「10/10 失败即复现」，改为接口不兼容说明 + 指向 R2C1 §4 |
| §7.4 | 「始终允许」由「可做持久化验证」改为**明确不建议**，并写出 ACL 后果 |
| §7.6（新增） | Keychain 隔离判定：命名规则、共享条目、`Bundle ID 不同 ≠ 隔离`、正确隔离路径 |
| §10 风险表 | EmbedHost 一行改为「R2C + R2C1 补完」，列出两处缺陷 |

另保留 R2C1 前一轮已写入的 §7.5（进程退出方式与环境限制：`exit 133/143` 均来自主动 `pkill`，不得当产品缺陷）。

---

## 8. 测试 / Typecheck / Lint / Build

| 命令 | 退出码 | 结果 |
|---|---|---|
| `npx vitest run tests/unit/embed-host-startup.test.ts` | **0** | **24 passed**（10 原有 + 10 生命周期 + 4 差分） |
| `npx vitest run tests/unit/embed-host.test.ts` | **0** | 8 passed（真实 listen / CSP / 403 / 404 无回归） |
| `npx tsc --noEmit -p tsconfig.node.json` | **0** | 无输出 |
| `npx tsc --noEmit -p tsconfig.web.json` | **0** | 无输出 |
| `npx electron-vite build` | **0** | `out/renderer/assets/index-GxhSSV5I.js` 2,734.23 kB |
| `npx vitest run`（全量） | **0** | **138 files / 2312 tests passed**（2312 = R2C 2298 + 14 新增） |
| Lint | **未执行（无此能力）** | `Desktop/` 下没有 eslint / biome / prettier 配置，`package.json` 也没有 `lint` 脚本；本阶段**不新增**工具链（超出允许改动范围）。如实记录，不冒充通过 |

> 全量测试的前置条件：`out/mcp/stdio.mjs` 必须是当前源码构建的产物（该文件是 12-08 10:16 重建的，源码此后未变）。若产物过期，`mcp-protocol.integration.test.ts` 会因工具数不匹配失败——这是产物问题，不是测试问题（R2C 已记录一次同源现象）。

---

## 9. 变更文件

| 文件 | 变化 |
|---|---|
| `Desktop/src/main/embed-host.ts` | `+abortPending` 取消入口、`closeServer` 幂等、`EMBED_HOST_CANCELLED`、stop 改语义 |
| `Desktop/tests/unit/embed-host-startup.test.ts` | +10 生命周期用例、+legacy control（1 个类 + 4 例）、`settleState` helper |
| `Desktop/docs/REMOTE_MCP_PHASE_4_2R2C_EMBED_HOST_STARTUP_RELIABILITY_REPORT.md` | 6 处修订（见 §7） |
| `Desktop/docs/REMOTE_MCP_PHASE_4_2R2C1_EMBED_HOST_LIFECYCLE_AUDIT_REPORT.md` | 新增（本文件） |

未改动：`credentials.ts`、`feature-visibility.ts`、Cloud 源码、Migration、Provider 配置、任何 App 产物、任何 Keychain 状态。

---

## 10. 风险状态

| 编号 | 状态 | 说明 |
|---|---|---|
| P0 | **0** | 无 |
| P1-1 | **未关闭** | WSS 真机 9 项仍 **0/9** |
| P1-2 | **未关闭** | 真实 ChatGPT/MCP 客户端 OAuth 未验收 |
| P1-3 | **未关闭** | 备份/恢复未演练 |
| P1-4 | **未关闭** | 三分法：flag 已进入测试产物 ✅ / UI 可见性 **NOT VERIFIED** / 正式版源码两 flag 仍为 `false` |
| EmbedHost 启动错误路径 | **已修复（R2C）** | listen 前 error → 原为永久 pending，现 reject；24 例回归 |
| EmbedHost stop pending | **已修复（R2C1）** | 取消错误码 `EMBED_HOST_CANCELLED`；10 例新增覆盖；差分由 legacy control 证明 |
| **Keychain 隔离** | **新增 P2-8（已记录，未修复）** | 测试 App 与正式版共用 `brewphase-desktop Safe Storage`；`Bundle ID 不同 ≠ 隔离`；在共用条目上做授权会把调试构建留在正式密钥的信任集合里 |
| P2-1 … P2-7 | 不变 | — |
| P3-4 | 不变 | `credentials.ts` 依赖 Electron 45 已弃用、46 将移除的**同步** safeStorage API（官方文档亦确认该 API 会阻塞主线程等待用户输入）。本阶段不做异步迁移 |

### 10.1 Electron 版本事实（R2D 同步）

| 项 | 值 | 依据 |
|---|---|---|
| 项目锁定版本 | `^45.2.3`，实际安装 **45.2.3** | `Desktop/package.json` + App 内 `Electron Framework` |
| 45 主版本最新稳定 | **45.6.1** | `registry.npmjs.org/electron/latest` → `45.6.1` |
| 46 状态 | **Beta**（`46.0.0-beta.1` 已发布） | npm registry 版本序列 |
| 同步 safeStorage API | 官方文档明确「deprecated … will be removed in Electron 46」 | `electronjs.org/docs/latest/api/safe-storage` |
| 本阶段动作 | **不升级、不迁移**——R2D 继续用 45.2.3 | 任务书约束 |

异步 API 迁移（`isAsyncEncryptionAvailable` / `encryptStringAsync` / `decryptStringAsync`，含旧密文兼容解密与凭据迁移测试）保留为**独立后续工程**，不与验收阶段混做。

---

## 11. 阶段闸门

| 闸门项 | 状态 |
|---|---|
| EmbedHost 启动前 error | **已修复并验证**（R2C + 本次差分） |
| stop pending 生命周期 | **有确定性测试**（10 例，含并发/幂等/迟到事件/立即重启） |
| Keychain 风险 | **已明确记录**（§5–§6，P2-8） |
| UI | **仍未验证**（本环境无法完成，需正常桌面会话 + 人工处理系统弹窗） |
| safeStorage | **仍未验证**（同上；且不建议在共用条目上做） |
| P1-1 / P1-2 / P1-3 / P1-4 | **全部未关闭** |
| WSS | **0/9** |
| Phase 4.3 | **未进入** |
| OAuth 登录 / 设备配对 | **未执行** |

---

*Phase 4.2-R2C1 完成，等待工程审核。*
