# Phase 4.2-R2G — safeStorage 合成数据加解密与重启持久化验收

> 性质：**安全存储验收 + 只读审计**。未登录任何 Provider、未请求 `/oauth/authorize`、未创建用户/设备/Grant、未启用 Remote Access、未建立 WSS 连接、未读写正式版 `credentials.json`、未访问正式版 Keychain 条目、未使用任何真实 Token/密钥/业务数据、未使用 Electron 46、未关闭 TLS / 沙箱 / hardened runtime、未使用 `--no-sandbox`、未选择「始终允许」。
>
> 一句话结论：三项测量全部 PASS，可以声明 **`R2D SAFE STORAGE SYNTHETIC PERSISTENCE: PASS`**。但要说清边界：这证明的是「同一 DR 身份、Electron 45.2.3、独立 userData 下，safeStorage 的可用性 / 往返 / 跨进程持久化真实成立」，**不等同于**正式版凭据文件或 OAuth Token 的业务集成本身已被验证。

---

## 1. Git

| 项 | 值 |
|---|---|
| 仓库 | `banmu123/BrewPhase` |
| 基线 SHA | `55e4f8e23831400e45a1da29acae669b630b0989` |
| 基线分支 | `ops/remote-mcp-phase-4-2r2f-real-macos-gui-acceptance` |
| 本阶段分支 | `ops/remote-mcp-phase-4-2r2g-safestorage-persistence` |
| 从基线创建 | 是（`git checkout -b … 55e4f8e2`） |
| 变更范围 | 仅 `Desktop/docs/`（本报告 + R2D / R2F 交叉引用修订） |
| 源码改动 | **无**（`credentials.ts` / `device-identity.ts` / `feature-visibility.ts` / Cloud / Migration 全部未动） |
| 合并 main / force push | **无** |

## 2. 测试 App 身份

探针是一个**独立的最小 Electron App**（仓库外 `/tmp/r2g-probe`，测试后已删除），不加载 BrewPhase renderer、不创建 BrowserWindow、不访问网络。它与 R2D 构建**不是同一个二进制**，但**刻意共享同一套身份**——这正是本测试要验证的东西。

| 项 | 值 | 来源 |
|---|---|---|
| `app.getName()` | **`BrewPhase Staging R2D`** | **运行时实测**（两个进程的日志各打印一次） |
| `app.getVersion()` | `0.2.5` | 运行时实测 |
| Bundle ID | `com.brewphase.desktop.staging-r2d` | `Info.plist` 实测 |
| Team ID | `TGA82PM3DZ` | `codesign -dv` 实测 |
| 签名 | `Developer ID Application: Zhenkang Chen (TGA82PM3DZ)`，`flags=0x10000(runtime)` | `codesign -dv` 实测 |
| `codesign --verify --deep --strict` | exit 0（`valid on disk` / `satisfies its Designated Requirement`） | 实测 |
| Electron | **45.2.3** | 运行时 `process.versions.electron` + Framework `Info.plist` 两处一致 |
| platform / arch | `darwin` / `arm64` | 运行时实测 |
| Keychain Service / Account | `BrewPhase Staging R2D Safe Storage` / `BrewPhase Staging R2D Key` | 条目元数据实测（同 R2F） |

### 2.1 Designated Requirement 与 R2D 逐字节一致

R2D 与 R2G 两个 App 执行同一命令 `codesign -d -r -`，输出（各 262 字节）经 `diff` 比对**完全一致**：

```
designated => identifier "com.brewphase.desktop.staging-r2d" and anchor apple generic
  and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */
  and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */
  and certificate leaf[subject.OU] = TGA82PM3DZ
```

不是「证书显示名称相同」这种间接判断，而是**实际 requirement 字符串逐字节相等**。因此 Keychain 侧把两者认作同一身份——两个进程全程**没有出现任何钥匙串授权对话框**，这一行为结果与 DR 判定一致。

