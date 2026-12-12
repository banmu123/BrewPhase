import { isAbsolute, join, resolve, sep } from 'node:path'
import type { RecordDraft } from '../../shared/contracts/entities/records'
import type { RecordService } from '../application/records/record-service'
import type { RemoteWriteService } from '../application/remote-write/remote-write-service'

/**
 * **开发期验收种子**（P2-B1.1 加固版）。
 *
 * 为什么需要它：P2-A 刻意没有给渲染层 `propose` 入口，在 P2-B2 接通真实远程
 * 链路之前，真实 Electron 里不会自然出现待确认提案，确认卡就无从验收。
 *
 * ## 只做一件事
 *
 * 调 `RemoteWriteService.propose()` 造出**待确认**提案。它不确认、不调用业务
 * Handler、不直接写库——卡还是得人来点两次（见确认卡的二阶段）。
 *
 * ## 四道门（缺一不可）
 *
 * 1. 打包版一律拒绝（`app.isPackaged`）——环境变量绕不过这一条；
 * 2. 场景必须命中白名单；
 * 3. 必须显式声明 `BREWPHASE_TEST_ISOLATION=1`；
 * 4. 用户数据目录必须**真实位于系统临时目录之下**，且不是默认用户数据目录。
 *
 * 第 4 条是核心：只有确认「这份库是隔离测试库」，才允许造提案。指向真实用户
 * 数据目录、相对路径、软链到别处、或目录不存在无法解析，一律拒绝并安全退出。
 *
 * P2-B2 真实 Remote proposal 链路通过后，这个文件与调用点一起删除。
 */

export type SeedScenario =
  | 'create_record'
  | 'create_tag'
  | 'update_record'
  | 'many'
  | 'long'
  /** P2-B2B-3.2：造一条提案后**立刻**走真实的失效路径（验证卡片终态）。 */
  | 'invalidate'

export const SEED_SCENARIOS: readonly SeedScenario[] = [
  'create_record',
  'create_tag',
  'update_record',
  'many',
  'long',
  'invalidate'
]

export function isSeedScenario(value: string): value is SeedScenario {
  return (SEED_SCENARIOS as readonly string[]).includes(value)
}

/** 隔离声明：与场景分开，避免「设了场景就等于测试环境」的默认假设。 */
export const SEED_ISOLATION_FLAG = 'BREWPHASE_TEST_ISOLATION'

export type SeedGuardInput = {
  isPackaged: boolean
  scenario: string | undefined
  isolationFlag: string | undefined
  /** 实际生效的 userData 目录（可能来自 BREWPHASE_USER_DATA_DIR）。 */
  userDataDir: string | undefined
  /** Electron 默认 userData（`appData/appName`），与覆盖值无关。 */
  defaultUserDataDir: string
  /**
   * 允许的临时根目录（可多个）。
   *
   * 为什么不是一个：macOS 上 `os.tmpdir()` 是 `/var/folders/…`，而 `/tmp` 是
   * `/private/tmp` 的软链——两者都是系统临时区，只认其中一个会让另一条路
   * 平白失效。**不允许把普通用户目录加进来**：那等于取消这条门。
   */
  tempRoots: readonly string[]
  /** 把路径解析成真实路径；目录不存在时应抛错。测试可注入。 */
  realpath: (path: string) => string
}

export type SeedGuardDecision =
  | { ok: true; scenario: SeedScenario; resolvedDir: string }
  | { ok: false; reason: SeedRefusalReason }

export type SeedRefusalReason =
  | 'packaged-build'
  | 'missing-scenario'
  | 'unknown-scenario'
  | 'missing-isolation-flag'
  | 'missing-user-data-dir'
  | 'relative-user-data-dir'
  | 'unresolvable-user-data-dir'
  | 'outside-temp-root'
  | 'default-user-data-dir'

/**
 * 纯函数判定：能不能在这个环境里造种子提案。
 * 顺序即优先级——先排除最危险的情形，再逐条收紧。
 */
export function evaluateSeedGuard(input: SeedGuardInput): SeedGuardDecision {
  if (input.isPackaged) return { ok: false, reason: 'packaged-build' }
  if (!input.scenario) return { ok: false, reason: 'missing-scenario' }
  if (!isSeedScenario(input.scenario)) return { ok: false, reason: 'unknown-scenario' }
  if (input.isolationFlag !== '1') return { ok: false, reason: 'missing-isolation-flag' }
  if (!input.userDataDir) return { ok: false, reason: 'missing-user-data-dir' }
  if (!isAbsolute(input.userDataDir)) return { ok: false, reason: 'relative-user-data-dir' }

  let dir: string
  let roots: string[]
  let defaultDir: string
  try {
    dir = resolve(input.realpath(input.userDataDir))
    roots = input.tempRoots.map((root) => resolve(input.realpath(root)))
    defaultDir = resolve(input.defaultUserDataDir)
  } catch {
    // 目录不存在 / 软链断裂 / 权限不足：无法确认隔离，就不做。
    return { ok: false, reason: 'unresolvable-user-data-dir' }
  }

  // 必须是某个临时根的**子目录**：等于根目录本身太宽，也不算隔离。
  const insideTemp = roots.some((root) => dir.startsWith(root + sep))
  if (!insideTemp) return { ok: false, reason: 'outside-temp-root' }
  if (dir === defaultDir) return { ok: false, reason: 'default-user-data-dir' }

  return { ok: true, scenario: input.scenario, resolvedDir: dir }
}

