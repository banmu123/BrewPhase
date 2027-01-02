import type {
  CanvasJourney,
  CanvasJourneyEventUnpinInput,
  CanvasJourneyEventUnpinResult,
  CanvasJourneyGroupUnpinResult,
  CanvasJourneyUnpinInput
} from '@shared/contracts'
import type { CanvasLayoutStatusResult } from '@shared/domain/canvas-layout-plan'
import type { CanvasOperationCoordinator, CanvasOperationKind } from './canvas-operation-coordinator'
import {
  buildJourneyEventUnpinExpected,
  buildJourneyUnpinExpectedGroup,
  classifyJourneyUnpinError
} from './journey-unpin-ui'

/**
 * Batch 6.3.3.3：Journey Manual Unpin 的 Renderer 编排层（CanvasPage 内部接线，
 * Inspector UI 由 Batch 6.3.3.4 消费）。
 *
 * 核心不变量（任务书 §一）：
 * **Main 数据库状态、Renderer Journey CAS 基线、HUD Undo/Redo Token 必须在
 * 操作 Lease 释放前达到可安全使用的状态。**
 *
 * 执行顺序（changed === true）：
 * tryAcquire → 构造 expected → 真实 Unpin IPC → 权威重读（确认 applied 才算
 * CAS 基线已应用）→ HUD History 刷新屏障 → finally 按原 lease 身份 release。
 *
 * 边界：
 * - Lease 获取发生在 IPC 与所有异步副作用之前；
 * - 不手动创建 Undo Token、不触碰 Registry（Main 是唯一事实来源）；
 * - expected 只包含 Batch 6.2 合约允许的字段（复用 journey-unpin-ui 纯函数）；
 * - 本模块的 API 协作者注入仅用于编排与单测；Main 事务行为由既有的
 *   journey-unpin-service / journey-unpin-history / journey-manual-snapshot
 *   集成测试覆盖，绝不用 Mock 替代。
 */

// ================================================================
// CanvasContentLoadResult：loadContent 的明确完成结果（任务书 §七 C1）
// ================================================================

/**
 * 权威内容加载的完成结果。过期请求的提前 return 同样会让 Promise resolve——
 * 调用方（Unpin Handler）必须区分「本次请求真正应用了数据」与「被更高序列
 * 请求取代」，不能把 resolve 一律当作成功。
 */
export type CanvasContentLoadResult =
  /** 本次请求确实完成权威读取、CAS 基线更新与 Renderer 状态提交。 */
  | { readonly status: 'applied' }
  /** 请求被更高序列的加载取代（seq 过期），未提交任何状态，不能冒充成功。 */
  | { readonly status: 'superseded' }
  /** 目标 Canvas 已不活动，或页面已卸载（lifecycle 判定）。 */
  | { readonly status: 'inactive' }
  /** 真实查询失败（错误信息保留原文）。 */
  | { readonly status: 'failed'; readonly message: string }

// ================================================================
// Handler 结果判别联合（任务书 §五 A3）
// ================================================================

/**
 * casSynced：changed=true 之后权威重读是否取得 `applied`（CAS 基线确认已
 * 应用）。false 表示本次未能确认（superseded / failed / 画布已切换）——
 * 数据最终会由取胜的最新加载应用，后续 Journey 拖动如拿到旧基线会收到
 * STALE 并走既有的 conflict 重读路径（第二道防线），调用方可据此提示。
 */
export type JourneyUnpinHandlerResult =
  | {
      readonly status: 'changed'
      readonly historyRefreshed: boolean
      readonly casSynced: boolean
    }
  | { readonly status: 'unchanged' }
  | {
      readonly status: 'stale'
      readonly message: string
      readonly historyRefreshed: boolean
      readonly casSynced: boolean
    }
  | { readonly status: 'busy' }
  | { readonly status: 'invalid-expected'; readonly reason: string }
  | {
      readonly status: 'error'
      readonly message: string
      readonly historyRefreshed: boolean
      readonly casSynced: boolean
    }

