# Phase 3.4 报告 — Cloud / Desktop 并发集成测试与生命周期收敛验收

> 阶段：Phase 3.4（远程 MCP V1 多阶段审计的第 4 阶段）
> 分支：`chore/remote-mcp-v1-audit`
> 仓库：`banmu123/BrewPhase`
> 报告日期：2026-12-06

---

## 1. 本阶段基线 commit

- **基线 commit**：`e796a28deab3e09c8c7df17449bfb7f99283a318`
  （`feat(cloud): Phase 3.3 HTTP Deadline 决策冻结与预算安全加固`）
- **父提交**：`036978213ccacf26d9dd8283d9cd2b2f13abc854`
  （`feat(remote-mcp): Phase 3.2 请求取消与 Desktop 生命周期收敛`）
- 本阶段全部变更均基于该基线；提交 SHA 见第 12 节。

## 2. 修改文件清单

| 文件 | 类型 | 变更 |
| --- | --- | --- |
| `cloud/src/link/forwarder.ts` | 生产 | §四 `dispatchToolCall` 第 5 步 `nowMono()` 双采样修复（20 行 diff） |
| `cloud/tests/helpers/link-server.ts` | 测试设施 | `createLinkHarness` 增加 `nowMono` 注入选项（4 行） |
| `cloud/tests/link/link-forward.test.ts` | 测试 | §四 确定性回归测试 ×2 + 场景 #1 补强断言（131 行） |
| `cloud/tests/link/link-server.test.ts` | 测试 | 场景 #15 重启组合测试（36 行） |
| `cloud/tests/link/sync-lag.test.ts` | 测试 | 场景 #13 连接归属测试（37 行） |
| `cloud/tests/mcp-http/session-grant.test.ts` | 测试 | 场景 #14 同 Grant 双 Session 撤销测试（58 行） |
| `Desktop/docs/REMOTE_MCP_PHASE_3_0_AUDIT.md` | 文档 | Phase 3.4 状态、矩阵图例、15 行状态列、验收表更新（37 行） |
| `Desktop/docs/REMOTE_MCP_PHASE_3_4_REPORT.md` | 文档 | 本报告（新建） |

合计（不含本报告）：7 个文件，+300 / −23 行。

## 3. 生产代码修改及必要性

**唯一生产代码修改**：`cloud/src/link/forwarder.ts` — `dispatchToolCall` 第 5 步时间采样修正。

- **原缺陷**：第 5 步先调 `nowMono()` 用于 `link_request_dispatched` 日志字段，随后再次调用 `nowMono()` 传给 `requests.reserve()`。两次采样之间存在真实时间间隙，reserve 超时判定与日志/审计时间戳可能不一致；在慢调度下，reserve 可能用到比日志更晚的时间，导致超时预算被隐性侵蚀。
- **修复方式**：单次采样 `const monoNow = nowMono()`，加 `Number.isFinite` 双门校验，同一个已校验值同时用于日志字段与 `requests.reserve()`。
- **必要性**：属任务书 §四 明确授权的修正（确定性时间源一致性），且已在前段通过变异验证（恢复双采样后确定性回归测试转红）。
- **未改动**：协议 / ReqFrame / 预算 / SDK / Kill Switch / Local MCP / RFC 7009 语义 / Migration / 生产测试钩子——全部保持原样（§八 边界）。

测试设施 `cloud/tests/helpers/link-server.ts` 增加 `nowMono` 注入选项，使 §四 回归测试能以确定性时间源驱动，不触碰任何生产钩子。

## 4. 15 项矩阵逐项测试位置

四分类：**【已有完整】** / **【补断言】** / **【新增】** / **【暂无法覆盖】**（本阶段无暂无法覆盖项）。

