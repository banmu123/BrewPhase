# P2-B2B-5.1A — Test-only Transaction Crash Barriers

**终态：`P2-B2B-5.1A PARTIAL`**

| 项 | 值 |
|---|---|
| 原工作区 | `/tmp/bp-audit`（HEAD `396a8817`，93 项，**未修改**） |
| 测试副本 | `/tmp/bp-crash-barrier-test`（已按 §13 删除） |
| 分支 | `audit/remote-mcp-write-idempotency`（零 commit / 零 push） |
| Production | 未部署、未改配置、Write 关闭 |

**为什么是 PARTIAL**：场景 A（approved 已持久化、事务未开始）与场景 B（业务 INSERT 已执行、未 COMMIT）都用**真实事务内 SIGKILL** 打到了并验证了回滚；场景 C（succeeded 已写入、未 COMMIT）因为屏障实现缺陷**没打到**——屏障对每个确认都无条件触发，C 的确认必须先熬过前两个屏障各 30 秒的忙等，我的观察窗口内没走到 `before_commit`。这是测试工具的缺陷，不是产品结论，如实记 NOT RUN。

---

## 1. 原工作区 SHA / Git 状态（开工与收工一致）

```text
开工：HEAD 396a8817  93 项  write-operation-runner.ts sha256=f0177988dcd731fe…
收工：HEAD 396a8817  93 项  write-operation-runner.ts sha256=f0177988dcd731fe…
```

原工作区**零修改**：没有新增屏障代码、没有新增文件、没有删除任何历史报告。

---

## 2. 测试副本来源与文件清单

```text
$ rsync -a --exclude node_modules --exclude out --exclude .git --exclude '*.log' \
        /tmp/bp-audit/Desktop/ /tmp/bp-crash-barrier-test/Desktop/
$ cp -Rl /tmp/bp-audit/Desktop/node_modules /tmp/bp-crash-barrier-test/Desktop/node_modules
```

- 源码是**独立副本**（真拷贝，不是链接），所以修改不会回写到原工作区；
- 依赖目录用**硬链接**复制（只读使用、不修改依赖），避免数 GB 拷贝；副本大小 647 MB；
- 未复制 `.git`、`out`、`.log`、userData、任何 SQLite 或凭证文件。

副本内新增/修改的三个文件：

| 文件 | 作用 |
|---|---|
| `src/main/dev/crash-barrier.ts` | 屏障实现（写命中标记 + 同步忙等 30s） |
| `src/main/dev/crash-barrier.d.ts` | `declare const __CRASH_BARRIER__: boolean` |
| `src/main/application/mcp-tools/write-operation-runner.ts` | 三个 `if (__CRASH_BARRIER__) crashBarrier('…')` 调用点 |
| `electron.vite.config.ts` | `define: { __CRASH_BARRIER__: <编译期常量> }` |

---

## 3. 真实事务调用链（复核结论）

```text
confirm()
  → approveProposal()           事务②：pending → approved（提交）
  → execute()
      → runClaimedWriteOperation()
          [barrier: before_begin_immediate]
          → BEGIN IMMEDIATE
              claimForExecution      approved → executing
              execute(scoped)        ← Application Service / INSERT
          [barrier: after_business_write]
              markSucceeded          executing → succeeded
          [barrier: before_commit]
          → COMMIT
  → 返回 decision → IPC → renderer
```

- `executing`、业务行、`succeeded` **同一事务**：三个屏障点都在这一个事务的函数体里，`COMMIT` 由 `db.transaction` 在回调正常返回后发出；
- 事务内无 `await`、无跨进程 IO，除 SQLite 外没有可观察的外部副作用；
- 未提交数据对其它连接不可见（WAL 下读者看不到未提交帧）——场景 B 崩溃后另开连接读到的是回滚后的状态。

---

## 4. Crash Barrier 设计

```ts
export function crashBarrier(id: string): void {
  mkdirSync(DIR, { recursive: true })
  writeFileSync(`${DIR}/${id}.hit`, JSON.stringify({ id, pid: process.pid, at: Date.now() }))
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {}      // 同步忙等，钉住事务线程
}
```

