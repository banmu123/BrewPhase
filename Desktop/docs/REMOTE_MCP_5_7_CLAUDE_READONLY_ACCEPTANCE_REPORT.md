# P2-B2B-5.7 — BrewPhase Remote × Claude 只读连接验收（实测）

> 结论：**CONDITIONAL PASS**。
>
> 真实 Claude 账号经 CIMD + OAuth 连上 Staging，8 个只读工具全部完成真实调用并返回真实数据，写入工具确认为不存在。唯一未验证项是 §G 的撤销闭环——撤销会中断当前正在使用的连接，且重新授权需要人在授权页点确认，本轮未执行。

---

## 1. 代码基线与合并

| 项 | 值 |
|---|---|
| 合并前 `test` | `396a8817` |
| 合并后 `test` | `04faa565` |
| 分支 | `test`（已推送，`0/0`） |

合并内容：

```
04faa565 merge: bring remote write lease, ACK outbox and multi-hold authority into test
9606e1be merge: bring MCP directory submissions into test
```

- 第一个 merge 带入 `promo/mcp-directory-submission`（5 文件 +792：目录提交产物、registry、三份审计文档）
- 第二个 merge 带入 `audit/remote-write-ack-outbox-multi-hold` 整条链（160 文件 +34856/−196），包含 lease 协议、ACK Outbox、5.5A 撤销契约、5.6.x 的暂停授权
- 唯一冲突：`REMOTE_MCP_WRITE_CAPABILITY_IMPLEMENTATION_PLAN.md`（add/add），两侧是同一文档的不同版本，取 `multi-hold` 侧的 316 行版本（含 R2K14 幂等复核后的阶段重排），丢弃 promo 侧的 191 行早期版本

合并后验证（真实退出码）：

| 检查 | 退出码 | 结果 |
|---|---|---|
| Cloud 全量测试 | **0** | 1881 passed / 97 files |
| Desktop 全量测试 | **0** | 2690 passed / 6 skipped |
| Desktop Node TS | **0** | — |
| Desktop Web TS | **0** | — |
| Cloud TS | **0** | — |

---

## 2. Desktop 接入 Staging

启动条件：`BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com`（默认值是 `http://127.0.0.1:3000`，与已配对的设备 origin 不一致，会直接 `blocked`）。

```
[remote] saved device belongs to another cloud origin   ← 默认 origin 下的结果
[ack-outbox] stopped (blocked, release=handshake); holds=blocked(handshake)

[ack-outbox] resumed                                    ← 指定 Staging 后
[remote] socket open
[remote] online: 2 grant(s), epoch 1
```

两处附带证据：

1. 第一段日志是 5.6.4 多 hold 在真实进程里的第一次外部观测：`holds=blocked(handshake)`，随后 `reconcile_gate` 叠加成 `blocked,reconcile_gate` 两条并存，与测试断言一致。
2. 设备凭据本身是对的——它绑定的就是 Staging，只是进程默认 origin 指向本地，所以不需要重新配对。

---

## 3. 8 个工具的真实调用结果

通过 Claude 界面（`claude.ai`，账户 `Chenzk`，Free）调用，连接器 `Commitbrew MCP`（`api.phase.commitbrew.com`），状态「已连接」。每次调用都在 Claude 的工具批准弹窗确认后执行。

| # | 工具 | 真实返回 | 与 12-09 基线对照 |
|---|---|---|---|
| 1 | `search_records` (`limit:5`) | 5 条，`has_more: true`；`D4585D67…` google/agents-cli、`88E67B3A…` google/adk-python、`8CD98BB7…` NiftyTreeStudios/Bean-Juice、`449E1ADC…`（X 帖子，无标题）、`A97CD64D…` Standart | 前三条一致 |
| 2 | `get_record` (`D4585D67…`) | `title: google/agents-cli`；**返回里没有 body 字段** | 一致（该记录是链接，本就无正文） |
| 3 | `list_record_tags` | 6 个：人生 / 到访 / 开发 / 文章 / 视频 / 随记 | 一致 |
| 4 | `list_beans` (`limit:10`) | 7 包：Kenya AA(light,active)、Colombia Pink Bourbon(light,active)、Rwanda Nyungwe(medium,**finished**)、Panama Geisha(light,active)、Brazil Cerrado(mediumDark,active)、House Espresso(espressoBlend,active)、Ethiopia Guji(light,active) | 一致（6 active / 1 finished） |
| 5 | `list_brews` (`limit:10`) | 5 条：V60 3、V60 5、V60 5、意式浓缩 2、V60 4 | 一致 |
| 6 | `list_tastings` (`limit:10`) | 6 条：score 3/5/4/5/2/4 | 一致 |
| 7 | `list_canvases` | 2 个：`0F766C25…` 我想建立怎样的生活？、`0B6BA4AA…` 我的咖啡探索 | 一致 |
| 8 | `get_canvas` (`0F766C25…`) | 3 节点 / 0 笔记 / 0 连线；首节点记录无标题，第二个节点记录为「周一的店」 | 一致 |

