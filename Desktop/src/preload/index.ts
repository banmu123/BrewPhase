import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '../shared/contracts/validation/ipc'
import {
  BROWSER_CHANGED_CHANNEL,
  BROWSER_DRAG_CHANNEL,
  BROWSER_PREVIEW_CHANNEL,
  type BrowserDragFrame,
  type BrowserPreviewEvent,
  type BrowserState
} from '../shared/contracts/browser'
import {
  ROUNDTABLE_CHANGED_CHANNEL,
  ROUNDTABLE_LAYOUT_CHANGED_CHANNEL,
  type RoundtableSnapshot
} from '../shared/roundtable'
import { ROUNDTABLE_AI_TASK_CHANGED_CHANNEL } from '../shared/contracts/roundtable-ai'
import { ROUNDTABLE_RELAY_CHANGED_CHANNEL } from '../shared/contracts/roundtable-relay'
import { ACCOUNT_CHANGED_CHANNEL } from '../shared/contracts/account'
import { UPDATE_CHANGED_CHANNEL, type UpdateState } from '../shared/contracts/update'
import { REMOTE_CHANNELS, type RemoteStatus } from '../shared/contracts/remote'
import {
  REMOTE_WRITE_INVALIDATED_CHANNEL,
  REMOTE_WRITE_PROPOSAL_CHANNEL,
  type RemoteWriteInvalidatedEvent,
  type RemoteWriteProposal
} from '../shared/contracts/remote-write'
import {
  CANVAS_ACTIVITY_PUSH_CHANNEL,
  canvasActivityEventSchema,
  type CanvasActivityEvent
} from '../shared/contracts'
import type { RendererApi } from '../shared/contracts'

/**
 * Renderer 与主进程之间**唯一的桥**。
 *
 * 逐条列出能力，不暴露 `ipcRenderer` 本身：renderer 只能调用这里出现的函数，
 * 也就无法构造任意通道名去试探主进程。参数校验在主进程再做一次——preload 里
 * 的 TypeScript 类型只是开发期约束，运行时不算数。
 */
const invoke = (channel: string, payload?: unknown) => ipcRenderer.invoke(channel, payload)