### 2.2 构建过程中的一个真实障碍（如实记录）

`electron-builder` 两次都在 `signing file=… identityName=Developer ID Application: …` 这一步停止推进：前台运行时被环境以 SIGTERM（退出码 143）终止，后台运行时挂起超过 7 分钟且 `dist` 内产物仍是原始 `Electron` 标识（未签名）。

排除法确认与密钥/证书无关：同一 identity 直接对一个小 bundle 签名 **0.71 s 成功**，对最终 App 手工签名 **3.48 s 成功**。

处理方式：electron-builder 已经把 bundle 结构、`Info.plist`、重命名后的 helper 与 `app.asar` 全部准备好，仅差签名；于是改用 `codesign` 手工完成：

```bash
codesign --force --deep --sign "Developer ID Application: Zhenkang Chen (TGA82PM3DZ)" \
  --options runtime --timestamp --entitlements /tmp/r2g-probe/entitlements.plist "<app>"
```

entitlements 只含 Electron 运行必需的 `allow-jit` / `allow-unsigned-executable-memory` / `disable-library-validation`。签名后 `codesign --verify --deep --strict` exit 0、DR 与 R2D 一致——**产物有效性由 codesign 自身验证**，不是靠「构建脚本返回成功」推断。

### 2.3 探针 App 指纹（删除前记录）

| 文件 | SHA256 | 大小 |
|---|---|---|
| `Contents/MacOS/BrewPhase Staging R2D` | `09e7c2c3ab0dea865cdfed3da3721e96c57ff25da3535db07d87a342d5624465` | 53,024 B |
| `Contents/Resources/app.asar` | `b9a521db586a4e1d6df7aedea548d3fd62270c87eff59e17d80302c2a9dc0327` | 5,325 B |
| `Contents/Info.plist` | `714f77023a80e50f8498d07d28ffa32a2596f8282716f6d2426c5ae03a3f7698` | 3,876 B |

整个 App 259 MB（Electron 运行时占绝大部分），测试后已删除。

## 3. 三项测试：分别记录，不互相代替

| 项 | 判定 | 证据 |
|---|---|---|
| **safeStorage 可用性** | **PASS** | 两个进程均 `isEncryptionAvailable=true` |
| **同进程加解密往返** | **PASS** | `sameProcessRoundtrip=PASS`（加密后立即解密，与固定 DUMMY 严格比较） |
| **跨进程重启持久化** | **PASS** | 进程一写密文 → 进程完全退出 → **进程二**重新读取并解密成功（`restartDecrypt=PASS`） |

### 3.1 进程一（Write）

```
[R2G] mode=write
[R2G] appName=BrewPhase Staging R2D
[R2G] appVersion=0.2.5
[R2G] electron=45.2.3
[R2G] platform=darwin
[R2G] arch=arm64
[R2G] resourcesPath=/private/tmp/r2g-probe/dist/mac-arm64/BrewPhase Staging R2D.app/Contents/Resources
[R2G] userData=/Users/banmu/Library/Application Support/BrewPhase-staging-4.2r2g
[R2G] pid=762 ppid=1
[R2G] isEncryptionAvailable=true
[R2G] encryptedBytes=51
[R2G] sameProcessRoundtrip=PASS
[R2G] persistedCiphertext=WRITTEN bytes=51 mode=600
[R2G] mode=write RESULT=PASS
[R2G] exitCode=0
```

### 3.2 进程二（Read）

```
[R2G] mode=read
[R2G] appName=BrewPhase Staging R2D
[R2G] appVersion=0.2.5
[R2G] electron=45.2.3
[R2G] platform=darwin
[R2G] arch=arm64
[R2G] userData=/Users/banmu/Library/Application Support/BrewPhase-staging-4.2r2g
[R2G] pid=867 ppid=1
[R2G] isEncryptionAvailable=true
[R2G] persistedCiphertext=FOUND bytes=51 mode=600
[R2G] restartDecrypt=PASS
[R2G] mode=read RESULT=PASS
[R2G] exitCode=0
```