const SEED_GRANT = 'seed-grant-r2k16'
const SEED_CLIENT = 'seed-client-r2k16'

export type SeedDeps = {
  remoteWrite: RemoteWriteService
  records: RecordService
}

export type SeedOutcome = {
  ran: boolean
  reason?: SeedRefusalReason
  proposals: string[]
}

/**
 * 执行种子。任何拒绝都只记日志、**不创建 proposal**。
 * 日志只打印场景名与 proposal id，不打印正文或参数。
 */
export function seedRemoteWrite(
  decision: SeedGuardDecision,
  deps: SeedDeps
): SeedOutcome {
  if (!decision.ok) {
    console.warn('[seed] refused reason=%s', decision.reason)
    return { ran: false, reason: decision.reason, proposals: [] }
  }

  const { remoteWrite, records } = deps
  const created: string[] = []

  const propose = (toolName: string, params: Record<string, unknown>): void => {
    const result = remoteWrite.propose({
      grantId: SEED_GRANT,
      clientId: SEED_CLIENT,
      toolName,
      params
    })
    if (result.ok) created.push(result.proposal.proposalId)
    else console.warn('[seed] propose failed tool=%s code=%s', toolName, result.code)
  }

  const scenario = decision.scenario

  if (scenario === 'create_record') {
    propose('create_record', {
      carrier: 'text',
      title: 'R2K16 验收记录',
      note: '这条正文用来验证确认卡展示是否来自主进程解析后的参数。',
      idempotency_key: 'seed-create-record-1'
    })
  }

  if (scenario === 'invalidate') {
    // 关键：这里不直接改数据库，而是调用**生产同一个方法**——失效判定、
    // 事件推送、payload 清理、渲染层终态全部走真实链路。
    propose('create_record', {
      carrier: 'text',
      title: 'R2K29 失效验收记录',
      note: '这条提案会被立刻失效，用来验证确认卡终态。',
      idempotency_key: 'seed-invalidate-1'
    })
    // 延迟触发：主进程在这一行时窗口还没建好，`onInvalidated` 的 IPC 会打空。
    // 8s 让渲染层完成挂载与首次 `list()`，验收脚本才看得到 pending → 失效的
    // 真实跃迁；这是**验收脚本的时序**，不是产品行为（产品里失效事件总是发生
    // 在窗口已存在之后）。
    setTimeout(() => {
      const released = remoteWrite.invalidateAll('remote_write_disabled')
      console.log('[seed] invalidated %d proposal(s) reason=remote_write_disabled', released.length)
    }, 8_000)
  }

  if (scenario === 'create_tag') {
    propose('create_tag', { name: 'R2K16 验收标签' })
  }

  if (scenario === 'update_record') {
    const base = records.createFromDraft(baseDraft())
    propose('update_record', {
      record_id: base.id,
      expected_updated_at: base.updatedAt,
      patch: { title: 'R2K16 更新后的标题', note: 'R2K16 更新后的正文' }
    })
  }

  if (scenario === 'many') {
    propose('create_record', {
      carrier: 'text',
      title: 'R2K16 第一条',
      note: '第一条待确认',
      idempotency_key: 'seed-many-1'
    })
    propose('create_record', {
      carrier: 'link',
      title: 'R2K16 第二条（链接）',
      url: 'https://example.com/r2k16/second?utm_source=seed',
      idempotency_key: 'seed-many-2'
    })
    propose('create_tag', { name: 'R2K16 多提案标签' })
  }

  if (scenario === 'long') {
    propose('create_record', {
      carrier: 'link',
      title: `R2K16 长标题 ${'很长的标题'.repeat(30)}`,
      url: `https://example.com/r2k16/long?${'param=value&'.repeat(40)}tail=1`,
      note: `R2K16 长正文：${'这是一段用于验证换行与截断的正文。'.repeat(50)}`,
      idempotency_key: 'seed-long-1'
    })
  }

  console.log('[seed] ENABLED scenario=%s dir=%s proposals=%s', scenario, decision.resolvedDir, created.join(','))
  return { ran: true, proposals: created }
}

function baseDraft(): RecordDraft {
  return {
    carrier: 'text',
    title: 'R2K16 基线记录',
    note: 'R2K16 基线正文',
    urlString: '',
    canonicalURL: null,
    platformContentID: null,
    provider: 'generic',
    sourceName: '',
    authorName: '',
    summary: '',
    mediaPath: null,
    previewPath: null,
    tagIds: []
  }
}

/** 便于主进程一行拿到默认 userData 基准路径。 */
export function defaultUserDataDir(appData: string, appName: string): string {
  return join(appData, appName)
}