| # | 场景 | 测试位置 | 分类 |
| --- | --- | --- | --- |
| 1 | 排队中请求被取消 | `cloud/tests/link/link-forward.test.ts`（「排队中的请求被取消」） | 【补断言】 |
| 2 | 并发 dispatch 竞争 admit 槽位 | `cloud/tests/link/dispatch-race.test.ts` | 【已有完整】 |
| 3 | 多请求并发 settle/ack | `cloud/tests/link/dispatch-race.test.ts` | 【已有完整】 |
| 4 | `nowMono()` 双采样一致性 | `cloud/tests/link/link-forward.test.ts`（§四 两个确定性回归测试） | 【已有完整】（3.1 落地后由部分转完整） |
| 5 | Grant 撤销后同步滞后窗口 | `cloud/tests/link/sync-lag.test.ts:517` + `cloud/tests/link/grant-revoke-sync.test.ts:135` | 【已有完整】 |
| 6 | Grant 撤销与请求结算竞争 | `cloud/tests/link/grant-sync.test.ts:296` + `grant-revoke-sync.test.ts:182` | 【已有完整】 |
| 7 | 同 Grant 多 Session 撤销传播 | Cloud `grant-revoke-sync.test.ts:182` + `link-server.test.ts` E 段；Desktop `remote-grant-context.test.ts:63`（两侧分别固化） | 【已有完整】 |
| 8 | 确定性屏障证明线性化 | `cloud/tests/link/dispatch-race.test.ts:249,272` | 【已有完整】 |
| 9 | 取消产生最多一条 `cancel(gateway_timeout)` | `cloud/tests/link/link-forward.test.ts:630,636` + Desktop `remote-service` | 【已有完整】 |
| 10 | settledIds 512 环形（P2-2） | `cloud/tests/link/request-registry.test.ts`（单测试完整）+ `link-forward.test.ts:683` | 【已有完整】 |
| 11 | Desktop 真实 RemoteService 集成 | `Desktop/src/.../remote-service.test.ts:388,:1406` + `link-forward.test.ts:469` | 【已有完整】 |
| 12 | Grant 同步与 consent 同步竞争 | `cloud/tests/mcp-http/grant-sync-consent.test.ts:210` | 【已有完整】 |
| 13 | 迟到响应的连接归属 | `cloud/tests/link/sync-lag.test.ts`（describe「迟到响应的连接归属（矩阵 #13）」） | 【新增】 |
| 14 | 同 Grant 撤一个 Session | `cloud/tests/mcp-http/session-grant.test.ts`（矩阵 #14 测试） | 【新增】 |
| 15 | Cloud 重启后 Grant 同步恢复 | `cloud/tests/link/link-server.test.ts`（矩阵 #15 测试，`resetDb:false`） | 【新增】 |

**新增测试理由**：

- **#13**：`handleRes` 的 `link_res_from_other_connection` 分支（`entry.connectionId !== connectionId` → warn 并忽略）在本阶段前零覆盖。真实 WSS 上该 mismatch 窗口不可稳定构造（连接顶替会先结算 entry），因此用本文件已有的 `createRig` 设施直接驱动 `forwarder.handleRes`——被替换的是构造时机，不是被测逻辑。
- **#14**：任务书指定的组合场景（「这是需要重点补齐的组合场景」）——同一 Grant 下 S1 被 RFC 7009 撤销、S2 不受影响且仍可派发，横跨 HTTP 撤销端点、Session 行、Grant epoch、Link 派发四层。
- **#15**：任务书要求「如当前测试设施不能真正重启 Cloud 进程，必须明确说明」——本阶段以 `createLinkHarness({resetDb:false})` 构造重启语义（同一 PG 库、新 LinkServer 实例、连接归零、快照与 `grant_epoch` 从库续读），非 OS 进程级重启；该限制在此明确声明。

**§六 确认**：Phase 3.2 P2-2 settledIds 512 环形测试完好且无重复（`request-registry.test.ts` 单测试完整覆盖入环、覆盖、顺序）。

## 5. 每项七维断言结论

七维：①初始状态 ②并发操作顺序 ③Cloud 终态 ④Desktop 终态 ⑤DB 终态 ⑥错误码 ⑦帧许可。N/A 均注明原因。