- 唯一 ID 区分位置；写 `{id, pid, at}` 供外部观察；
- 同步忙等，**不 COMMIT、不 ROLLBACK、不改 SQL 顺序**；
- 30s 超时是为了不让测试永久挂死（超时后继续，等于没命中）。

**已发现的缺陷（导致 C 未命中）**：屏障不按 ID 选择性触发。测试构建里三个点都会命中，所以想打 `before_commit` 的那次确认，会先被 `before_begin_immediate` 和 `after_business_write` 各拦 30 秒。修法是在 `crashBarrier` 里比对 `BREWPHASE_BARRIER_ID`（运行期选点、编译期决定存在与否），本轮没有回头改。

---

## 5. 测试构建与正式构建差异

| | 测试构建 | 正式构建 |
|---|---|---|
| 命令 | `BREWPHASE_CRASH_BARRIER=1 npx electron-vite build` | `npx electron-vite build` |
| `__CRASH_BARRIER__` | `true` | `false` |
| 产物位置 | `out-test/` | `out-prod/` |
| 屏障符号 | 存在（`grep before_commit` 命中） | **不存在**（grep 三个符号全空） |

隔离是**编译期**的：常量由 Vite `define` 内联，生产包里没有运行期开关，普通环境变量改不了已构建的产物。

---

## 6. Production 不包含屏障的证据

```text
$ grep -rl "crashBarrier|before_commit|bp51a-barrier" out-prod/main/
（空）

$ grep -rl "crashBarrier|__CRASH_BARRIER__|bp51a-barrier" /tmp/bp-audit/Desktop/src
（空）
```

原工作区源码与正式构建产物都不含屏障符号。

---

## 7. 场景 A：确认后、事务开始前 SIGKILL

```text
提案 e559e937…  → pending
UI「允许写入」  → 复核态
UI「确认写入」  → 命中 before_begin_immediate（pid 41853）
SIGKILL        → kill -0 返回非零
```

崩溃后（事务从未开始）：

```text
integrity=ok  records=0  proposals=1
e559e937  status=approved  entity_id=null
WAL/SHM 均在
```

**这是 5.1 里 NOT RUN 的那个持久化状态**：`approved` 已提交、业务事务尚未开始。重启（**正式构建**）后：

```text
e559e937 → expired
get_write_status → expired / may_have_committed=false / retryable=true
records=0  UI 无卡片
```

---

## 8. 场景 B：业务 SQL 执行后、COMMIT 前 SIGKILL

```text
提案 c8883b1b…  → pending → 两步确认
命中 after_business_write（INSERT 已执行，markSucceeded 尚未执行；pid 43555）
SIGKILL
```

崩溃后：

```text
integrity=ok  records=1（仍是此前那条 P2B2B51A-B，未新增）
c8883b1b  status=approved  entity_id=null      ← executing 与 INSERT 一起回滚
titles=['P2B2B51A-B']
WAL/SHM 均在
```

重启（正式构建）后：`c8883b1b → expired`，records 仍为 1，`get_write_status` 返回 `expired / may_have_committed=false`。

**证明点**：这条 SQL 确实在事务内执行过（屏障位于 `execute(scoped)` 返回之后），崩溃后既没有记录也没有 `executing`/`succeeded`——SQLite 原子回滚。

---

## 9. 场景 C：succeeded 已写入、COMMIT 前 SIGKILL

**NOT RUN**。原因见 §4：屏障不按 ID 选点，打完 `before_begin_immediate` 与 `after_business_write` 各需 30 秒超时，我的观察窗口（30s）内没等到 `before_commit`；期间提案停在 `approved`，随后被下一次重启恢复为 `expired`。

没有用「等更久」硬凑，也没有用「手工 UPDATE succeeded」伪造——那正是任务书禁止的。

---

## 10. 场景 D：外部写锁竞争

标注为 `PRE_TRANSACTION_LOCK_CONTENTION`（沿用 5.1 的结论与命名）：外部进程持有写事务时，Desktop 卡在**第一次写（approveProposal）**，不是业务事务内。本轮未重复执行，引用 5.1 证据。

---

## 11. 场景 E：COMMIT 后响应丢失

