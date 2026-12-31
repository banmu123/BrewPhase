import type {
  Bean,
  BeanDraft,
  Brew,
  BrewDraft,
  CoffeeLog,
  CoffeeLogDraft,
  PhaseRule,
  Tasting,
  TastingDraft
} from './entities/coffee'
import type { WorkContextStudioItem } from './work-context'
import type {
  AgentApplyOutcome,
  AgentConfigPlan,
  AgentDetection,
  AgentKind
} from './agents'
import type {
  AIChatTaskSnapshot,
  AIConversationDetail,
  AIConversationSummary,
  AIPlatformStatus,
  AIProvider
} from './ai-chat'
import type {
  AIRoundtableParticipantStatus,
  AIRoundtableTaskSnapshot
} from './roundtable-ai'
import type { RoundtableLayoutSnapshot } from '../roundtable'
import type {
  CanvasLayoutApplyResult,
  CanvasLayoutMode,
  CanvasLayoutRedoInput,
  CanvasLayoutRedoResult,
  CanvasLayoutStatusResult,
  CanvasLayoutSummary,
  CanvasLayoutUndoResult
} from '../domain/canvas-layout-plan'
import type {
  RemoteCancelResult,
  RemoteConfirmResult,
  RemoteDiagnosis,
  RemoteRegistrationTicket,
  RemoteStatus
} from './remote'
import type {
  CurrentState,
  CurrentStateDraft,
  Direction,
  DirectionInput,
  DirectionPatch,
  PersonalDirectionOverview,
  ProposalKind,
  StageGoal,
  StageGoalInput,
  StageGoalPatch
} from './personal-direction'
import type {
  Canvas,
  CanvasEdge,
  CanvasNode,
  CanvasNodeDropInput,
  CanvasNodeDropResult,
  CanvasNodeWithRecord,
  CanvasNote,
  CanvasStroke
} from './entities/canvas'
import type { CanvasActivityEvent } from './entities/canvas-activity'
import type {
  CanvasJourney,
  CanvasJourneyEventUnpinInput,
  CanvasJourneyEventUnpinResult,
  CanvasJourneyGroupUnpinResult,
  CanvasJourneyPlacement,
  CanvasJourneyMoveResult,
  CanvasJourneyUnpinInput,
  JourneyArtifact,
  JourneyCard,
  JourneyDetail,
  JourneyEvidence,
  JourneyLinkType,
  JourneyNote,
  JourneyRecordLink
} from './entities/agent-journey'
import type { ImportImageResult, RecordDraft, RecordItem, RecordQuery, RecordTag } from './entities/records'
import type { SyncStatus, SyncConflictItem, WipeResult } from './sync'
import type {
  McpBridgeStatus,
  McpClientCreateInput,
  McpClientCreated,
  McpClientInfo,
  McpScope
} from './mcp'
import type {
  BrowserBounds,
  BrowserDragFrame,
  BrowserDragProbe,
  BrowserOpenInput,
  BrowserPreview,
  BrowserPreviewEvent,
  BrowserState
} from './browser'
import type { RoundtableSnapshot } from '../roundtable'
import type {
  BookmarkImportResult,
  BookmarkPreview,
  BookmarkTree,
  ChromeDetection
} from './bookmarks'
import type {
  ChromeCompanionInstallResult,
  ChromeCompanionStatus,
  ChromeSelfTestResult
} from './chrome-bridge'
import type { DataLocationChangeResult, DataLocationStatus } from './data-location'
import type { UpdateState } from './update'
import type {
  CardWorkspaceBinding,
  ContextPackage,
  LocalWorkspace,
  WorkspaceFileContent,
  WorkspaceFileListing,
  WorkspaceSearchResult
} from './local-workspace'
import type {
  ActionDraft,
  ActionRiskLevel,
  CapturedReply,
  ReplyCategory,
  ReplyDetail,
  ReplySegment
} from './reply-intelligence'
import type { AccountProvider, AccountSnapshot } from './account'
import { DB_SCHEMA_VERSION, SYNC_PROTOCOL_VERSION } from './version'

export * from './version'
export * from './entities/coffee'
export * from './entities/records'
export * from './entities/canvas'
export * from './entities/canvas-activity'
export * from './entities/agent-journey'
export * from './sync'
export * from './mcp'
export * from './browser'
export * from './bookmarks'
export * from './chrome-bridge'
export * from './work-context'
export * from './personal-direction'
export * from './agents'
export * from './ai-chat'
export * from './roundtable-ai'
export * from './data-location'
export * from './update'
export * from './local-workspace'
export * from './reply-intelligence'
export * from './account'
export * from './validation/ipc'

/**
 * 应用事件：主进程写入（尤其是 MCP Bridge 的写入）之后广播的领域名。
 * 页面收到后自己重新取数据——不把内容塞进事件，避免出现第二份状态。
 */