const api: RendererApi = {
  app: {
    info: () => invoke(IPC.appInfo),
    // 轻量菜单入口（Windows/Linux）：弹出主进程的应用菜单，快捷键随之可用。
    popupMenu: () => invoke(IPC.appPopupMenu),
    // Studio Home 只读：最近工作上下文。
    studioList: () => invoke(IPC.workContextsStudio),
    // 外观：只报明暗，窗口底色与标题栏配色由主进程映射。
    setAppearance: (appearance) => invoke(IPC.appThemeAppearance, appearance),
    // 主进程写剪贴板：浮窗 / 圆桌面板可能没有焦点，navigator.clipboard 会拒绝。
    copyText: (text) => invoke(IPC.clipboardCopy, { text }),
    onChanged: (listener) => {
      const wrapped = (_event: unknown, domain: string) => listener(domain as never)
      ipcRenderer.on('app:changed', wrapped)
      return () => ipcRenderer.removeListener('app:changed', wrapped)
    }
  },
  // Personal Direction：确认草稿只走这一组通道，MCP 侧没有对应能力。
  direction: {
    overview: () => invoke(IPC.directionOverview),
    saveCurrentState: (draft) => invoke(IPC.directionSaveCurrentState, draft),
    confirmCurrentState: (id) => invoke(IPC.directionConfirmCurrentState, { id }),
    createDirection: (input) => invoke(IPC.directionCreateDirection, input),
    updateDirection: (id, expectedUpdatedAt, patch) =>
      invoke(IPC.directionUpdateDirection, { id, expectedUpdatedAt, patch }),
    deleteDirection: (id) => invoke(IPC.directionDeleteDirection, { id }),
    createStage: (input) => invoke(IPC.directionCreateStage, input),
    updateStage: (id, expectedUpdatedAt, patch) =>
      invoke(IPC.directionUpdateStage, { id, expectedUpdatedAt, patch }),
    deleteStage: (id) => invoke(IPC.directionDeleteStage, { id }),
    resolveProposal: (kind, id, action) => invoke(IPC.directionResolveProposal, { kind, id, action })
  },
  // 可拆卸浏览器窗口：拖动归属由主进程裁定，这里只报意图与坐标。
  browserTabs: {
    create: () => invoke(IPC.browserCreateTab),
    createShelfTab: () => invoke(IPC.browserCreateShelfTab),
    activate: (tabId) => invoke(IPC.browserActivateTab, { tabId }),
    closeTab: (tabId) => invoke(IPC.browserCloseTab, { tabId }),
    navigate: (tabId, input) => invoke(IPC.browserNavigateTab, { tabId, input }),
    reorder: (tabId, beforeTabId) => invoke(IPC.browserReorderTab, { tabId, beforeTabId }),
    resolveDrop: (tabId, screenX, screenY) => invoke(IPC.browserResolveDrop, { tabId, screenX, screenY }),
    detach: (tabId, screenX, screenY) => invoke(IPC.browserDetachTab, { tabId, screenX, screenY }),
    recall: (tabId) => invoke(IPC.browserRecallTab, { tabId }),
    dragProbe: (screenX, screenY) => invoke(IPC.browserDragProbe, { screenX, screenY }),
    reattach: (tabId) => invoke(IPC.browserReattach, { tabId }),
    floatActivate: (windowId, tabId) => invoke(IPC.browserFloatActivate, { windowId, tabId }),
    floatBounds: (windowId, bounds) => invoke(IPC.browserFloatBounds, { windowId, bounds }),
  },
  // 缩略图：只收主进程采集好的本地 data URL，Renderer 不接触页面内容。
  browserPreviews: {
    list: () => invoke(IPC.browserPreviewList),
    get: (tabId) => invoke(IPC.browserPreviewGet, { tabId }),
    request: (tabId) => invoke(IPC.browserPreviewRequest, { tabId }),
    onChanged: (listener) => {
      const wrapped = (_event: unknown, payload: BrowserPreviewEvent) => listener(payload)
      ipcRenderer.on(BROWSER_PREVIEW_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(BROWSER_PREVIEW_CHANNEL, wrapped)
    }
  },
  // 拖拽会话：只报三个意图；「窗口外」判定在主进程轮询系统光标。
  browserDrag: {
    begin: (tabId) => invoke(IPC.browserDragBegin, { tabId }),
    dropHandled: (tabId) => invoke(IPC.browserDragDropHandled, { tabId }),
    end: (tabId, point) => invoke(IPC.browserDragEnd, { tabId, screenX: point?.screenX, screenY: point?.screenY }),
    onFrame: (listener) => {
      const wrapped = (_event: unknown, frame: BrowserDragFrame) => listener(frame)
      ipcRenderer.on(BROWSER_DRAG_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(BROWSER_DRAG_CHANNEL, wrapped)
    }
  },
  // AI 圆桌：主进程唯一状态；这里只转发意图与快照。
  roundtable: {
    state: () => invoke(IPC.roundtableState),
    join: (tabId) => invoke(IPC.roundtableJoin, { tabId }),
    leave: (tabId) => invoke(IPC.roundtableLeave, { tabId }),
    reorder: (tabId, overId) => invoke(IPC.roundtableReorder, { tabId, overId }),
    setDraft: (draft) => invoke(IPC.roundtableSetDraft, { draft }),
    detach: (point) =>
      invoke(IPC.roundtableDetach, point ? { screenX: point.screenX, screenY: point.screenY } : undefined),
    dock: () => invoke(IPC.roundtableDock),
    focus: () => invoke(IPC.roundtableFocus),
    dragBegin: () => invoke(IPC.roundtableDragBegin),
    dragDropHandled: () => invoke(IPC.roundtableDragDropHandled),
    dragEnd: (point) =>
      invoke(IPC.roundtableDragEnd, point ? { screenX: point.screenX, screenY: point.screenY } : undefined),
    onSnapshot: (listener) => {
      const wrapped = (_event: unknown, snapshot: RoundtableSnapshot) => listener(snapshot)
      ipcRenderer.on(ROUNDTABLE_CHANGED_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(ROUNDTABLE_CHANGED_CHANNEL, wrapped)
    }
  },
  // AI Workspace：Multi-AI 并行提问。自动化全在主进程，这里只有意图。
  aiChat: {
    statuses: () => invoke(IPC.aiChatStatus),
    ask: (input) => invoke(IPC.aiChatAsk, input),
    cancel: () => invoke(IPC.aiChatCancel),
    lastTask: () => invoke(IPC.aiChatLastTask),
    openLogin: (provider) => invoke(IPC.aiChatOpenLogin, provider),
    viewURL: (provider) => invoke(IPC.aiChatViewURL, provider),
    conversations: () => invoke(IPC.aiChatConversations),
    conversation: (id) => invoke(IPC.aiChatConversation, { id }),
    deleteConversation: (id) => invoke(IPC.aiChatDeleteConversation, { id }),
    onChanged: (listener) => {
      const channel = IPC.aiChatStatus + ':changed'
      const wrapped = (_event: unknown, payload: unknown) => listener(payload as never)
      // removeListener（而不是 removeAllListeners）：同一窗口里可能有多个
      // 订阅者（圆桌与 Multi-AI），退订一个不能牵连其他。
      ipcRenderer.on(channel, wrapped)
      return () => ipcRenderer.removeListener(channel, wrapped)
    }
  },
  // 圆桌真实 WebCard 问答：tabId 是参与者身份。
  // Renderer 只传 tabId 与文本；识别、解析与执行全在主进程。
  roundtableAI: {
    ask: (input) => invoke(IPC.roundtableAIAsk, input),
    cancel: () => invoke(IPC.roundtableAICancel),
    cancelParticipant: (tabId) => invoke(IPC.roundtableAICancelParticipant, { tabId }),
    lastTask: () => invoke(IPC.roundtableAILastTask),
    describe: (tabIds) => invoke(IPC.roundtableAIDescribe, { tabIds }),
    onChanged: (listener) => {
      const wrapped = (_event: unknown, payload: unknown) => listener(payload as never)
      ipcRenderer.on(ROUNDTABLE_AI_TASK_CHANGED_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(ROUNDTABLE_AI_TASK_CHANGED_CHANNEL, wrapped)
    }
  },
  // GPT ↔ Claude 交叉互答（固定三轮）。进度广播到两个圆桌窗口。
  roundtableRelay: {
    start: (input) => invoke(IPC.roundtableRelayStart, input),
    cancel: () => invoke(IPC.roundtableRelayCancel),
    last: () => invoke(IPC.roundtableRelayLast),
    onChanged: (listener) => {
      const wrapped = (_event: unknown, payload: unknown) => listener(payload as never)
      ipcRenderer.on(ROUNDTABLE_RELAY_CHANGED_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(ROUNDTABLE_RELAY_CHANGED_CHANNEL, wrapped)
    }
  },
  // 圆桌自由布局工作空间：布局唯一状态在主进程；渲染层
  // 表达意图（拖动 / 缩放 / 置顶 / 添加网页）并上报测量到的面板 rects。
  roundtableWorkspace: {
    enter: () => invoke(IPC.roundtableWorkspaceEnter),
    exit: () => invoke(IPC.roundtableWorkspaceExit),
    layout: () => invoke(IPC.roundtableLayoutGet),
    move: (tabId, x, y) => invoke(IPC.roundtableLayoutMove, { tabId, x, y }),
    resize: (tabId, x, y, width, height, anchor) =>
      invoke(IPC.roundtableLayoutResize, { tabId, x, y, width, height, anchor }),
    front: (tabId) => invoke(IPC.roundtableLayoutFront, { tabId }),
    setSnap: (enabled) => invoke(IPC.roundtableLayoutSnap, { enabled }),
    setWorkspaceSize: (width, height) => invoke(IPC.roundtableLayoutWorkspaceSize, { width, height }),
    setActive: (tabId) => invoke(IPC.roundtableLayoutActive, { tabId }),
    reportBounds: (rects) => invoke(IPC.roundtablePanelBounds, { rects }),
    setPopoverGuard: (active) => invoke(IPC.roundtablePopoverGuard, { active }),
    addWeb: (url) => invoke(IPC.roundtableAddWeb, { url }),
    /** 幽灵面板重开：新建真实标签并把原几何 rebind 到新 tabId。 */
    rebind: (oldTabId, url) => invoke(IPC.roundtableLayoutRebind, { oldTabId, url }),
    onLayout: (listener) => {
      const wrapped = (_event: unknown, payload: unknown) => listener(payload as never)
      ipcRenderer.on(ROUNDTABLE_LAYOUT_CHANGED_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(ROUNDTABLE_LAYOUT_CHANGED_CHANNEL, wrapped)
    }
  },
  // AI Agent 自动配置：目标路径由主进程解析，这里只传类型与 scope。
  agents: {
    detect: () => invoke(IPC.agentsDetect),
    plan: (kind) => invoke(IPC.agentsPlan, { kind }),
    apply: (input) => invoke(IPC.agentsApply, input)
  },
  coffee: {
    listBeans: () => invoke(IPC.beansList),
    createBean: (draft) => invoke(IPC.beanCreate, draft),
    updateBean: (id, draft) => invoke(IPC.beanUpdate, { id, draft }),
    deleteBean: (id) => invoke(IPC.beanDelete, { id }),
    listBrews: (beanId) => invoke(IPC.brewsList, { beanId }),
    createBrew: (draft) => invoke(IPC.brewCreate, draft),
    updateBrew: (id, draft) => invoke(IPC.brewUpdate, { id, draft }),
    deleteBrew: (id) => invoke(IPC.brewDelete, { id }),
    listTastings: (beanId) => invoke(IPC.tastingsList, { beanId }),
    listPhaseRules: () => invoke(IPC.phaseRulesList),
    listCoffeeLogs: () => invoke(IPC.coffeeLogsList),
    createCoffeeLog: (draft) => invoke(IPC.coffeeLogCreate, draft),
    updateCoffeeLog: (id, draft) => invoke(IPC.coffeeLogUpdate, { id, draft }),
    deleteCoffeeLog: (id) => invoke(IPC.coffeeLogDelete, { id })
  },
  records: {
    list: (query) => invoke(IPC.recordsList, query),
    get: (id) => invoke(IPC.recordGet, { id }),
    create: (draft) => invoke(IPC.recordCreate, draft),
    update: (id, draft) => invoke(IPC.recordUpdate, { id, draft }),
    remove: (id) => invoke(IPC.recordDelete, { id }),
    listTags: () => invoke(IPC.tagsList),
    createTag: (name) => invoke(IPC.tagCreate, { name }),
    importImage: () => invoke(IPC.recordImportImage),
    resolveMetadata: (id, force = false) => invoke(IPC.recordResolveMetadata, { id, force }),
    // `version` 只进查询串：主进程按 pathname 取文件名，不解析 query。
    mediaUrl: (fileName: string, version?: number) =>
      `bpmedia://media/${encodeURIComponent(fileName)}${version ? `?v=${version}` : ''}`,
    onMetadataUpdated: (listener) => {
      const wrapped = () => listener()
      ipcRenderer.on('records:metadata-updated', wrapped)
      return () => ipcRenderer.removeListener('records:metadata-updated', wrapped)
    }
  },
  sync: {
    status: () => invoke(IPC.syncStatus),
    enable: (enabled) => invoke(IPC.syncEnable, enabled),
    startPairing: () => invoke(IPC.syncStartPairing),
    revokeDevice: (id) => invoke(IPC.syncRevokeDevice, { id }),
    wipeData: () => invoke(IPC.syncWipeData),
    conflicts: () => invoke(IPC.syncConflicts),
    resolveConflict: (id, resolution) => invoke(IPC.syncResolveConflict, { id, resolution }),
    onChanged: (listener) => {
      const wrapped = () => listener()
      ipcRenderer.on('sync:changed', wrapped)
      return () => ipcRenderer.removeListener('sync:changed', wrapped)
    }
  },
  // Cloud Account：只传 provider 名字。授权码 / state / PKCE / Token 都在
  // 主进程内部流转，这条桥没有任何「提交 code 或 token」的入口。
  account: {
    status: () => invoke(IPC.accountStatus),
    login: (provider) => invoke(IPC.accountLogin, { provider }),
    cancelLogin: () => invoke(IPC.accountCancelLogin),
    refresh: () => invoke(IPC.accountRefresh),
    signOut: () => invoke(IPC.accountSignOut),
    onChanged: (listener) => {
      const wrapped = (_event: unknown, payload: unknown) => listener(payload as never)
      ipcRenderer.on(ACCOUNT_CHANGED_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(ACCOUNT_CHANGED_CHANNEL, wrapped)
    }
  },
  canvas: {
    list: () => invoke(IPC.canvasesList),
    create: (name, note = '') => invoke(IPC.canvasCreate, { name, note }),
    remove: (id) => invoke(IPC.canvasDelete, { id }),
    nodes: (canvasId) => invoke(IPC.canvasNodes, { canvasId }),
    edges: (canvasId) => invoke(IPC.canvasEdges, { canvasId }),
    createEdge: (canvasId, fromNodeId, toNodeId, relationshipType) =>
      invoke(IPC.canvasEdgeCreate, { canvasId, fromNodeId, toNodeId, relationshipType }),
    removeEdge: (canvasId, fromNodeId, toNodeId) =>
      invoke(IPC.canvasEdgeRemove, { canvasId, fromNodeId, toNodeId }),
    addNode: (canvasId, recordId) => invoke(IPC.canvasNodeAdd, { canvasId, recordId }),
    moveNode: (id, positionX, positionY) => invoke(IPC.canvasNodeMove, { id, positionX, positionY }),
    resizeNode: (id, width, height) => invoke(IPC.canvasNodeResize, { id, width, height }),
    annotateNode: (id, annotation) => invoke(IPC.canvasNodeAnnotate, { id, annotation }),
    removeNode: (id) => invoke(IPC.canvasNodeRemove, { id }),
    rename: (id, name) => invoke(IPC.canvasRename, { id, name }),
    notes: (canvasId) => invoke(IPC.canvasNotes, { canvasId }),
    createNote: (canvasId, positionX, positionY) => invoke(IPC.canvasNoteCreate, { canvasId, positionX, positionY }),
    updateNote: (note) => invoke(IPC.canvasNoteUpdate, note),
    removeNote: (id) => invoke(IPC.canvasNoteRemove, { id }),
    strokes: (canvasId) => invoke(IPC.canvasStrokes, { canvasId }),
    saveStroke: (stroke) => invoke(IPC.canvasStrokeSave, stroke),
    removeStroke: (id) => invoke(IPC.canvasStrokeRemove, { id }),
    journeys: (canvasId) => invoke(IPC.canvasJourneys, { canvasId }),
    addJourney: (canvasId, journeyId) => invoke(IPC.canvasJourneyAdd, { canvasId, journeyId }),
    moveJourney: (canvasId, journeyId, positionX, positionY) =>
      invoke(IPC.canvasJourneyMove, { canvasId, journeyId, positionX, positionY }),
    moveJourneyEvent: (canvasId, eventId, positionX, positionY) =>
      invoke(IPC.canvasJourneyEventMove, { canvasId, eventId, positionX, positionY }),
    collapseJourney: (canvasId, journeyId, collapsed) =>
      invoke(IPC.canvasJourneyCollapse, { canvasId, journeyId, collapsed }),
    removeJourney: (canvasId, journeyId) =>
      invoke(IPC.canvasJourneyRemove, { canvasId, journeyId }),
    /**
     * Canvas Activity（Phase 1）：MCP 写操作的事实事件。推送载荷在 preload
     * 过一次 zod（入站契约校验），无效载荷直接丢弃、不进 Renderer 状态。
     */
    recentActivity: (canvasId: string) => invoke(IPC.canvasActivityRecent, { canvasId }),
    onActivity: (listener: (event: CanvasActivityEvent) => void) => {
      const wrapped = (_event: unknown, payload: unknown): void => {
        const parsed = canvasActivityEventSchema.safeParse(payload)
        if (parsed.success) listener(parsed.data)
      }
      ipcRenderer.on(CANVAS_ACTIVITY_PUSH_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(CANVAS_ACTIVITY_PUSH_CHANNEL, wrapped)
    }
  },
  /**
   * Agent Journey。全部走 `agent-journeys:*` / `agent-journey:*`
   * 通道——**没有**任何通道能改 Agent 原始事件内容，笔记与关系是独立表。
   */
  agentJourneys: {
    list: (query = {}) => invoke(IPC.agentJourneysList, query),
    get: (journeyId) => invoke(IPC.agentJourneyGet, { journeyId }),
    createNote: (journeyId, body, eventId = null) =>
      invoke(IPC.agentJourneyNoteCreate, { journeyId, body, eventId }),
    updateNote: (id, body) => invoke(IPC.agentJourneyNoteUpdate, { id, body }),
    removeNote: (id) => invoke(IPC.agentJourneyNoteRemove, { id }),
    createLink: (input) => invoke(IPC.agentJourneyLinkCreate, input),
    removeLink: (id) => invoke(IPC.agentJourneyLinkRemove, { id }),
    /** 绑定 / 换绑 / 解绑（null = 解绑），返回更新后的卡片。 */
    bindWorkspace: (journeyId, workspaceId) =>
      invoke(IPC.agentJourneyWorkspaceBind, { journeyId, workspaceId }),
    /** 只读证据查询（快照 + 文件级变化摘要；不含 Diff 正文）。 */
    evidence: (journeyId) => invoke(IPC.agentJourneyEvidence, { journeyId }),
    /** 按需取单文件 Diff Artifact（正文唯一读取入口）。 */
    evidenceArtifact: (journeyId, snapshotId, fileId) =>
      invoke(IPC.agentJourneyEvidenceArtifact, { journeyId, snapshotId, fileId })
  },
  mcp: {
    listClients: () => invoke(IPC.mcpClientsList),
    createClient: (input) => invoke(IPC.mcpClientCreate, input),
    revokeClient: (id) => invoke(IPC.mcpClientRevoke, { id }),
    bridgeStatus: () => invoke(IPC.mcpBridgeStatus)
  },
  /**
   * 远程访问（Remote MCP）。
   *
   * 七个通道，**全部无入参**，返回 `RemoteStatus` / `RemoteDiagnosis`。
   * 这里刻意没有 `call`：远程调用只能由 Cloud 发起，本地不开手动触发入口。
   * 返回值里没有 device_token、私钥、claim_secret，也没有参数与结果——
   * 这些连 Renderer 的类型都不该知道。
   */
  // Remote 写入提案：只转发「看 / 确认 / 拒绝」，没有 propose。
  remoteWrite: {
    list: () => invoke(IPC.remoteWriteList),
    // P2-B2B-4.3：终态摘要（只读），用于失败卡片与重载恢复。
    listRecent: () => invoke(IPC.remoteWriteListRecent),
    confirm: (proposalId: string) => invoke(IPC.remoteWriteConfirm, { proposalId }),
    // P2-B2B-5.3C.1：只读控制面状态（四态，含 unknown）。
    control: () => invoke(IPC.remoteWriteControl),
    // P2-B2B-5.5A：撤销语义知情确认。查询只读；accept 由用户点击触发，
    // 主进程写入 state.json（绑定账户 + 版本），渲染层无法伪造。
    contract: () => invoke(IPC.remoteWriteContract),
    acceptContract: () => invoke(IPC.remoteWriteAcceptContract),
    // 撤回确认：清记录 + 暂停远程访问（没有确认就不允许出站）。
    revokeContract: () => invoke(IPC.remoteWriteRevokeContract),
    reject: (proposalId: string) => invoke(IPC.remoteWriteReject, { proposalId }),
    onProposal: (listener: (proposal: RemoteWriteProposal) => void) => {
      const wrapped = (_event: unknown, proposal: RemoteWriteProposal) => listener(proposal)
      ipcRenderer.on(REMOTE_WRITE_PROPOSAL_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(REMOTE_WRITE_PROPOSAL_CHANNEL, wrapped)
    },
    /**
     * 提案失效（P2-B2B-3.2）：Cloud 关闭写入 / Grant 撤销 / 设备撤销 / 换账号。
     * 渲染层据此把卡片切到终态并禁用确认——**不**依赖下一次 list() 才发现。
     */
    onInvalidated: (listener: (event: RemoteWriteInvalidatedEvent) => void) => {
      const wrapped = (_event: unknown, payload: RemoteWriteInvalidatedEvent) => listener(payload)
      ipcRenderer.on(REMOTE_WRITE_INVALIDATED_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(REMOTE_WRITE_INVALIDATED_CHANNEL, wrapped)
    }
  },
  remote: {
    status: () => invoke(IPC.remoteStatus),
    enable: () => invoke(IPC.remoteEnable),
    disable: () => invoke(IPC.remoteDisable),
    register: () => invoke(IPC.remoteRegister),
    confirmRegistration: () => invoke(IPC.remoteConfirmRegistration),
    cancelRegistration: () => invoke(IPC.remoteCancelRegistration),
    forget: () => invoke(IPC.remoteForget),
    unbind: () => invoke(IPC.remoteUnbind),
    diagnose: () => invoke(IPC.remoteDiagnose),
    onChanged: (handler: (status: RemoteStatus) => void) => {
      const listener = (_event: unknown, status: RemoteStatus): void => handler(status)
      ipcRenderer.on(REMOTE_CHANNELS.changed, listener)
      return () => {
        ipcRenderer.removeListener(REMOTE_CHANNELS.changed, listener)
      }
    }
  },
  /**
   * 内置浏览器。网页由主进程的 WebContentsView 绘制，这里只有「壳」的操作：
   * 导航、几何与状态。没有任何读取页面内容、Cookie 或登录凭据的通道。
   */
  browser: {
    state: () => invoke(IPC.browserState),
    open: (input) => invoke(IPC.browserOpen, input ?? {}),
    hide: () => invoke(IPC.browserHide),
    close: () => invoke(IPC.browserClose),
    navigate: (input) => invoke(IPC.browserNavigate, { input }),
    back: () => invoke(IPC.browserBack),
    forward: () => invoke(IPC.browserForward),
    reload: () => invoke(IPC.browserReload),
    stop: () => invoke(IPC.browserStop),
    setBounds: async (bounds) => {
      await invoke(IPC.browserSetBounds, bounds)
    },
    openExternal: async (url) => {
      await invoke(IPC.browserOpenExternal, url ? { url } : {})
    },
    showStart: () => invoke(IPC.browserShowStart),
    showCurrentPage: () => invoke(IPC.browserShowCurrent),
    // 只传 Profile 目录名：preload 不构造路径，主进程也不接受路径。
    detectChrome: () => invoke(IPC.browserChromeDetect),
    previewChromeBookmarks: (profileId) => invoke(IPC.browserBookmarksPreview, { profileId }),
    importChromeBookmarks: (profileId) => invoke(IPC.browserBookmarksImport, { profileId }),
    bookmarks: () => invoke(IPC.browserBookmarksTree),
    onChanged: (listener) => {
      const wrapped = (_event: unknown, state: BrowserState) => listener(state)
      ipcRenderer.on(BROWSER_CHANGED_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(BROWSER_CHANGED_CHANNEL, wrapped)
    }
  },
  chrome: {
    status: () => invoke(IPC.chromeStatus),
    install: () => invoke(IPC.chromeInstall),
    uninstall: () => invoke(IPC.chromeUninstall),
    selfTest: () => invoke(IPC.chromeSelfTest)
  },
  dataLocation: {
    status: () => invoke(IPC.dataLocationStatus),
    choose: () => invoke(IPC.dataLocationChoose),
    reset: () => invoke(IPC.dataLocationReset),
    relaunch: () => invoke(IPC.dataLocationRelaunch)
  },
  // AI Reply Intelligence：回复导入 / 分类 / 草稿。剪贴板只在
  // captureFromClipboard 里由主进程读取一次，没有监听通道。
  replyIntelligence: {
    captureFromClipboard: (tabId) => invoke(IPC.replyCaptureClipboard, { tabId }),
    captureFromPaste: (tabId, content) => invoke(IPC.replyCapturePaste, { tabId, content }),
    list: (limit?: number) => invoke(IPC.replyList, { limit }),
    detail: (id) => invoke(IPC.replyGet, { id }),
    remove: (id) => invoke(IPC.replyRemove, { id }),
    updateSegment: (id, categories, content) =>
      invoke(IPC.replySegmentUpdate, { id, categories, content }),
    removeSegment: (id) => invoke(IPC.replySegmentRemove, { id }),
    createDraft: (input) => invoke(IPC.replyDraftCreate, input),
    updateDraft: (id, patch) => invoke(IPC.replyDraftUpdate, { id, ...patch }),
    removeDraft: (id) => invoke(IPC.replyDraftRemove, { id }),
    listDrafts: (replyId, limit) => invoke(IPC.replyDraftList, { replyId, limit })
  },
  // AI Card Workspace Bridge：本地工作区 + 卡片绑定 + 只读文件访问。
  // 只传 workspaceId 与相对路径——渲染层没有传任意绝对路径的口子。
  localWorkspace: {
    list: () => invoke(IPC.workspaceList),
    add: () => invoke(IPC.workspaceAdd),
    rename: (id, name) => invoke(IPC.workspaceRename, { id, name }),
    remove: (id) => invoke(IPC.workspaceRemove, { id }),
    binding: (tabId) => invoke(IPC.workspaceBindingGet, { tabId }),
    setBinding: (tabId, workspaceId) => invoke(IPC.workspaceBindingSet, { tabId, workspaceId }),
    listFiles: (workspaceId, relativePath) =>
      invoke(IPC.workspaceFilesList, { workspaceId, relativePath }),
    readFile: (workspaceId, relativePath) =>
      invoke(IPC.workspaceFileRead, { workspaceId, relativePath }),
    search: (workspaceId, query) => invoke(IPC.workspaceSearch, { workspaceId, query }),
    buildContext: (workspaceId, relativePaths) =>
      invoke(IPC.workspaceContextBuild, { workspaceId, relativePaths })
  },
  // 应用更新：状态由主进程唯一持有；这里只转发意图，不传地址、不传路径。
  update: {
    state: () => invoke(IPC.updateState),
    check: (force?: boolean) => invoke(IPC.updateCheck, { force: force === true }),
    download: () => invoke(IPC.updateDownload),
    openRelease: () => invoke(IPC.updateOpenRelease),
    onChanged: (listener) => {
      const wrapped = (_event: unknown, state: UpdateState) => listener(state)
      ipcRenderer.on(UPDATE_CHANGED_CHANNEL, wrapped)
      return () => ipcRenderer.removeListener(UPDATE_CHANGED_CHANNEL, wrapped)
    }
  }
}

contextBridge.exposeInMainWorld('brewphase', api)