// ================================================================
// 依赖注入接口（任务书 §五 A1；按 CanvasPage 实际类型落定）
// ================================================================

export interface JourneyUnpinHandlerDependencies {
  /** CanvasPage 持有的共享操作协调器（与 HUD 同一实例）。 */
  readonly coordinator: CanvasOperationCoordinator
  /** 当前活动画布 id（无则 null）。 */
  readonly getCanvasId: () => string | null
  /**
   * 画布存活判定：必须同时覆盖「activeId 匹配」与「CanvasPage 卸载」
   * （任务书 §十一 G3 不能只用 activeIdRef 作为存活证明）。
   */
  readonly isActiveCanvas: (canvasId: string) => boolean
  /** 读取当前已渲染的最新 Journey DTO（获取 Lease 之后才调用，不用旧闭包快照）。 */
  readonly getJourney: (canvasId: string, journeyId: string) => CanvasJourney | null
  readonly unpinEvent: (
    input: CanvasJourneyEventUnpinInput
  ) => Promise<CanvasJourneyEventUnpinResult>
  readonly unpinJourney: (input: CanvasJourneyUnpinInput) => Promise<CanvasJourneyGroupUnpinResult>
  readonly loadContent: (canvasId: string, silent: boolean) => Promise<CanvasContentLoadResult>
  /** HUD History 刷新屏障（未注册 / 不匹配 / 失败一律 false，见 registry）。 */
  readonly requestHistoryRefresh: (canvasId: string) => Promise<boolean>
  /** 交互守卫：与 HUD disabled 同一来源集合（拖动 / 保存 / 弹窗 / 切换器）。 */
  readonly isInteractionBlocked: () => boolean
}

/**
 * changed=true 之后权威重读的最大尝试次数：superseded / failed 时用新的
 * 请求再确认（每次都是合法的权威重读），有界重试避免无限覆盖其他正常加载。
 */
const MAX_AUTHORITATIVE_LOAD_ATTEMPTS = 3

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** createJourneyUnpinHandlers 的返回形态（CanvasPage 持有引用、6.3.3.4 Inspector 消费）。 */
export type JourneyUnpinHandlers = {
  unpinEvent: (journeyId: string, eventId: string) => Promise<JourneyUnpinHandlerResult>
  unpinJourney: (journeyId: string) => Promise<JourneyUnpinHandlerResult>
}

/**
 * 创建 Journey Unpin 编排 handler。返回的两个公开方法即 Batch 6.3.3.4
 * Inspector 的回调签名；全部退出路径只释放自己的 lease（按对象身份）。
 */