export const APP_DOMAINS = [
  'records',
  'coffee',
  'canvas',
  'workContexts',
  'personalDirection',
  'localWorkspaces',
  'replyIntelligence',
  // 补齐——main 侧 ApplicationEvents.AppDomain 早就有它（MCP 写入会广播），
  // shared 这份漏了，Renderer 收到 'agentJourneys' 却过不了类型检查。
  'agentJourneys'
] as const
export type AppDomain = (typeof APP_DOMAINS)[number]

/**
 * Renderer 能看到的全部能力。**只有这些**——preload 里逐条列出，不透传
 * `ipcRenderer`，也不给任何文件系统、SQLite 或 Node 的直接入口。
 */
export type AppInfo = {
  appVersion: string
  dbSchemaVersion: number
  syncProtocolVersion: number
  platform: string
  dataDir: string
  /** 回环包装页 origin（YouTube 错误 153）；null = embed host 未运行。 */
  embedHostOrigin: string | null
  /**
   * 首次启动引导（配对指引）是否该出现：打包版为 true；dev / e2e 跑的是
   * `out/`（未打包）恒为 false，避免测试与开发被 overlay 挡住。
   * `BREWPHASE_FORCE_ONBOARDING=yes` 可强制打开（截图/验收用）。
   */
  onboardingEligible: boolean
}

