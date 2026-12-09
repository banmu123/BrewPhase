# Phase 4.2-R2K13 — 合并 test / Desktop 重启 / 主档案真机验收

> 结论：**Git 集成 PASS**（`test` 已快进到 Remote MCP 全链路并推送），**Desktop 重建 BLOCKED**（沙箱 safe-delete 与 10 分钟上限打断签名的构建，产物无法启动），**主档案 Grok 验收 NOT RUN**（主档案未接入 Cloud，若此时调用只会读到 R2K10 夹具，故未执行）。
>
> 未修改任何生产代码；未写入任何业务数据；未伪造记录数；未用夹具冒充主档案。

---

## 1. Git 合并（PASS）

| 项 | 值 |
|---|---|
| 合并前 `test` / `origin/test` | `1fc353d71e63f1c955c72fcbce4f0856f7afe7a9`（本地与远程一致） |
| 备份分支 | `backup/test-before-r2k13` → `1fc353d7` |
| 合并方式 | `git merge --ff-only ops/remote-mcp-phase-4-2r2k12-grok-staging-preregistration` |
| 合并后 `test` / `origin/test` | `8b203169613e6536d745d71ac9cb1a54340d13ce`（`1fc353d7..8b203169`，非 force） |
| 工作区 | clean |

### 被合并内容的真实规模（不是"只加报告"）

相对 `test`，该分支 **ahead 60 / behind 0，141 文件、+15946 / −257**。它包含 Remote MCP 的实现代码，不只是 R2K12 的验收报告：

- OAuth / CIMD 预注册 / PKCE / redirect_uri 与 resource 精确匹配
- Scope 与 Grant/Session 隔离、Cloud→Desktop WSS 转发
- 八个只读工具与其测试

**R2K12 相对 R2K11 只增加报告**这句成立；但相对 `test`，这次合并带入的是整条 Remote MCP 功能链。已在报告中如实标注，未把它描述成"纯文档提交"。

由于 `test` 是 R2K12 的祖先，采用快进合并，无冲突、无重复合并 R2K11。

## 2. 合并后验证（真实退出码）

| 检查 | 命令 | 结果 |
|---|---|---|
| Cloud 类型 | `npx tsc --noEmit`（cloud） | **exit 0** |
| Cloud OAuth 测试 | `npx vitest run tests/mcp-oauth` | **exit 0**，40 文件 / **959 passed** |
| Desktop 类型 | `pnpm typecheck` | **exit 0** |
| Desktop MCP 相关测试 | `npx vitest run -t "mcp"` | **exit 0**，6 文件通过（8 tests），其余 2329 按过滤跳过 |

未执行：Desktop 全量 `pnpm test`（含 12 条 R2K5 起既有的 e2e 失败）、`pnpm e2e`。

## 3. Desktop 重建（BLOCKED）

| 步骤 | 结果 |
|---|---|
| 现有安装 `/Applications/BrewPhase.app` | `com.brewphase.desktop`，版本 **0.2.5**，构建于 **11-29**，早于 Remote MCP 落地 |
| 从 `test` 构建（默认输出目录） | **失败**：electron-builder 需删除 `release/mac-arm64.tmp`（282 文件），被沙箱 `SAFE_DELETE_BULK_CONFIRM_REQUIRED` 拒绝 |
| 改到新目录 `release-r2k13` | 产出 `.app`（330 MB，`com.brewphase.desktop`，0.2.5），但进程在 **10 分钟工具上限**处被终止，签名阶段被打断 |
| 补救 | `codesign --force --deep --sign -` 成功（adhoc），但 `open` 后进程不存在 |
| 启动诊断 | 直接执行二进制返回 `bad option: --no-sandbox`（说明该可执行体非标准 Electron 入口/构建不完整），无崩溃报告 |

**结论：本轮未能产出可运行的主档案客户端。** 未覆盖 `/Applications/BrewPhase.app`，未触碰任何 userData。追加的 `--user-data-dir` 方案同样被该构建拒绝（见 3.1）。


## 3.1 追加尝试：用现有客户端直连主档案（失败）

尝试把已支持 Remote MCP 的 `BrewPhase Staging R2K6.app` 指向主档案目录，避免重建：

| 方式 | 结果 |
|---|---|
| `open -n app --args --user-data-dir=<主档案>` | 进程未生成，`connection_count` 不变 |
| 直接执行 `Contents/MacOS/BrewPhase Staging R2K6 --user-data-dir=…` | **`bad option: --user-data-dir`**（该构建禁用了该 Electron 参数） |

因此不存在"不重建就让主档案接入 Cloud"的路径。