export function createJourneyUnpinHandlers(deps: JourneyUnpinHandlerDependencies): JourneyUnpinHandlers {
  /**
   * 权威重读直到取得 applied（有界）。画布已不活动时不再发起任何请求
   * （任务书 §七 C3：Canvas 已切换则停止对旧 Canvas 的 UI 更新）。
   */
  const refreshUntilApplied = async (canvasId: string): Promise<CanvasContentLoadResult> => {
    let last: CanvasContentLoadResult = { status: 'inactive' }
    for (let attempt = 0; attempt < MAX_AUTHORITATIVE_LOAD_ATTEMPTS; attempt += 1) {
      if (!deps.isActiveCanvas(canvasId)) return { status: 'inactive' }
      last = await deps.loadContent(canvasId, true)
      if (last.status === 'applied' || last.status === 'inactive') return last
      // superseded / failed：画布仍活动且有剩余名额 → 以新的权威请求再确认。
    }
    return last
  }

  /**
   * IPC 被拒（STALE / 普通错误）后的恢复：权威 Journey 重读对齐 CAS 基线，
   * 并请求 HUD History 刷新——Renderer 无法从错误消息排除「其他 Main 侧写
   * 操作（如 MCP arrange）在读取与拒绝之间改写了 Registry」，按任务书 §十
   * F3/F4 的保守条款同时刷新 History（一次只读 layoutStatus 查询）。
   */
  const recoverAfterRejectedIpc = async (
    canvasId: string
  ): Promise<{ casSynced: boolean; historyRefreshed: boolean }> => {
    const load = await refreshUntilApplied(canvasId)
    const casSynced = load.status === 'applied'
    const historyRefreshed = deps.isActiveCanvas(canvasId)
      ? await deps.requestHistoryRefresh(canvasId)
      : false
    return { casSynced, historyRefreshed }
  }

  const execute = async <I extends CanvasJourneyEventUnpinInput | CanvasJourneyUnpinInput>(
    kind: CanvasOperationKind,
    journeyId: string,
    buildInput: (
      journey: CanvasJourney,
      canvasId: string
    ) => { readonly ok: true; readonly input: I } | { readonly ok: false; readonly reason: string },
    send: (input: I) => Promise<{ readonly changed: boolean }>
  ): Promise<JourneyUnpinHandlerResult> => {
    // 1. 捕获目标 canvasId 并检查有效性（Lease 之前，零副作用）。
    const canvasId = deps.getCanvasId()
    if (!canvasId || !deps.isActiveCanvas(canvasId)) return { status: 'busy' }
    // 2. 交互守卫（与 HUD disabled 同源）。
    if (deps.isInteractionBlocked()) return { status: 'busy' }
    // 3. Lease：获取失败 → busy，不调用 IPC、不改 DTO、不刷新 History。
    const lease = deps.coordinator.tryAcquire(canvasId, kind)
    if (!lease) return { status: 'busy' }
    try {
      // 4. 获取 Lease 之后读取当前最新 DTO（不用 render 闭包旧快照）。
      const journey = deps.getJourney(canvasId, journeyId)
      if (!journey) return { status: 'invalid-expected', reason: 'missing-journey' }
      if (journey.placement.canvas_id !== canvasId || journey.placement.journey_id !== journeyId) {
        return { status: 'invalid-expected', reason: 'placement-identity-mismatch' }
      }
      // 5. 构造 expected（严格复用 journey-unpin-ui 纯函数；失败零 IPC）。
      const prepared = buildInput(journey, canvasId)
      if (!prepared.ok) return { status: 'invalid-expected', reason: prepared.reason }
      // 6. 真实 Unpin IPC。
      let changed: boolean
      try {
        const result = await send(prepared.input)
        changed = result.changed
      } catch (cause) {
        // 7. STALE / 普通错误：保留原始消息，权威恢复后按身份释放 Lease。
        const kinded = classifyJourneyUnpinError(cause)
        const recovery = await recoverAfterRejectedIpc(canvasId)
        return kinded === 'stale'
          ? { status: 'stale', message: messageOf(cause), ...recovery }
          : { status: 'error', message: messageOf(cause), ...recovery }
      }
      // 8. changed=false：Main 已确认零写入——不重读、不刷新 History、不产生历史。
      if (!changed) return { status: 'unchanged' }
      // 9. changed=true：权威重读（确认 applied 才算 CAS 基线已应用）。
      const load = await refreshUntilApplied(canvasId)
      const casSynced = load.status === 'applied'
      // 10. HUD History 刷新屏障（画布已切换则如实返回 false）。
      const historyRefreshed = deps.isActiveCanvas(canvasId)
        ? await deps.requestHistoryRefresh(canvasId)
        : false
      return { status: 'changed', historyRefreshed, casSynced }
    } finally {
      // 所有退出路径只释放原始 Lease（Coordinator 按对象身份校验）。
      deps.coordinator.release(lease)
    }
  }

  return {
    unpinEvent: (journeyId: string, eventId: string): Promise<JourneyUnpinHandlerResult> =>
      execute(
        'journey-unpin-event',
        journeyId,
        (journey, canvasId) => {
          const built = buildJourneyEventUnpinExpected(journey, eventId)
          if (!built.ok) return built
          return {
            ok: true,
            input: {
              canvasId,
              journeyId,
              eventId: built.eventId,
              expected: built.expected
            }
          }
        },
        (input) => deps.unpinEvent(input)
      ),
    unpinJourney: (journeyId: string): Promise<JourneyUnpinHandlerResult> =>
      execute(
        'journey-unpin-journey',
        journeyId,
        (journey, canvasId) => {
          const built = buildJourneyUnpinExpectedGroup(journey)
          if (!built.ok) return built
          return {
            ok: true,
            input: {
              canvasId,
              journeyId,
              expected: built.expected
            }
          }
        },
        (input) => deps.unpinJourney(input)
      )
  }
}