两个日志文件归档在仓库外：`~/Desktop/BrewPhase-R2G-evidence/`（`r2g-write.log` / `r2g-read.log` / `DR-r2d.txt` / `DR-r2g.txt`）。日志中**没有** DUMMY 明文，**没有**密文内容，只有字节数与布尔结果。

## 4. 运行环境

| 项 | 证据 |
|---|---|
| 启动途径 | 临时包装 App（`export` 环境变量 → `unset ELECTRON_RUN_AS_NODE` → `exec` 探针二进制）+ `open -n`，交给 LaunchServices / launchd |
| 是否落在 Aqua 会话 | **是**：两个进程均 `ppid=1`（父进程为 launchd，不是 agent shell） |
| 是否两个不同进程 | **是**：`pid=762` 与 `pid=867`，且进程一确认已退出后才启动进程二 |
| userData | `/Users/banmu/Library/Application Support/BrewPhase-staging-4.2r2g`（独立目录，非 R2D / R2B / R2C profile，非正式版） |
| 目录权限 | `drwx------`（0700） |
| 密文文件权限 | `-rw-------`（0600），51 B，临时文件 + `rename` 原子写入 |
| 退出结果 | 两个进程均 `exitCode=0` 且自行退出（非被 kill），日志末行为 `RESULT=PASS` |
| 是否使用 CDP | **否**（本阶段完全不需要调试端口，未开启） |
| 是否使用 `--no-sandbox` | **否** |

`ppid=1` 这一点值得强调：R2F 已定位「agent shell fork 的 Electron 会 GPU FATAL」，本阶段沿用同一 launchd 方案，两个进程都干净启动、无 GPU 报错、无窗口、无残留。

## 5. 隔离与副作用

| 项 | 结果 |
|---|---|
| 正式版 `brewphase.db` SHA256 | `a60a9a6af229a570cdd9ded962e12f1ebf7df7d2cbbdc1e0b704472231a4108f` — 与 R2F 阶段**完全相同** |
| 正式版目录 / DB mtime | `Dec 1 10:20:24` 未变 |
| 正式版目录近 12 分钟变更文件 | **无** |
| 正式版 App 是否被启动 | **未启动** |
| 正式版 Keychain 条目 | **未查询、未授权、未修改** |
| Keychain 条目是否被重建 | **否**：`cdat` / `mdat` 仍为 `20261208035202Z`，与 R2F 记录一致 → 用的是同一条既有条目，不是新建 |
| 测试 profile 是否含 `account/` | **不含**（ABSENT） |
| 测试 profile 是否含 `credentials.json` | **不含** |
| 是否产生任何正式版数据副作用 | **无** |
| R2D 历史验收产物 | **保留**（331 MB，未删除） |
| R2D Keychain 条目 | **保留**，未删除、未改 ACL |

## 6. 清理

| 对象 | 处理 |
|---|---|
| `safe-storage-probe/payload.bin`（合成密文） | **已删除**，目录一并移除 |
| 临时包装启动器 `/tmp/r2g-launchers`（write / read 两个） | **已删除** |
| 临时探针工程与构建产物 `/tmp/r2g-probe`（含 dist、entitlements） | **已删除** |
| 脱敏日志 | 保留在测试 profile 与 `~/Desktop/BrewPhase-R2G-evidence/`，**未入库** |
| R2D 历史产物 / Keychain 条目 | **未删除** |

## 7. 风险状态