| # | ①初始状态 | ②并发顺序 | ③Cloud 终态 | ④Desktop 终态 | ⑤DB 终态 | ⑥错误码 | ⑦帧许可 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ✅ 三层计数归零 | ✅ 取消先于 settle | ✅ counts 全零 | N/A：取消语义在 Cloud 侧终结，Desktop 不参与该窗口 | N/A：请求不落业务 DB | ✅ DEVICE_OFFLINE | ✅ 断言 `cancel` 帧 0 条 + 槽位复用（本阶段补强） |
| 2 | ✅ 槽位满 | ✅ 屏障证明竞争序 | ✅ admit 恰一个 | N/A：纯 Cloud 侧竞争 | N/A | ✅ rejected 路径 | ✅ 帧序断言 |
| 3 | ✅ 多 pending | ✅ settle/ack 交错 | ✅ 计数归零 | N/A | N/A | ✅ | ✅ |
| 4 | ✅ 确定性时间源 | ✅ 单次采样贯穿 | ✅ reserve 用值==日志值 | N/A | N/A | N/A：无错误路径 | N/A：不涉帧 |
| 5 | ✅ 滞后窗口构造 | ✅ 撤销与派发交错 | ✅ 拒绝新派发 | N/A | ✅ grant revoked_at | ✅ grant 撤销错误码 | ✅ grant_update 帧断言 |
| 6 | ✅ | ✅ 竞争屏障 | ✅ 终态一致 | N/A | ✅ | ✅ | ✅ |
| 7 | ✅ 同 Grant 双 Session | ✅ 撤销传播序 | ✅ epoch/快照正确 | ✅ remote-grant-context 断言 Desktop 侧上下文剔除 | ✅ sid revoked_at 分别断言 | ✅ 401 | ✅ |
| 8 | ✅ | ✅ 屏障证明线性化点 | ✅ | N/A | N/A | N/A | ✅ |
| 9 | ✅ | ✅ 取消与超时竞争 | ✅ 至多一条 cancel | ✅ remote-service 断言 | N/A | ✅ gateway_timeout | ✅ cancel 帧计数 ≤1 |
| 10 | ✅ 512 环形 | ✅ 入环/覆盖序 | ✅ 环内容断言 | N/A | N/A | N/A | N/A |
| 11 | ✅ 真实 RemoteService | ✅ | ✅ | ✅ 集成终态断言 | N/A | ✅ | ✅ |
| 12 | ✅ | ✅ Grant/consent 同步竞争 | ✅ | N/A | ✅ | ✅ | ✅ |
| 13 | ✅ 旧 conn 已建立、新 conn reserve 成功 | ✅ 旧 conn 的 res 先到 | ✅ warn `link_res_from_other_connection`、entry 仍 `sent`、syncLag 不误标、无 grant_update；新 conn res 后 settle、计数归零 | N/A：Link 层行为 | N/A：不落业务 DB | N/A：非错误，warn 忽略 | ✅ 断言 grant_update 0 条 |
| 14 | ✅ 同 grant 两 session 同基线 | ✅ 撤 S1 后 S2 派发 | ✅ discover(S2)=200、tools/call 200、link calls +1 | N/A：HTTP 层 | ✅ sid1.revoked_at 非空 / sid2 null / grant null / epoch 不变 | ✅ S1=401 | ✅ |
| 15 | ✅ 撤销+epoch=6 后重启 | ✅ 重启后重连序 | ✅ 快照仅 alive、epoch=6、connectionCount 0→1 | N/A | ✅ 从库续读 | N/A：无错误 | ✅ handshake 帧字段断言 |

## 6. PostgreSQL 与 WSS 测试环境说明

- **PostgreSQL**：真库，本机 `localhost:54329`（容器 `brewphase-pg-test`），测试库 `brewphase_test`。Cloud 测试通过 `cloud/vitest.config.ts` 的 `globalSetup` 自动建表/重置。
- **WSS**：Link Server 在测试内以真实 `ws` 服务启动（ephemeral 端口），`OnlineDevice` 作为真实 WS 客户端收发帧；HTTP 侧经真实 Fastify 端口。#13 因 mismatch 窗口在真 WSS 上不可稳定构造，改用 `createRig` 直驱 `handleRes`（理由见第 4 节）。
- **运行纪律**：`fileParallelism: false` — vitest 必须从 `cloud/` 目录执行；从仓库根跑会并行共享 PG 导致 authorize 400 连环失败（本阶段已踩坑并纠正）。
- **Desktop**：vitest 单元测试 + Playwright E2E（`pnpm e2e`，globalSetup 自动重建 ChromeExtension dist）。