沿用 5.1 的真实进程证据（提交后约 30ms SIGKILL，records=1、`succeeded`、entity_id 一致、重启不重复、不重放）。**本轮未重新执行**，不写成本轮结果。

---

## 12. SQLite 完整性

| 场景 | `integrity_check` | `user_version` |
|---|---|---|
| A 崩溃后 | ok | 24 |
| A 重启后 | ok | 24 |
| B 崩溃后 | ok | 24 |
| B 重启后 | ok | 24 |

---

## 13. WAL / SHM 恢复

两次崩溃后都观察到 `brewphase.db` + `-shm` + `-wal` 三件套；另开只读连接读取时，SQLite 自动回滚未提交事务，读到的就是回滚后的状态。

**没有**在 WAL 有内容时对 `.db` 单独算哈希；本轮结束时直接删除了整个测试 userData（一次性数据），因此没有做最终 checkpoint 摘要——不使用摘要作为证据。

---

## 14. Proposal 恢复状态与 `entity_id`

```text
e559e937  approved → expired   entity_id=null   ← A（事务未开始）
c8883b1b  approved → expired   entity_id=null   ← B（INSERT 后回滚）
497e9a14  succeeded            entity_id=c17cc1e2…  ← 首次 B 尝试（未命中屏障，正常提交；见 §18）
```

---

## 15. 无自动重放证据

- 两次崩溃重启后，没有新的 MCP tools/call（Cloud 日志无新增）；
- A/B 的提案都变成 `expired`，从未被执行；
- records 计数在 B 崩溃前后都是 1，重启后仍是 1；
- 没有任何「重启即重放」路径被触发。

---

## 16. 清理结果

```text
网关 3001 closed   PG 54330 closed   CDP 9497 closed
运行中 brewphase-* 容器 = 0（本轮 staging 库已删除）
/tmp/bp51a、/tmp/bp51a-fixture、/tmp/bp51a-barrier、/tmp/bp-crash-barrier-test 已删除
一次性 staging.env（600）已删除
```

历史遗留容器（3 天前 / 5 天前）未触碰。

---

## 17. 原工作区未修改证据

```text
git HEAD 396a8817（与开工一致）
git status --porcelain | wc -l → 93（与开工一致）
write-operation-runner.ts sha256 前 24 位：f0177988dcd731fe…（与开工一致）
grep crashBarrier / __CRASH_BARRIER__ / bp51a-barrier 于 Desktop/src → 空
```

---

## 18. FAIL / BLOCKED / NOT RUN

| 验收项 | 状态 | 说明 |
|---|---|---|
| APPROVED BEFORE TRANSACTION CRASH | ✅ VERIFIED | A：`approved` 持久化、records=0、重启 expired |
| BUSINESS SQL BEFORE COMMIT SIGKILL | ✅ VERIFIED | B：INSERT 已执行、回滚彻底、无部分写入 |
| SUCCEEDED UPDATE BEFORE COMMIT SIGKILL | ❌ NOT RUN | 屏障未按 ID 选点，窗口内未到达（§4/§9） |
| SQLITE ATOMIC ROLLBACK | ✅ VERIFIED | 两次事务内崩溃后 records/状态一起回滚 |
| NO PARTIAL BUSINESS WRITE | ✅ VERIFIED | B 崩溃后 titles 未增加 |
| NO AUTOMATIC REPLAY | ✅ VERIFIED | 见 §15 |
| POST-COMMIT RESPONSE LOSS REGRESSION | 引用 5.1 | 本轮未重跑 |
| SQLITE INTEGRITY | ✅ PASS | 四次检查均 ok |
| PRODUCTION BUILD WITHOUT CRASH HOOK | ✅ VERIFIED | 产物与源码 grep 均空 |

**一次测试工具失误（如实记录）**：B 的第一次尝试里，监督进程没有成功杀掉主进程，屏障 30 秒超时后事务正常提交，产生了一条真实记录 `P2B2B51A-B`。这条记录是**正常成功写入**，不是崩溃证据；后续改用同一条命令内前台轮询 + `kill -9` 才拿到 B 的有效证据。报告里没有把它算作崩溃结果。

```text
P2-B2B-5.1A PARTIAL
```

不 commit、不 push、不部署 Production。