// ================================================================
// HUD History 刷新注册槽（任务书 §八 D1 / §十一 G4）
// ================================================================

export type HistoryRefreshRegistry = {
  /**
   * HUD 注册其刷新函数。返回按**函数身份**保护的注销闭包：
   * 旧 HUD 的 cleanup 调用它时，只有当注册槽仍指向它自己注册的那个函数
   * 才会清空——绝不会误删新 HUD 已注册的 callback。
   */
  register: (refresh: (canvasId: string) => Promise<boolean>) => () => void
  /**
   * CanvasPage → HUD 的屏障请求。无注册（HUD 未挂载）时立即 false，
   * 不等待不存在的 UI（任务书 §八 D4）。
   */
  request: (canvasId: string) => Promise<boolean>
  /** 当前注册（诊断 / 测试观测用）。 */
  current: () => ((canvasId: string) => Promise<boolean>) | null
}

export function createHistoryRefreshRegistry(): HistoryRefreshRegistry {
  let registered: ((canvasId: string) => Promise<boolean>) | null = null
  return {
    register(refresh) {
      registered = refresh
      return () => {
        // G4 身份保护：旧 HUD cleanup 携带它自己注册的函数；仅当槽内仍是
        // 该函数时才清空，新 HUD 的注册不受旧 cleanup 影响。
        if (registered === refresh) registered = null
      }
    },
    request(canvasId) {
      const refresh = registered
      if (!refresh) return Promise.resolve(false)
      return refresh(canvasId)
    },
    current() {
      return registered
    }
  }
}

// ================================================================
// HUD 屏障刷新原语（任务书 §八 D2–D4 / §十一 G4）
// ================================================================

export type StatusRefreshRequestInput = {
  /** 本 HUD 注册代次的目标画布（effect 重注册保证与 seqRef 代次一致）。 */
  readonly getCanvasId: () => string
  /** 推进并取得请求序号（HUD seqRef 语义：屏障刷新使旧的在途查询失效）。 */
  readonly nextSeq: () => number
  /** 该 seq 是否仍是最新请求（被更高序列取代时不得冒充成功）。 */
  readonly isCurrentSeq: (seq: number) => boolean
  /** HUD 现有 fetchStatus：成功回填权威状态并返回结果；null 表示失败。 */
  readonly fetchStatus: (seq: number) => Promise<CanvasLayoutStatusResult | null>
  /** 查询失败时的 fail-closed：清空 Undo/Redo Token（不得重新开放旧 Token）。 */
  readonly failClosed: () => void
}

/**
 * 构造 HUD 的 History 刷新屏障函数。语义：
 * - Canvas 不匹配 → 立即 false（不推进 seq、不查询）；
 * - 复用 HUD 现有 seqRef：屏障使旧的 historyTick / 操作后查询失效（D3/D6）；
 * - 被更高序列取代 → false 且**不** fail-closed（更新请求接管状态）；
 * - 查询失败 → fail-closed 清空 Token 后 false（D4）；
 * - 只等待只读 layoutStatus 查询，不等待任何 lease（D5，不会死锁）。
 */
export function createStatusRefreshRequest(
  input: StatusRefreshRequestInput
): (canvasId: string) => Promise<boolean> {
  return async (canvasId) => {
    if (canvasId !== input.getCanvasId()) return false
    const seq = input.nextSeq()
    const status = await input.fetchStatus(seq)
    if (!input.isCurrentSeq(seq)) return false
    if (status === null) {
      input.failClosed()
      return false
    }
    return true
  }
}