| 编号 | 状态 | 说明 |
|---|---|---|
| **P2-8 Keychain 隔离** | **保持已关闭，且不扩大** | R2F 已实测 appName / Service / Account 与正式版不同；R2G 进一步证明该条目被同 DR 的另一构建复用（`cdat`/`mdat` 未变），隔离结论只在 R2D 身份范围内成立，不外推到正式版其它身份 |
| **P3-5 Agent GUI / GPU** | **保持已解除** | R2G 两个进程均 `ppid=1`、无 GPU 报错，方案可复用 |
| **P3-4 同步 safeStorage API** | **仍然保留** | `credentials.ts` 仍用 Electron 45 已弃用、46 将移除的**同步** API。本阶段在 45.2.3 上验证通过，**不构成**未来兼容性已解决的依据；异步迁移是独立工程，需含旧密文兼容解密与凭据迁移测试 |
| **P1-1 WSS 九项** | **未关闭** | 仍 0/9，本阶段未建立任何 WSS 连接 |
| **P1-2 ChatGPT OAuth / MCP 客户端** | **未关闭** | 未登录、未请求 `/oauth/authorize` |
| **P1-3 备份与恢复** | **未关闭** | 未演练 |
| **P1-4 Feature UI** | **未关闭** | 测试构建 UI 已 PASS，但正式版源码两 flag 仍 `false`；账号 / Provider 回调 / 设备配对仍未完成 |
| **Phase 4.3** | **继续冻结** | 未进入 |

## 8. 结论与边界

三项门槛全部满足：

```text
SAFE_STORAGE_AVAILABLE      = PASS   (isEncryptionAvailable=true，两进程一致)
SAME_PROCESS_ROUNDTRIP      = PASS   (encrypt → decrypt → 严格等于 DUMMY)
RESTART_PERSISTENCE         = PASS   (进程一写、退出；进程二读并解密成功)
```

因此允许声明：

```text
R2D SAFE STORAGE SYNTHETIC PERSISTENCE: PASS
```

**这个 PASS 覆盖什么**：在同一 macOS 用户、同一 appName / Bundle ID / Team / **实际 DR 逐字节一致**、同一条 Keychain 条目下，Electron 45.2.3 的 `safeStorage` 能可用、能往返、且密文在**跨进程重启**后仍可解密。

**这个 PASS 不覆盖什么**：

1. 正式版 `credentials.json` 的读写路径（本阶段未碰，且 `account/` 全程不存在）；
2. 真实 OAuth Token / Device Token / Session 的存取与刷新；
3. Electron 46 移除同步 API 后的行为（P3-4 独立工程）；
4. `device-identity.ts` 的私钥存储路径（本阶段只测 `safeStorage` 通用能力）。

## 9. 复现步骤

临时工程已按要求删除。复现时按下列顺序重建（全部在仓库外，勿入库）：

1. 建最小工程：`package.json` 的 `name = brewphase-desktop-staging-r2d`、`productName = BrewPhase Staging R2D`、`version = 0.2.5`、`main = main.js`；`main.js` 只做「打印运行时身份 → `isEncryptionAvailable()` → `encryptString` → 立即 `decryptString` 比较 → `mkdir 0700` + 写 `0600` 密文（tmp + rename）」，`app.exit(code)` 收尾。
2. 打包：electron-builder 指定 `appId=com.brewphase.desktop.staging-r2d`、`productName=BrewPhase Staging R2D`、`electronVersion=45.2.3`、`--mac --dir`、`publish` 不指向正式 Release。
3. 若 electron-builder 停在 signing，按 §2.2 用 `codesign --force --deep --options runtime --timestamp --entitlements` 手工签，然后 `codesign -d -r -` 与 R2D 的 DR 做 `diff`，**不一致就停止**。
4. 两个包装 App 分别 `export BREWPHASE_R2G_MODE=write|read` + `BREWPHASE_R2G_USER_DATA=…-4.2r2g` → `exec` 探针二进制；`open -n` 启动。
5. 确认进程一 `RESULT=PASS` 且**进程已退出**后，再启动进程二；确认 `restartDecrypt=PASS`。
6. 结束后删除 `safe-storage-probe/`、包装 App 与探针工程；核对正式版 DB SHA256 未变。