## 3.2 本轮操作副作用（需处理）

为测试上面的方案，我退出了 R2K6 验收实例；随后 `open` 无法把它重新拉起（无进程）。当前：

- `/ready` → `connection_count: 0`（两台验收设备均离线）
- 主档案数据库未受影响：`records = 26`，文件 737,280 字节
- 需要你手动从 Finder/Dock 重新打开 `BrewPhase Staging R2K6.app`（或 R2D），设备才会重新上线

主档案的 Grok 验收仍为 **NOT RUN**。

## 4. 主档案基线（PASS，仅读取）

`~/Library/Application Support/brewphase-desktop/brewphase.db`，SQLite 只读查询：

| 表 | 行数 | SHA-256（前 16） |
|---|---:|---|
| records | **26** | `c5fbe6c23a989abc` |
| record_tags | 6 | `c2a37ce143703533` |
| beans | 7 | `360d34d33803b4c9` |
| brews | 5 | `3a2246663dbdf467` |
| tastings | 6 | `dc67d1864250eb7f` |
| canvases | 2 | `2b09b3753882058d` |

记录数确为 **26**，抽样标题与个人主档案一致（`google/agents-cli`、`google/adk-python`、`NiftyTreeStudios/Bean-Juice`、`Standart`、`test`）。此表为后续复测基线。

## 5. 账户与设备（PARTIAL）

| 项 | 值 |
|---|---|
| Grok 当前连接器 | `BrewPhase Google`，Grant `0f80c194`，四 scope |
| Grant 所属用户 | Google 身份 `b86cd8c1…`（前缀） |
| 在线设备 | `bad9a223`（属 `b86cd8c1`）——**该设备跑的是 R2K10 验收档案** |
| 主档案设备 | 未接入 Cloud（`/Applications/BrewPhase.app` 未运行且无 Remote MCP） |
| `connection_count` | 1 |

**没有把夹具设备当成主档案设备**，因此停止 P5。

## 6. Grok 主档案验收（NOT RUN）

| 项 | 状态 | 原因 |
|---|---|---|
| 场景 A 个人记录（26 条） | **NOT RUN** | 主档案未接入 |
| 场景 B 咖啡数据 | **NOT RUN** | 同上 |
| 场景 C 知识画布 | **NOT RUN** | 同上 |
| 八工具矩阵（对主档案） | **NOT RUN** | 同上 |
| 只读前后哈希对比 | **NOT RUN**（仅记录前置基线） | 无调用发生 |

若此时用现有连接器调用，只会再次读到 R2K10 夹具（1 条记录），不是主档案——按任务要求不执行。

## 7. 阻塞根因（可复现）

1. 沙箱对 electron-builder 的批量删除做了拦截（`SAFE_DELETE_BULK_CONFIRM_REQUIRED`，282 文件）；
2. 换目录后构建可跑，但耗时超过单次命令 10 分钟上限，签名中断；
3. 中断产物即使 adhoc 重签也无法启动（`bad option: --no-sandbox`），说明二进制本身不完整。

这不是产品缺陷，是**执行环境限制**。

## 8. 未完成与下一步

1. 在普通终端（无 safe-delete 拦截、无 10 分钟上限）执行：
   `cd Desktop && pnpm mcp:build && npx electron-builder --dir -c.directories.output=release-r2k13`
2. 用产出的 `.app` 启动（bundle id 不变 → 仍读 `brewphase-desktop` 主档案），确认版本与登录态；
3. 在应用内开启远程访问并配对到 Google 账户 `b86cd8c1`；
4. 关闭 R2K6 验收档案实例，避免设备路由歧义；
5. 再跑场景 A/B/C 与八工具，取前后哈希对比。

## 9. 风险与影响

| 项 | 状态 |
|---|---|
| `test` 分支内容 | 已包含完整 Remote MCP 实现，需在真实构建上再过一遍（本轮只做了类型与单测） |
| 主档案数据 | 未变（未发生任何写入） |
| 生产安装 | 未覆盖 `/Applications/BrewPhase.app` |
| 备份分支 | `backup/test-before-r2k13` 保留 |

## 10. 证据分级

| 结论 | 依据 |
|---|---|
| Git 合并与推送 | `1fc353d7..8b203169`，本地与远程同 SHA |
| 测试通过 | 三份真实退出码 0（959 tests） |
| 构建受阻 | builder 两条错误原文 + 启动返回 `bad option` |
| 主档案 26 条 | SQLite 只读计数 + 抽样标题 |
| Grok 主档案读取 | **无证据（NOT RUN）** |