## 7. Cloud 全量测试结果

- **定向（8 文件）**：131/131 通过
  - dispatch-race 7、grant-sync 24、sync-lag 10、grant-race 4、session-lifecycle 12、link-forward 41、request-registry 24、forwarding 9
- **全量**：**89 文件 / 1802 测试全部通过**（286.5s，exit 0）— 最终代码态（含全部新增测试与探针还原后）重跑。
- Skip/Flaky：0；无环境失败隐瞒。

## 8. Desktop 全量测试结果

- **定向（4 文件）**：145/145 通过
  - remote-service、remote-cache-and-state、remote-grant-context、remote-admission
- **全量**：**137 文件 / 2259 passed / 29 skipped**（386.8s）
  - 29 个 skip 全为平台条件跳过（isWindows symlink/git、Native Host 二进制缺失、MCP bridge 仅 darwin/linux），经 grep 证实与 Remote MCP 无关。
- **E2E**：`pnpm e2e tests/e2e/remote-safety-panel.e2e.spec.ts` → **2 passed**（15.3s）：
  - 「安全面板：入口隐藏时，已开启的远程访问仍能从 UI 找到并关闭」
  - 「安全面板：从未开启时不渲染」

## 9. Typecheck / Lint 结果

| 项 | 结果 |
| --- | --- |
| Cloud `pnpm typecheck` | ✅ 通过 |
| Cloud `pnpm lint` | ✅ 通过 |
| Desktop `pnpm typecheck` | ✅ 通过 |

## 10. 剩余风险

1. **#15 非 OS 进程级重启**：`resetDb:false` 模拟重启（新 LinkServer 实例 + 同库），不覆盖 Electron/Node 进程崩溃恢复的内存态差异。属测试设施固有限制，已明确声明。
2. **#13 为 rig 构造**：mismatch 分支未经真实并发连接顶替路径驱动；真实路径的等价性由「连接顶替先结算 entry」的实现事实保证，但无端到端帧级复现。
3. **平台条件 skip 29 项**：Windows 上无法执行 symlink/git/Native Host/darwin-bridge 相关用例，属环境限制，非本阶段引入。
4. **E2E 覆盖面**：remote-safety-panel 2 例通过，但未覆盖全部 15 场景的 UI 端（任务书仅要求「存在现成 remote-safety-panel E2E 则执行」）。

## 11. 未解决问题及是否阻断 V1

- **未解决问题**：无新增未解决问题。
- **已知历史项**（承接前序阶段，非本阶段引入）：
  - `safeStorage.isEncryptionAvailable` 弃用警告 — 不阻断 V1。
  - 画布名称点击卡死（诊断打点已埋，无现场） — 与 Remote MCP 无关，不阻断 V1。
- **是否阻断 V1**：**否**。15/15 场景落地（12 已有完整 + 1 补断言 + 3 新增，暂无法覆盖 0），两端全量绿，typecheck/lint 绿，E2E 绿。

## 12. Git diff 摘要与提交 SHA

- **基线**：`e796a28deab3e09c8c7df17449bfb7f99283a318`
- **本阶段 diff 摘要**（不含本报告）：7 个文件，+300 / −23
  - `cloud/src/link/forwarder.ts` +20/−（§4 nowMono 修复）
  - `cloud/tests/helpers/link-server.ts` +4
  - `cloud/tests/link/link-forward.test.ts` +131
  - `cloud/tests/link/link-server.test.ts` +36
  - `cloud/tests/link/sync-lag.test.ts` +37
  - `cloud/tests/mcp-http/session-grant.test.ts` +58
  - `Desktop/docs/REMOTE_MCP_PHASE_3_0_AUDIT.md` +37/−23
- **提交 SHA**：见 git 记录（本阶段独立 commit，提交后以 `git rev-parse HEAD` 为准；分支 `chore/remote-mcp-v1-audit`，HEAD 与 origin 同步）。

---

*Phase 3.4 完成。按任务书要求，本阶段结束后停止——不开始 Phase 4、不公开发布、不合并 main。*