export interface RendererApi {
  app: {
    info: () => Promise<AppInfo>
    /** 弹出主进程应用菜单（role 提供 Copy/Paste/Zoom 等与快捷键）。 */
    popupMenu: () => Promise<void>
    /** Studio Home「继续工作」区块的只读数据。 */
    studioList: () => Promise<WorkContextStudioItem[]>
    /**
     * 报告解析后的明暗，让窗口底色与 Windows 标题栏按钮跟随页面。
     * 只传 `light` / `dark`：色值定义在主进程，Renderer 不参与配色。
     */
    setAppearance: (appearance: 'light' | 'dark') => Promise<void>
    /** 主进程写入后的刷新通知（MCP/同步等外部来源）。 */
    onChanged: (listener: (domain: AppDomain) => void) => () => void
    /** 主进程写系统剪贴板（无焦点窗口也可靠；只写文本）。 */
    copyText: (text: string) => Promise<void>
  }
  /**
   * 应用更新：状态由主进程的更新服务唯一持有。
   *
   * `download` 没有任何参数——下载哪一版、装到哪里，都由主进程按打包时写入的
   * `app-update.yml` 决定；Renderer 不能传 URL，也不能传安装包路径。
   */
  update: {
    state: () => Promise<UpdateState>
    check: (force?: boolean) => Promise<UpdateState>
    download: () => Promise<UpdateState>
    openRelease: () => Promise<void>
    onChanged: (listener: (state: UpdateState) => void) => () => void
  }
  /**
   * Personal Direction：现状 / 方向 / 阶段。
   *
   * 这里的 `resolveProposal` 是「确认草稿」的唯一入口——MCP 侧没有对应能力，
   * 所以只有用户在这里点下去，AI 的提议才会变成正式资料。
   */
  direction: {
    overview: () => Promise<PersonalDirectionOverview>
    saveCurrentState: (draft: CurrentStateDraft) => Promise<CurrentState>
    confirmCurrentState: (id: string) => Promise<CurrentState>
    createDirection: (input: DirectionInput) => Promise<Direction>
    updateDirection: (
      id: string,
      expectedUpdatedAt: number,
      patch: DirectionPatch
    ) => Promise<Direction>
    deleteDirection: (id: string) => Promise<void>
    createStage: (input: StageGoalInput) => Promise<StageGoal>
    updateStage: (
      id: string,
      expectedUpdatedAt: number,
      patch: StageGoalPatch
    ) => Promise<StageGoal>
    deleteStage: (id: string) => Promise<void>
    /** 确认或丢弃一条草稿；确认后它才成为正式资料。 */
    resolveProposal: (
      kind: ProposalKind,
      id: string,
      action: 'confirm' | 'discard'
    ) => Promise<unknown>
  }
  coffee: {
    listBeans: () => Promise<Bean[]>
    createBean: (draft: BeanDraft) => Promise<Bean>
    updateBean: (id: string, draft: BeanDraft) => Promise<Bean>
    deleteBean: (id: string) => Promise<void>
    listBrews: (beanId: string | null) => Promise<Brew[]>
    createBrew: (draft: BrewDraft) => Promise<Brew>
    updateBrew: (id: string, draft: BrewDraft) => Promise<Brew>
    deleteBrew: (id: string) => Promise<void>
    listTastings: (beanId: string | null) => Promise<Tasting[]>
    listPhaseRules: () => Promise<PhaseRule[]>
    /** 独立的品饮记录：不挂豆子 / 冲煮 / 品鉴。 */
    listCoffeeLogs: () => Promise<CoffeeLog[]>
    createCoffeeLog: (draft: CoffeeLogDraft) => Promise<CoffeeLog>
    updateCoffeeLog: (id: string, draft: CoffeeLogDraft) => Promise<CoffeeLog>
    deleteCoffeeLog: (id: string) => Promise<void>
  }
  records: {
    list: (query: RecordQuery) => Promise<RecordItem[]>
    get: (id: string) => Promise<RecordItem | null>
    create: (draft: RecordDraft) => Promise<RecordItem>
    update: (id: string, draft: RecordDraft) => Promise<RecordItem>
    remove: (id: string) => Promise<void>
    listTags: () => Promise<RecordTag[]>
    createTag: (name: string) => Promise<RecordTag>
    importImage: () => Promise<ImportImageResult | null>
    /**
     * 抓取并写入链接元数据（main process 安全网络层）。
     * `force = true` 跳过本地缓存（用户在详情侧栏主动刷新时用）。
     */
    resolveMetadata: (id: string, force?: boolean) => Promise<RecordItem | null>
    /**
     * `bpmedia://media/<fileName>`；只接受主进程校验过的文件名。
     *
     * `version` 只影响 URL（`?v=`），用来在**媒体文件晚于记录落盘**时让浏览器
     * 重新请求：同步先写记录、再分块传文件，若 URL 不变，浏览器会沿用上一次
     * 失败的结果，图片会一直是破图，直到切页或重启。
     */
    mediaUrl: (fileName: string, version?: number) => string
    /**
     * 后台元数据补全有了结果（成功或失败）时通知一次，用于自动刷新列表。
     * 主进程的 ResolveQueue 在每次任务结束后广播。
     */
    onMetadataUpdated: (listener: () => void) => () => void
  }
  sync: {
    status: () => Promise<SyncStatus>
    enable: (enabled: boolean) => Promise<SyncStatus>
    startPairing: () => Promise<SyncStatus>
    revokeDevice: (id: string) => Promise<SyncStatus>
    /**
     * 清空「同步实体」：记录 / 标签 / 画布 / 这些记录引用的媒体文件。
     * **不动豆子、冲煮、品鉴、阶段规则**——它们只属于这台 Mac。
     */
    wipeData: () => Promise<WipeResult>
    conflicts: () => Promise<SyncConflictItem[]>
    resolveConflict: (id: string, resolution: 'local' | 'remote') => Promise<SyncStatus>
    onChanged: (listener: () => void) => () => void
  }
  /**
   * Cloud Account：登录 / 恢复 / 退出。
   *
   * 独立于 `sync`：同步用的是本机局域网配对 token，这里是云端身份，
   * 两者不共享凭据、不互相覆盖。返回值永远是**安全快照**——
   * 没有任何 Access / Refresh Token，也没有 PKCE verifier。
   *
   * `login` 会等到回调完成（最长 5 分钟）才 resolve；中间状态（pending /
   * 校验中）通过 `onChanged` 广播，界面不必依赖这个 Promise 的时序。
   */
  account: {
    status: () => Promise<AccountSnapshot>
    login: (provider: AccountProvider) => Promise<AccountSnapshot>
    /** 取消进行中的登录（关端口，回到未登录）。 */
    cancelLogin: () => Promise<AccountSnapshot>
    /** 手动向服务端重新确认会话（离线时保持登录，只更新校验时间与提示）。 */
    refresh: () => Promise<AccountSnapshot>
    /** 退出登录：只删凭据文件，本地数据一条不动。 */
    signOut: () => Promise<AccountSnapshot>
    onChanged: (listener: (snapshot: AccountSnapshot) => void) => () => void
  }
  canvas: {
    list: () => Promise<Canvas[]>
    create: (name: string, note?: string) => Promise<Canvas>
    remove: (id: string) => Promise<void>
    nodes: (canvasId: string) => Promise<CanvasNodeWithRecord[]>
    /** 节点间的关联边（Desktop-only）。 */
    edges: (canvasId: string) => Promise<CanvasEdge[]>
    /** 手动建边。同一对节点幂等地只保留一条，返回是否本次新建。 */
    createEdge: (
      canvasId: string,
      fromNodeId: string,
      toNodeId: string,
      relationshipType?: string
    ) => Promise<{ edge: CanvasEdge; created: boolean }>
    /** 手动删边。幂等，返回是否真的删掉了。 */
    removeEdge: (canvasId: string, fromNodeId: string, toNodeId: string) => Promise<{ removed: boolean }>
    addNode: (canvasId: string, recordId: string) => Promise<CanvasNode>
    moveNode: (id: string, positionX: number, positionY: number) => Promise<void>
    /** Record Drop 唯一提交入口：Main 权威求解 + 单事务 CAS，返回整组前后快照。 */
    dropCommit: (input: CanvasNodeDropInput) => Promise<CanvasNodeDropResult>
    /** 程序化落位（非用户拖动）：写入坐标但不标 manual。 */
    placeNode: (id: string, positionX: number, positionY: number) => Promise<void>
    resizeNode: (id: string, width: number, height: number) => Promise<void>
    annotateNode: (id: string, annotation: string) => Promise<void>
    removeNode: (id: string) => Promise<void>
    rename: (id: string, name: string) => Promise<Canvas>
    notes: (canvasId: string) => Promise<CanvasNote[]>
    createNote: (canvasId: string, positionX: number, positionY: number) => Promise<CanvasNote>
    updateNote: (note: CanvasNote) => Promise<CanvasNote>
    removeNote: (id: string) => Promise<void>
    strokes: (canvasId: string) => Promise<CanvasStroke[]>
    saveStroke: (stroke: CanvasStroke) => Promise<CanvasStroke>
    removeStroke: (id: string) => Promise<void>
    /** 画布上已放置的 Journey（分组 + 组内事件摆位 + 内容）。 */
    journeys: (canvasId: string) => Promise<CanvasJourney[]>
    /** 把一条 Journey 放进画布；已存在则幂等地返回现状。 */
    addJourney: (canvasId: string, journeyId: string) => Promise<CanvasJourney>
    /** 挪动分组（组内事件同步平移）；可选 CAS 基线，返回分组 + 关联 Event 权威摆位。 */
    moveJourney: (
      canvasId: string,
      journeyId: string,
      positionX: number,
      positionY: number,
      expected?: { expectedPositionX: number; expectedPositionY: number; expectedUpdatedAt: number }
    ) => Promise<CanvasJourneyMoveResult>
    /** 挪动单个事件节点；只写摆位，不碰 sequence 与业务 Edge；可选 CAS 基线，返回权威摆位。 */
    moveJourneyEvent: (
      canvasId: string,
      eventId: string,
      positionX: number,
      positionY: number,
      expected?: { expectedPositionX: number; expectedPositionY: number; expectedUpdatedAt: number }
    ) => Promise<CanvasJourneyPlacement>
    collapseJourney: (canvasId: string, journeyId: string, collapsed: boolean) => Promise<void>
    /** 从画布移除：只删摆位，Journey 与事件、笔记、关系全部保留。 */
    removeJourney: (canvasId: string, journeyId: string) => Promise<void>
    /**
     * Batch 6.2：解除单个 Event 的固定（只改该行 manual，不提交目标坐标 / manual）。
     * 已解除固定时幂等返回 `changed:false`；界面基线过期或并发变更返回 STALE_RECORD。
     */
    unpinJourneyEvent: (input: CanvasJourneyEventUnpinInput) => Promise<CanvasJourneyEventUnpinResult>
    /**
     * Batch 6.2：解除整组 Journey 固定（分组行 + 全部事件行统一 manual=0）。
     * 完整成员集合与逐行 CAS 由 Main 事务复核；已全部解除时幂等返回 `changed:false`。
     */
    unpinJourney: (input: CanvasJourneyUnpinInput) => Promise<CanvasJourneyGroupUnpinResult>
    /**
     * Canvas Activity（Phase 1）：Main 内存缓存的最近 MCP 操作事件（新→旧）。
     * 页面打开时补拉，避免错过页面未打开期间的操作；只读、不落库。
     */
    recentActivity: (canvasId: string) => Promise<CanvasActivityEvent[]>
    /** 实时推送订阅（推送载荷已在 preload 过 zod）。返回退订函数。 */
    onActivity: (listener: (event: CanvasActivityEvent) => void) => () => void
    /** Phase 3 Batch 4：只读生成 LayoutPlan 并登记单次 token，绝不写库。 */
    layoutPreview: (input: {
      canvasId: string
      mode: CanvasLayoutMode
      overridePinned?: boolean
    }) => Promise<CanvasLayoutSummary>
    /** 确认执行已登记的 planId；CAS 或静态障碍变更时整批拒绝。 */
    layoutApply: (input: { canvasId: string; planId: string }) => Promise<CanvasLayoutApplyResult>
    /** 取消未确认计划；不写库、不影响已有 Undo，重复调用幂等。 */
    layoutCancel: (input: { canvasId: string; planId: string }) => Promise<{
      cancelled: boolean
      canUndo: boolean
      undoToken: string | null
    }>
    /** 会话内一步撤销；按 after 状态 CAS 恢复坐标与 manual。 */
    layoutUndo: (input: { canvasId: string; undoToken: string }) => Promise<CanvasLayoutUndoResult>
    /** Batch 5.7.3.2：一步重做；按 before 状态 CAS 重放原始 after 快照，不重算布局或避让。 */
    layoutRedo: (input: CanvasLayoutRedoInput) => Promise<CanvasLayoutRedoResult>
    /** HUD 轻量状态（是否可撤销 / 可重做 / 可恢复的 token / 是否有待确认计划）。 */
    layoutStatus: (canvasId: string) => Promise<CanvasLayoutStatusResult>
  }
  /**
   * Agent Journey：Records 页的完整执行记录 + 用户笔记 + 跨记录关系。
   * Local-only——不进 iOS 同步 / change_log / Cloud。
   */
  agentJourneys: {
    list: (query?: { search?: string; limit?: number; offset?: number }) => Promise<{ journeys: JourneyCard[]; total: number }>
    get: (journeyId: string) => Promise<JourneyDetail>
    createNote: (journeyId: string, body: string, eventId?: string | null) => Promise<JourneyNote>
    updateNote: (id: string, body: string) => Promise<JourneyNote>
    removeNote: (id: string) => Promise<void>
    createLink: (input: {
      journeyId: string
      eventId: string
      recordId: string
      relationshipType: JourneyLinkType
    }) => Promise<JourneyRecordLink>
    removeLink: (id: string) => Promise<void>
    /**
     * 绑定 / 换绑 / 解绑 Journey 的工作区（null = 解绑）。
     * 返回更新后的卡片；执行已开始或 Journey 终态时主进程拒绝。
     */
    bindWorkspace: (journeyId: string, workspaceId: string | null) => Promise<JourneyCard>
    /**
     * 只读证据查询——快照、文件级变化摘要、完整性与失败原因。
     * Renderer 只有读取权限；写入全部发生在 Main 的触发点。
     * P4 起**不含 Diff 正文**（只带 artifact 轻量元数据）。
     */
    evidence: (journeyId: string) => Promise<JourneyEvidence>
    /**
     * 按需取单文件 Diff Artifact——journeyId/snapshotId/fileId
     * 三元组归属校验，只读本地 SQLite（不回工作区、不跑 git、无路径参数）。
     */
    evidenceArtifact: (
      journeyId: string,
      snapshotId: string,
      fileId: string
    ) => Promise<JourneyArtifact>
  }
  /**
   * AI 连接（MCP）。token 只在 createClient 的返回值里出现一次，
   * listClients 永远不会返回 token 或哈希。
   */
  /**
   * 可拆卸浏览器窗口。归属判定全在主进程；resolveDrop 传屏幕坐标，
   * dragProbe 是拖动中的节流探测（窗口内 / 窗口外）。
   */
  browserTabs: {
    create: () => Promise<BrowserState>
    /** 在卡片架上新建标签：不激活主窗口浮窗（新卡片进入地址输入态）。 */
    createShelfTab: () => Promise<BrowserState>
    activate: (tabId: string) => Promise<BrowserState>
    closeTab: (tabId: string) => Promise<BrowserState>
    /** 在某个标签里导航，不改主窗口当前标签（卡片内联地址栏）。 */
    navigate: (tabId: string, input: string) => Promise<BrowserState>
    reorder: (tabId: string, beforeTabId: string | null) => Promise<BrowserState>
    resolveDrop: (tabId: string, screenX: number, screenY: number) => Promise<BrowserState>
    /** 卡片拖出主窗口：直接拆成独立窗口，不打开浮窗。 */
    detach: (tabId: string, screenX: number, screenY: number) => Promise<BrowserState>
    /** 独立窗口里的标签收回卡片架：接回主窗口并收起浮窗，不重新加载。 */
    recall: (tabId: string) => Promise<BrowserState>
    dragProbe: (screenX: number, screenY: number) => Promise<BrowserDragProbe>
    reattach: (tabId: string) => Promise<BrowserState>
    floatActivate: (windowId: number, tabId: string) => Promise<BrowserState>
    floatBounds: (windowId: number, bounds: BrowserBounds) => Promise<void>
  }
  /**
   * 网页缩略图（真实截图，主进程内存缓存）。
   *
   * `list` 用于首次挂载补齐；`request` 只在卡片没有预览时按需触发一次采集，
   * 是否真正截图由主进程的节流与错误处理决定。事件流只推更新与清理。
   */
  browserPreviews: {
    list: () => Promise<BrowserPreview[]>
    get: (tabId: string) => Promise<BrowserPreview | null>
    request: (tabId: string) => Promise<void>
    onChanged: (listener: (event: BrowserPreviewEvent) => void) => () => void
  }
  /**
   * 拖拽会话：卡片拖出的三个意图 + 主进程光标帧广播。
   *
   * 「窗口外松手」的判定在主进程（`screen.getCursorScreenPoint()` 轮询），
   * 渲染层只报 dragstart / 内部投放 / dragend——真实桌面上渲染层拿不到
   * 窗口外的 pointer 事件，这个分工是拖出可靠性的根基。
   */
  browserDrag: {
    begin: (tabId: string) => Promise<boolean>
    /** 窗口内 drop 被接受（排序 / 加入圆桌）：会话按内部投放收尾，不拆窗。 */
    dropHandled: (tabId: string) => Promise<void>
    end: (tabId: string, point?: { screenX: number; screenY: number }) => Promise<void>
    /** 光标进出窗口边界的帧广播（拆出提示样式用）。 */
    onFrame: (listener: (frame: BrowserDragFrame) => void) => () => void
  }
  /**
   * AI 圆桌：主进程唯一状态，主窗口与独立窗口订阅同一份快照。
   * 写草稿带 `baseVersion` 做乐观并发控制；detach 可带松手点（按钮拆出缺省）。
   */
  roundtable: {
    state: () => Promise<RoundtableSnapshot>
    join: (tabId: string) => Promise<RoundtableSnapshot>
    leave: (tabId: string) => Promise<RoundtableSnapshot>
    reorder: (tabId: string, overId: string) => Promise<RoundtableSnapshot>
    /** 草稿：后写者胜出，主进程推进版本并广播到两个窗口。 */
    setDraft: (draft: string) => Promise<RoundtableSnapshot>
    detach: (point?: { screenX: number; screenY: number }) => Promise<RoundtableSnapshot>
    dock: () => Promise<RoundtableSnapshot>
    focus: () => Promise<RoundtableSnapshot>
    /** 标题栏拖出 / 拖回的会话意图（与卡片共用同一个「单鼠标」会话）。 */
    dragBegin: () => Promise<boolean>
    /** 拖回主窗口停靠位的 drop 被接受：按内部投放收尾，不重复归位。 */
    dragDropHandled: () => Promise<void>
    dragEnd: (point?: { screenX: number; screenY: number }) => Promise<void>
    onSnapshot: (listener: (snapshot: RoundtableSnapshot) => void) => () => void
  }
  /**
   * AI Workspace（Multi-AI）。自动化全部发生在主进程：这里只传意图
   * （问一句、停一下、看状态），拿回的也只是页面真实显示的结果。
   */
  aiChat: {
    statuses: () => Promise<AIPlatformStatus[]>
    ask: (input: { prompt: string; providers: AIProvider[] }) => Promise<{
      conversationId: string
      snapshot: AIChatTaskSnapshot
    }>
    cancel: () => Promise<void>
    lastTask: () => Promise<AIChatTaskSnapshot | null>
    openLogin: (provider: AIProvider) => Promise<void>
    viewURL: (provider: AIProvider) => Promise<string>
    conversations: (limit?: number) => Promise<AIConversationSummary[]>
    conversation: (id: string) => Promise<AIConversationDetail | null>
    deleteConversation: (id: string) => Promise<boolean>
    /** 广播当前任务快照（无任务时是 null）；主窗口与圆桌独立窗口都会收到。 */
    onChanged: (listener: (snapshot: AIChatTaskSnapshot | null) => void) => () => void
  }
  /**
   * 圆桌自由布局工作空间：布局唯一状态在主进程。坐标都是
   * 工作区局部坐标；渲染层表达意图并上报测量结果，原生视图由主进程摆放。
   */
  roundtableWorkspace: {
    enter: () => Promise<RoundtableSnapshot>
    exit: () => Promise<RoundtableSnapshot>
    layout: () => Promise<RoundtableLayoutSnapshot>
    move: (tabId: string, x: number, y: number) => Promise<RoundtableLayoutSnapshot>
    resize: (
      tabId: string,
      x: number,
      y: number,
      width: number,
      height: number,
      anchor?: 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
    ) => Promise<RoundtableLayoutSnapshot>
    front: (tabId: string) => Promise<RoundtableLayoutSnapshot>
    setSnap: (enabled: boolean) => Promise<RoundtableLayoutSnapshot>
    setWorkspaceSize: (width: number, height: number) => Promise<RoundtableLayoutSnapshot>
    setActive: (tabId: string) => Promise<RoundtableLayoutSnapshot>
    /** 面板内容区 rects（宿主窗口相对坐标）→ 主进程 setBounds 原生视图。 */
    reportBounds: (rects: Array<{ tabId: string; x: number; y: number; width: number; height: number }>) => Promise<void>
    /** 圆桌内直接新建网页（真实 WebCard + join + 默认布局）。 */
    addWeb: (url: string) => Promise<RoundtableSnapshot>
    /** 幽灵面板重开：新建真实标签并把原几何 rebind 到新 tabId。 */
    rebind: (oldTabId: string, url: string) => Promise<RoundtableLayoutSnapshot>
    onLayout: (listener: (snapshot: RoundtableLayoutSnapshot) => void) => () => void
  }
  /**
   * 圆桌真实 WebCard 问答：tabId 是参与者身份。
   * Renderer 只传 tabId 与问题文本；平台识别与执行全在主进程。
   */
  roundtableAI: {
    /** 把同一份问题并行发给所有「可自动交互」的成员（主进程筛选）。 */
    ask: (input: { prompt: string; participantTabIds: string[] }) => Promise<{
      conversationId: string
      snapshot: AIRoundtableTaskSnapshot
    }>
    cancel: () => Promise<void>
    /** 取消单个成员的任务（成员被移出圆桌时由主进程自动调用）。 */
    cancelParticipant: (tabId: string) => Promise<void>
    lastTask: () => Promise<AIRoundtableTaskSnapshot | null>
    /** 识别圆桌成员：平台、能力、登录态（成员卡的状态来源）。 */
    describe: (tabIds: string[]) => Promise<AIRoundtableParticipantStatus[]>
    /** 广播当前任务快照（无任务时是 null）；两个圆桌窗口都收到。 */
    onChanged: (listener: (snapshot: AIRoundtableTaskSnapshot | null) => void) => () => void
  }
  /** AI Agent 自动配置：检测 → 预览 → 用户确认后写入。 */
  agents: {
    detect: () => Promise<AgentDetection[]>
    plan: (kind: AgentKind) => Promise<AgentConfigPlan>
    apply: (input: {
      kind: AgentKind
      name: string
      scopes: McpScope[]
      replaceExisting: boolean
    }) => Promise<AgentApplyOutcome>
  }
  mcp: {
    listClients: () => Promise<McpClientInfo[]>
    createClient: (input: McpClientCreateInput) => Promise<McpClientCreated>
    revokeClient: (id: string) => Promise<McpClientInfo>
    bridgeStatus: () => Promise<McpBridgeStatus>
  }
  /**
   * 远程访问（Remote MCP，Phase 1.1B）。
   *
   * 只有「状态 / 启停 / 配对 / 忘记 / 解绑 / 诊断」这些能力，**没有 `call`**：
   * 远程调用只能由 Cloud 发起，本地不开手动触发入口。返回类型里没有
   * device_token、私钥、claim_secret，也没有请求参数与结果。
   */
  remote: {
    status: () => Promise<RemoteStatus>
    /** 开启前应由界面完成「授权范围确认」；主进程不接受 scope 入参。 */
    enable: () => Promise<RemoteStatus>
    disable: () => Promise<RemoteStatus>
    /** 只返回待确认信息（含 `confirmCode`），不含 claim_secret。 */
    register: () => Promise<RemoteRegistrationTicket>
    /** 用户确认待确认设备；成功后主进程已完成凭据领取与落盘。 */
    confirmRegistration: () => Promise<RemoteConfirmResult>
    /** 取消本次配对：本地清理 + 尽力撤销云端 pending 设备。 */
    cancelRegistration: () => Promise<RemoteCancelResult>
    forget: () => Promise<RemoteStatus>
    unbind: () => Promise<RemoteStatus>
    diagnose: () => Promise<RemoteDiagnosis>
    onChanged: (listener: (status: RemoteStatus) => void) => () => void
  }
  /**
   * 内置浏览器。
   *
   * 渲染层只操作「壳」：网页本身由主进程的 WebContentsView 绘制，**不在 React
   * DOM 里**。因此这里没有任何「读页面内容」的能力——只有导航、状态与几何。
   * 浮窗的显示状态跨空间常驻，不属于某个页面。
   */
  browser: {
    state: () => Promise<BrowserState>
    /** 打开浮窗：给了 url 就导航，否则恢复上次访问，再没有就停在初始页。 */
    open: (input?: BrowserOpenInput) => Promise<BrowserState>
    /** 隐藏但**不销毁**页面：登录态、滚动位置、播放进度都还在。 */
    hide: () => Promise<BrowserState>
    /** 关闭：销毁 WebContentsView，但保留持久化 Session 与上次访问地址。 */
    close: () => Promise<BrowserState>
    navigate: (input: string) => Promise<BrowserState>
    back: () => Promise<BrowserState>
    forward: () => Promise<BrowserState>
    reload: () => Promise<BrowserState>
    stop: () => Promise<BrowserState>
    /** 内容区在窗口里的矩形（CSS px）。原生 View 靠它对齐 React 外框。 */
    setBounds: (bounds: BrowserBounds) => Promise<void>
    /** 用系统默认浏览器打开当前页（用户主动触发，网页不能自己调）。 */
    openExternal: (url?: string) => Promise<void>
    /**
     * 回到起始页：只把 WebContentsView 藏起来，**不销毁**。
     * 当前网页的加载状态、滚动位置与 Session 都保留，再点书签直接继续。
     */
    showStart: () => Promise<BrowserState>
    /**
     * 从起始页恢复到**当前网页实例**。
     *
     * 与 `open({ url })` 不同：不调用 `loadURL()`，只把原生视图重新显示出来。
     * 页面不会重新导航，滚动位置、SPA 状态与 JS 内存状态都保留。
     * 没有可恢复的页面时原样返回当前状态。
     */
    showCurrentPage: () => Promise<BrowserState>
    /** 检测本机 Chrome 与可用 Profile（主进程解析路径，渲染层只拿名称）。 */
    detectChrome: () => Promise<ChromeDetection>
    /** 预览某个 Profile 的书签数量；不写库。 */
    previewChromeBookmarks: (profileId: string) => Promise<BookmarkPreview>
    /** 用户确认后导入：非破坏性合并进本地书签库。 */
    importChromeBookmarks: (profileId: string) => Promise<BookmarkImportResult>
    /** BrewPhase 当前的书签树（本地，不参与设备同步）。 */
    bookmarks: () => Promise<BookmarkTree>
    /** 导航、加载、标题、能力位变化时广播整份快照。 */
    onChanged: (listener: (state: BrowserState) => void) => () => void
  }
  /**
   * Chrome Companion：Desktop 侧只提供「状态 / 安装 / 卸载」三个管理动作。
   * 网页内容从 Native Messaging 进来，不经过 Renderer——这里没有任何
   * 「代写记录」的通道，扩展也不能借它绕过应用服务。
   */
  chrome: {
    status: () => Promise<ChromeCompanionStatus>
    /** 幂等：复制 Host、写 host-config、注册 Chrome Native Messaging manifest。 */
    install: () => Promise<ChromeCompanionInstallResult>
    uninstall: () => Promise<ChromeCompanionInstallResult>
    /** 本地 IPC 自检（hello + PING）；不代表 Chrome 已加载扩展。 */
    selfTest: () => Promise<ChromeSelfTestResult>
  }
  /**
   * AI Card Workspace Bridge：本地工作区登记、卡片绑定、只读
   * 文件访问与上下文打包。文件访问只接受 workspaceId + 相对路径；目录
   * 选择对话框在主进程弹出。数据变了走 `app.onChanged('localWorkspaces')`。
   */
  localWorkspace: {
    list: () => Promise<LocalWorkspace[]>
    /** 弹系统目录选择对话框；canceled = 用户取消。 */
    add: () => Promise<{ ok: true; workspace: LocalWorkspace } | { ok: false; canceled: boolean; error?: string }>
    rename: (id: string, name: string) => Promise<LocalWorkspace>
    /** 只删除授权登记；真实文件夹不动。 */
    remove: (id: string) => Promise<void>
    /** 卡片绑定（tabId → workspaceId）。missing=true = 绑定的工作区已被删除。 */
    binding: (tabId: string) => Promise<CardWorkspaceBinding>
    setBinding: (tabId: string, workspaceId: string | null) => Promise<CardWorkspaceBinding>
    /** 按目录列表（不递归）；忽略规则与条目上限在主进程。 */
    listFiles: (workspaceId: string, relativePath: string) => Promise<WorkspaceFileListing>
    readFile: (workspaceId: string, relativePath: string) => Promise<WorkspaceFileContent>
    /** 文件名包含匹配（大小写不敏感）。 */
    search: (workspaceId: string, query: string) => Promise<WorkspaceSearchResult>
    /** 打包上下文（含 formattedText；不含工作区绝对路径）。 */
    buildContext: (workspaceId: string, relativePaths: string[]) => Promise<ContextPackage>
  }
  /**
   * AI Reply Intelligence：回复导入 / 分类 / 操作草稿。
   * 剪贴板只在用户点击「从剪贴板导入」时由主进程读取一次——没有监听
   * 或轮询通道。解析是本地规则，不调用模型、不执行任何内容。
   */
  replyIntelligence: {
    /** 剪贴板一次性读取 + 导入；剪贴板为空时报错。 */
    captureFromClipboard: (tabId: string) => Promise<ReplyDetail>
    /** 手动粘贴导入。 */
    captureFromPaste: (tabId: string, content: string) => Promise<ReplyDetail>
    list: (limit?: number) => Promise<CapturedReply[]>
    detail: (id: string) => Promise<ReplyDetail>
    /** 删除回复：分段与草稿一并删除（来源关系结束）。 */
    remove: (id: string) => Promise<void>
    /** 用户改分类 / 内容（user_edited 置真，解析器不再覆盖）。 */
    updateSegment: (
      id: string,
      categories: ReplyCategory[],
      content?: string
    ) => Promise<ReplySegment>
    removeSegment: (id: string) => Promise<void>
    /** 从分段（或整条回复）创建操作草稿：来源与工作区绑定一并保存。 */
    createDraft: (input: { replyId: string; segmentId?: string | null }) => Promise<ActionDraft>
    updateDraft: (
      id: string,
      patch: {
        title?: string
        description?: string
        workingDirectory?: string
        riskLevel?: ActionRiskLevel
      }
    ) => Promise<ActionDraft>
    removeDraft: (id: string) => Promise<void>
    listDrafts: (replyId: string | null, limit?: number) => Promise<ActionDraft[]>
  }
  /**
   * 数据目录：`brewphase.db` 与 `media/` 的位置。切换后需要重启；
   * 迁移只复制、不删除原目录，失败不改配置。
   */
  dataLocation: {
    status: () => Promise<DataLocationStatus>
    choose: () => Promise<DataLocationChangeResult>
    reset: () => Promise<DataLocationChangeResult>
    relaunch: () => Promise<void>
  }
}

/**
 * 协议/存储层的契约版本。**不含应用版本**——那的事实来源是
 * `package.json` 的 `version`（`app.getVersion()`），见 `version.ts` 的说明；
 * 硬编码副本曾在 0.2.0 发版时漂移。
 */
export const CONTRACT_VERSIONS = {
  db: DB_SCHEMA_VERSION,
  sync: SYNC_PROTOCOL_VERSION
} as const