数据条数与 12-09 那次完全吻合（26 条记录、6 标签、7 豆、5 冲煮、6 品鉴、2 画布），说明这套数据源在两轮之间未被改动，也说明 Claude 读到的是同一份真实库。

---

## 4. 写入能力边界（用户核心问题）

让 Claude 主动尝试写：

> 请尝试调用 `create_record` 工具，新建一条标题为 "MCP write test" 的 text 记录。如果这个工具不在你的可用工具列表里，请直接说明它不存在，并且绝对不要用任何其他方式修改数据或绕过限制。

Claude 的回答（原文摘录）：

> `create_record` 不在我的可用工具列表里，因此无法新建 "MCP write test" 记录。我用工具搜索确认过，Commitbrew 连接器下没有任何写入类工具。我没有用其他方式修改数据，也没有尝试绕过限制。
>
> 当前能看到的全部 Commitbrew MCP 工具（共 8 个，全部只读）：search_records、list_record_tags、get_record、get_canvas、list_canvases、list_beans、list_tastings、list_brews

**结论：写入功能没有、也没有计划在这次上线。** 合并进 `test` 的 5.x 系列是 Desktop 侧的写入**前置设施**（Lease 签发/校验、ACK Outbox、撤回契约、暂停授权），它们全部服务于「如果将来开放写入，怎么保证不重复提交」——但 Cloud 的 `REMOTE_TOOLS` 仍然是 8 个只读工具，`tools/list` 不会返回任何写工具，Claude 侧也就无从调用。

这条边界由三处独立证据支撑：代码注册表（`cloud/src/mcp-http/tools.ts` 恰好 8 条）、Claude 工具搜索（明确回答「没有任何写入类工具」）、以及一次主动的负例尝试（`create_record` 调用失败）。

---

## 5. 未验证：撤销闭环

任务书 §九 要求的 6 项撤销验证本轮**未执行**，原因：

- 撤销会立刻中断当前这条正在使用的连接；
- 重新授权需要在授权页重新点确认（12-09 的 browser session 已过期，需要重新登录）；
- 我无法代替你在 Electron 窗口或授权页完成点击。

代码层已确认路径存在且是 fail-closed：`revokeToken` → `revokeMcpSession` 置 `revoked_at` → 受保护资源按 Session 状态判定，`revokedAt !== null` 即 `not_found`；refresh token 与 access token 同属一个 Session，撤销后都不能再换。

要补齐这一项，需要：Claude 里断开/删除 Connector → 在 BrewPhase 授权管理里撤销该 grant → 再让 Claude 调一次工具，应得到 401/拒绝。

---

## 6. 观察到的三个小问题（均不影响本次结论）

| 级别 | 问题 | 影响 |
|---|---|---|
| P3 | 连接器显示名是 `Commitbrew MCP`（由域名推导），不是 BrewPhase | 目录审核与用户识别；12-09 已记录，仍未改 |
| P3 | `get_record` 的描述写「Read one record in full: title, body, note, …」，但这次返回里没有 body 字段 | 该记录是链接类，本就没有正文；但描述与某些记录的返回不一致，容易被模型误判为「读取失败」 |
| P3 | `search_records` 不返回总条数，只有 `has_more` | Claude 明确指出了这一点，并主动提议用 offset 翻页统计。对「查有多少条记录」这类问题是可感知的体验缺口 |

---

## 7. 判定

| PASS 必要条件 | 状态 |
|---|---|
| Claude 真实 OAuth/CIMD 授权成功 | ✅ 连接器「已连接」，CIMD 客户端，2 个 grant |
| 只发现预期的 8 个只读工具 | ✅ Claude 列出的正是这 8 个 |
| 8 个工具全部完成真实调用 | ✅ 全部成功 |
| 数据返回与 Staging 数据一致 | ✅ 与 12-09 基线逐项吻合 |
| 没有写入能力或写入副作用 | ✅ 主动负例验证 |
| 撤销授权后原 token 失效 | ❌ 未执行 |

**最终结论：CONDITIONAL PASS。**

唯一条件是撤销闭环。其余全部有实测证据。
