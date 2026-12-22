import { app, BrowserWindow, clipboard, ipcMain, Menu, shell, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import type { UpdateService } from '../update/update-service'
import { IPC, ipcRequestSchemas } from '../../shared/contracts/validation/ipc'
import type { DatabaseHandle } from '../database/client'
import {
  createBean,
  createBrew,
  deleteBean,
  deleteBrew,
  listBeans,
  listBrews,
  listPhaseRules,
  listTastings,
  seedPhaseRulesIfEmpty,
  updateBean,
  updateBrew
} from '../database/repositories/coffee'
import type { McpClientService } from '../application/authorization/permission-service'
import type { RecordService } from '../application/records/record-service'
import type { CoffeeLogService } from '../application/coffee/coffee-log-service'
import type { WorkContextService } from '../application/work-context/work-context-service'
import type { CanvasService } from '../application/canvas/canvas-service'
import type { CanvasActivityHub } from '../application/events/canvas-activity-hub'
import type { AgentJourneyService } from '../application/agent-journey/agent-journey-service'
import type { WorkspaceEvidenceService } from '../application/agent-journey/workspace-evidence-service'
import type { McpBridgeStatus } from '../../shared/contracts/mcp'
import {
  addNode,
  resizeNode,
  setAnnotation,
  createCanvas,
  createNote,
  deleteCanvas,
  listCanvases,
  listNodes,
  listNotes,
  listStrokes,
  moveNode,
  removeNode,
  removeNote,
  removeStroke,
  renameCanvas,
  saveStroke,
  updateNote
} from '../database/repositories/canvas'
import { linkNodes, listEdges, unlinkNodes } from '../database/repositories/canvas-edge'
import { importImageFromDialog } from '../media/store'
import { resolveRecordMetadata } from '../metadata'
import type { SyncService } from '../sync/sync-service'
import type { AccountService } from '../account/account-service'
import type { RemoteService } from '../remote/remote-service'
import type { RemoteWriteService } from '../application/remote-write/remote-write-service'
import type { BrowserManager } from '../browser/browser-manager'
import type { BookmarkService } from '../browser/bookmark-service'
import type { RoundtableService } from '../roundtable/roundtable-service'
import type { ChromeService } from '../integrations/chrome/chrome-service'
import type { DataLocationService } from '../data-location-service'
import { DEFAULT_PHASE_RULES } from '../../shared/domain/phase'
import { DB_SCHEMA_VERSION, SYNC_PROTOCOL_VERSION } from '../../shared/contracts/version'
import { WINDOW_CHROME, type WindowAppearance } from '../appearance'
import type {
  DirectionInput,
  PersonalDirectionService,
  StageGoalInput
} from '../application/personal-direction/personal-direction-service'
import type {
  UpdateDirectionPatch,
  UpdateStageGoalPatch
} from '../database/repositories/personal-direction'
import type { CurrentStateDraft, ProposalKind } from '../../shared/contracts/personal-direction'
import type { AIChatService } from '../ai-chat/ai-chat-service'
import type { ParticipantService } from '../ai-chat/participant-service'
import type { LocalWorkspaceService } from '../application/local-workspace/local-workspace-service'
import type { WorkspaceFileService } from '../application/local-workspace/workspace-file-service'
import type { ContextBuilder } from '../application/local-workspace/context-builder'
import type { ReplyIntelligenceService } from '../application/reply-intelligence/reply-intelligence-service'
import type { ActionRiskLevel } from '../../shared/contracts/reply-intelligence'
import type { ReplyCategory } from '../../shared/contracts/reply-intelligence'
import type { RoundtableLayoutManager } from '../roundtable/roundtable-layout-manager'
import type { RoundtableViewManager } from '../roundtable/roundtable-view-manager'
import type { BrowserBounds } from '../../shared/contracts/browser'
import type { AIProvider } from '../ai-chat/automation/types'
import { ApplicationError } from '../application/errors'
import { normalizeBrowserURL } from '../../shared/browser-url'
import { detectAgents } from '../integrations/ai-agents/detection-service'
import { applyAgentConfig, planAgentConfig } from '../integrations/ai-agents/config-service'
import type { AgentKind } from '../integrations/ai-agents/types'
import type { McpScope } from '../../shared/contracts/mcp'

/**
 * IPC 注册表：**每一个通道**都先校验来源、再校验参数，最后才碰数据库。
 *
 * 三条边界：
 * 1. 只接受我们自己的窗口（开发时是 localhost 的 dev server，生产是 file://）；
 * 2. 参数必须能通过 zod（`ipcRequestSchemas`），任何多余字段都不会流进 SQL；
 * 3. 抛回 renderer 的错误只带 message，不带栈与路径。
 */
export function registerIpc(params: {
  db: DatabaseHandle
  devServerUrl: string | null
  sync: SyncService
  /**
   * 回环包装页 origin（YouTube 错误 153）；null = embed host 未运行。
   * 支持 getter：embed host 的端口是启动后异步分配的，传值快照会把
   * 未就绪的坏 origin 固化住（0.2.4 灰屏根因）；传函数则每次 IPC 实时求值。
   */
  embedHostOrigin: string | null | (() => string | null)
  /** Cloud Account：登录 / 恢复 / 退出的唯一入口（无凭据快照）。 */
  account: AccountService
  /** Remote MCP：远程访问状态与启停（**不含任何凭据**）。 */
  remote: RemoteService
  /** Remote 写入提案：只有「看 / 确认 / 拒绝」，没有 propose。 */
  remoteWrite: RemoteWriteService
  /** Application Service：Renderer 与 MCP 共用（记录写路径）。 */
  services: {
    records: RecordService
    clients: McpClientService
    workContexts: WorkContextService
    personalDirection: PersonalDirectionService
    /**
     * **必须是 MCP Bridge 拿到的同一个实例**（main/index.ts 构造一次）。
     * 第二个 AgentJourneyService / CanvasService 会各自持有自己的
     * ApplicationEvents，Renderer 就只能收到一半的 `app:changed`。
     */
    canvas: CanvasService
    agentJourneys: AgentJourneyService
    /** 品饮记录：独立于 Bean / Brew / Tasting 的 CRUD。 */
    coffeeLogs: CoffeeLogService
  }
  bridgeStatus: () => McpBridgeStatus
  /** Multi-AI：后台页面与并行调度。 */
  aiChat: AIChatService
  /** 圆桌真实 WebCard 问答：tabId 驱动的参与者执行。 */
  roundtableAI: ParticipantService
  /** 圆桌 GPT ↔ Claude 交叉互答调度（固定三轮）。 */
  roundtableRelay: import('../roundtable/roundtable-discussion-service').RoundtableDiscussionService
  /** 圆桌自由布局：布局唯一状态。 */
  roundtableLayout: RoundtableLayoutManager
  /** 圆桌原生视图托管。 */
  roundtableViews: RoundtableViewManager
  /** 内置浏览器：网页在主进程绘制，IPC 只表达意图。 */
  browser: BrowserManager
  /** AI 圆桌：主进程唯一状态。 */
  roundtable: RoundtableService
  /** Chrome 书签导入：检测 / 预览 / 导入 / 读取本地书签树。 */
  bookmarks: BookmarkService
  /** Chrome Companion：查看本地 IPC 与 Native Host 的安装状态。 */
  chrome: ChromeService
  /** 当前业务数据目录（db + media），可能与 userData 不同。 */
  dataDir: string
  /** Canvas Activity（Phase 1）：Main 内存缓存，Renderer 打开画布时补拉。 */
  canvasActivity: CanvasActivityHub
  /** 数据目录选择/迁移；成功后需要重启。 */
  dataLocation: DataLocationService
  /** 版本感知：主进程唯一的检查结果与下载页白名单。 */
  updates: UpdateService
  /** 本地工作区登记 + 卡片绑定（AI Card Workspace Bridge Phase 1）。 */
  localWorkspaces: LocalWorkspaceService
  /** 工作区证据采集与只读查询（P3；写入只在 Service 触发点）。 */
  evidence: WorkspaceEvidenceService
  /** 本地工作区只读文件访问。 */
  workspaceFiles: WorkspaceFileService
  /** 本地文件 → AI 上下文打包。 */
  contextBuilder: ContextBuilder
  /** AI 回复导入 / 分类 / 草稿。 */
  replyIntelligence: ReplyIntelligenceService
}): void {
  const {
    db,
    devServerUrl,
    sync,
    account,
    remote,
    remoteWrite,
    services,
    bridgeStatus,
    aiChat,
    roundtableAI,
    roundtableRelay,
    roundtableLayout,
    roundtableViews,
    browser,
    roundtable,
    bookmarks,
    chrome,
    dataDir,
    canvasActivity,
    dataLocation,
    updates,
    localWorkspaces,
    evidence,
    workspaceFiles,
    contextBuilder,
    replyIntelligence
  } = params

  // 首次启动铺默认阶段规则（之后由用户或同步决定，不覆盖）。
  seedPhaseRulesIfEmpty(db.db, DEFAULT_PHASE_RULES)

  const handle = <C extends keyof typeof ipcRequestSchemas>(
    channel: C,
    handler: (input: unknown) => unknown | Promise<unknown>
  ): void => {
    ipcMain.handle(channel, async (event, payload) => {
      assertTrustedSender(event, devServerUrl)
      const schema = ipcRequestSchemas[channel] as unknown as z.ZodTypeAny
      const input = schema.safeParse(payload ?? undefined)
      if (!input.success) {
        throw new Error(`invalid payload for ${channel}: ${input.error.issues[0]?.message ?? 'unknown'}`)
      }
      try {
        return await handler(input.data)
      } catch (error) {
        // 只把可读信息传回渲染进程；栈留在主进程日志里。
        console.error(`[ipc] ${channel} failed`, error)
        throw new Error((error as Error).message || 'operation failed')
      }
    })
  }

  handle(IPC.appInfo, () => ({
    // 事实来源 = package.json 的 version（打包后即 Info.plist）。
    appVersion: app.getVersion(),
    dbSchemaVersion: DB_SCHEMA_VERSION,
    syncProtocolVersion: SYNC_PROTOCOL_VERSION,
    platform: process.platform,
    dataDir,
    onboardingEligible: app.isPackaged || process.env.BREWPHASE_FORCE_ONBOARDING === 'yes',
    // YouTube 错误 153：回环包装页 origin（YouTube 内嵌播放器用它）。
    // getter 在每次调用时求值，永远反映 embed host 的当前状态。
    embedHostOrigin:
      typeof params.embedHostOrigin === 'function' ? params.embedHostOrigin() : params.embedHostOrigin
  }))

  // 应用更新：状态只由主进程的 UpdateService 产生；打开下载页的地址也从它
  // 自己的缓存里取，Renderer 传不进 URL，也就无法借这条通道打开任意地址。
  handle(IPC.updateState, () => updates.snapshot)
  handle(IPC.updateCheck, (input) =>
    updates.check({ force: (input as { force?: boolean } | undefined)?.force === true })
  )
  // 没有参数：下载哪份、装到哪，都由主进程按 app-update.yml 决定。
  handle(IPC.updateDownload, () => updates.download())
  handle(IPC.updateOpenRelease, () => {
    void shell.openExternal(updates.releaseUrl())
    return null
  })

  // 轻量菜单入口：把应用菜单（role + 快捷键都在其中）弹在窗口鼠标位置。
  // 菜单是主进程对象，Renderer 只发一个空请求，拿不到任何菜单结构。
  // 走原生 ipcMain.handle 而不是上面的 handle 助手——这里需要 event.sender
  // 定位宿主窗口，助手只透传 schema 解析后的参数。
  // Studio Home「继续工作」：最近活动的上下文（含资源标签，存在性已校验）。
  handle(IPC.workContextsStudio, () => services.workContexts.listForStudio(3))

  ipcMain.handle(IPC.appPopupMenu, async (event) => {
    assertTrustedSender(event, devServerUrl)
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined
    Menu.getApplicationMenu()?.popup({ window })
  })

  // 外观切换：Renderer 在 `<html data-theme>` 落地之后报一次，主进程只负责
  // 窗口自己那一层——底色与 Windows 标题栏按钮。窗口在缩放时露出的颜色、
  // 以及最小化/最大化的原生按钮，都靠这一步跟着页面一起变深。
  // 同样走原生 ipcMain.handle：需要 event.sender 定位是哪个窗口。
  ipcMain.handle(IPC.appThemeAppearance, async (event, payload) => {
    assertTrustedSender(event, devServerUrl)
    const parsed = ipcRequestSchemas[IPC.appThemeAppearance].safeParse(payload)
    if (!parsed.success) {
      throw new Error(`invalid payload for ${IPC.appThemeAppearance}`)
    }
    const appearance: WindowAppearance = parsed.data
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || window.isDestroyed()) return null
    const chrome = WINDOW_CHROME[appearance]
    window.setBackgroundColor(chrome.background)
    // titleBarOverlay 只存在于 Windows；其余平台调它没有意义，也可能抛错。
    if (process.platform === 'win32') {
      window.setTitleBarOverlay({ color: chrome.background, symbolColor: chrome.symbol, height: 44 })
    }
    return null
  })

  // MARK: - Coffee

  handle(IPC.beansList, () => listBeans(db.db))
  handle(IPC.beanCreate, (input) => createBean(db.db, db.deviceId, input as never))
  handle(IPC.beanUpdate, (input) => {
    const value = input as { id: string; draft: never }
    return updateBean(db.db, db.deviceId, value.id, value.draft)
  })
  handle(IPC.beanDelete, (input) => {
    deleteBean(db.db, db.deviceId, (input as { id: string }).id)
    return null
  })

  handle(IPC.brewsList, (input) => listBrews(db.db, (input as { beanId: string | null }).beanId))
  handle(IPC.brewCreate, (input) => createBrew(db.db, db.deviceId, input as never))
  handle(IPC.brewUpdate, (input) => {
    const value = input as { id: string; draft: never }
    return updateBrew(db.db, db.deviceId, value.id, value.draft)
  })
  handle(IPC.brewDelete, (input) => {
    deleteBrew(db.db, db.deviceId, (input as { id: string }).id)
    return null
  })

  handle(IPC.tastingsList, (input) => listTastings(db.db, (input as { beanId: string | null }).beanId))

  handle(IPC.phaseRulesList, () => listPhaseRules(db.db))

  handle(IPC.coffeeLogsList, () => services.coffeeLogs.list())
  handle(IPC.coffeeLogCreate, (input) => services.coffeeLogs.create(input as never))
  handle(IPC.coffeeLogUpdate, (input) => {
    const value = input as { id: string; draft: never }
    return services.coffeeLogs.update(value.id, value.draft)
  })
  handle(IPC.coffeeLogDelete, (input) => {
    services.coffeeLogs.remove((input as { id: string }).id)
    return null
  })

  // MARK: - Records

  handle(IPC.recordsList, (input) => services.records.list(input as never))
  handle(IPC.recordGet, (input) => services.records.get((input as { id: string }).id))
  handle(IPC.recordCreate, (input) => services.records.createFromDraft(input as never))
  handle(IPC.recordUpdate, (input) => {
    const value = input as { id: string; draft: never }
    return services.records.updateFromDraft(value.id, value.draft)
  })
  handle(IPC.recordDelete, (input) => {
    services.records.delete((input as { id: string }).id)
    return null
  })
  handle(IPC.recordImportImage, () => importImageFromDialog())
  handle(IPC.recordResolveMetadata, (input) => {
    const value = input as { id: string; force: boolean }
    return resolveRecordMetadata(db.db, value.id, value.force)
  })
  handle(IPC.tagsList, () => services.records.listTags())
  handle(IPC.tagCreate, (input) => services.records.createTagFromRenderer((input as { name: string }).name))

  // MARK: - Canvas

  handle(IPC.canvasesList, () => listCanvases(db.db))
  handle(IPC.canvasCreate, (input) => {
    const value = input as { name: string; note: string }
    return createCanvas(db.db, db.deviceId, value.name, value.note)
  })
  handle(IPC.canvasDelete, (input) => {
    deleteCanvas(db.db, db.deviceId, (input as { id: string }).id)
    return null
  })
  handle(IPC.canvasNodes, (input) => listNodes(db.db, (input as { canvasId: string }).canvasId))
  handle(IPC.canvasEdges, (input) => listEdges(db.db, (input as { canvasId: string }).canvasId))
  handle(IPC.canvasEdgeCreate, (input) => {
    const value = input as { canvasId: string; fromNodeId: string; toNodeId: string; relationshipType: string }
    return linkNodes(db.db, db.deviceId, value.canvasId, value.fromNodeId, value.toNodeId, value.relationshipType)
  })
  handle(IPC.canvasEdgeRemove, (input) => {
    const value = input as { canvasId: string; fromNodeId: string; toNodeId: string }
    return unlinkNodes(db.db, db.deviceId, value.canvasId, value.fromNodeId, value.toNodeId)
  })
  handle(IPC.canvasNodeAdd, (input) => {
    const value = input as { canvasId: string; recordId: string }
    return addNode(db.db, db.deviceId, value.canvasId, value.recordId)
  })
  handle(IPC.canvasNodeAnnotate, (input) => {
    const value = input as { id: string; annotation: string }
    return setAnnotation(db.db, db.deviceId, value.id, value.annotation)
  })
  handle(IPC.canvasNodeResize, (input) => {
    const value = input as { id: string; width: number; height: number }
    return resizeNode(db.db, db.deviceId, value.id, value.width, value.height)
  })
  handle(IPC.canvasNodeMove, (input) => {
    const value = input as { id: string; positionX: number; positionY: number }
    moveNode(db.db, db.deviceId, value.id, value.positionX, value.positionY)
    return null
  })
  handle(IPC.canvasRename, (input) => {
    const value = input as { id: string; name: string }
    return renameCanvas(db.db, db.deviceId, value.id, value.name)
  })
  handle(IPC.canvasNotes, (input) => listNotes(db.db, (input as { canvasId: string }).canvasId))
  handle(IPC.canvasNoteCreate, (input) => {
    const value = input as { canvasId: string; positionX: number; positionY: number }
    return createNote(db.db, db.deviceId, value)
  })
  handle(IPC.canvasNoteUpdate, (input) => updateNote(db.db, db.deviceId, input as Parameters<typeof updateNote>[2]))
  handle(IPC.canvasNoteRemove, (input) => removeNote(db.db, db.deviceId, (input as { id: string }).id))
  handle(IPC.canvasStrokes, (input) => listStrokes(db.db, (input as { canvasId: string }).canvasId))
  handle(IPC.canvasStrokeSave, (input) => saveStroke(db.db, db.deviceId, input as Parameters<typeof saveStroke>[2]))
  handle(IPC.canvasStrokeRemove, (input) => removeStroke(db.db, db.deviceId, (input as { id: string }).id))
  handle(IPC.canvasNodeRemove, (input) => {
    removeNode(db.db, db.deviceId, (input as { id: string }).id)
    return null
  })

  // MARK: - Agent Journey × Records × Canvas 融合
  //
  // 全部走 `services.agentJourneys` / `services.canvas`——与 MCP Bridge
  // **同一个实例**，共享同一个 ApplicationEvents，Renderer 才收得到
  // `app:changed('agentJourneys')`。
  //
  // 这些通道**没有任何一条**能改 Agent 原始事件内容：
  // 笔记写 `agent_journey_notes`，关系写 `journey_record_links`，
  // 摆位写 `canvas_journey_placements`——三张独立表，事件与业务 Edge 不可达。

  handle(IPC.agentJourneysList, (input) =>
    services.agentJourneys.listForRecords(input as { search?: string; limit?: number; offset?: number })
  )
  handle(IPC.agentJourneyGet, (input) =>
    services.agentJourneys.getDetailForRenderer((input as { journeyId: string }).journeyId)
  )
  handle(IPC.agentJourneyNoteCreate, (input) => {
    const value = input as { journeyId: string; eventId?: string | null; body: string }
    // eventId 缺省/空串 → Journey 级笔记；否则 Event 级。
    return value.eventId
      ? services.agentJourneys.addEventNote({
          journeyId: value.journeyId,
          eventId: value.eventId,
          body: value.body
        })
      : services.agentJourneys.addJourneyNote({ journeyId: value.journeyId, body: value.body })
  })
  handle(IPC.agentJourneyNoteUpdate, (input) => {
    const value = input as { id: string; body: string }
    return services.agentJourneys.updateJourneyNote(value)
  })
  handle(IPC.agentJourneyNoteRemove, (input) => {
    services.agentJourneys.removeJourneyNote((input as { id: string }).id)
    return null
  })
  handle(IPC.agentJourneyLinkCreate, (input) =>
    services.agentJourneys.addRecordLink(
      input as {
        journeyId: string
        eventId: string
        recordId: string
        relationshipType: string
      }
    )
  )
  handle(IPC.agentJourneyLinkRemove, (input) => {
    services.agentJourneys.removeRecordLink((input as { id: string }).id)
    return null
  })
  // 绑定 / 换绑 / 解绑工作区。Zod 已保证形状，生命周期与
  // 可用性由 Service 在事务内校验（下拉框不是权限），返回更新后的卡片。
  handle(IPC.agentJourneyWorkspaceBind, (input) => {
    const value = input as { journeyId: string; workspaceId: string | null }
    return services.agentJourneys.bindWorkspace(value.journeyId, value.workspaceId)
  })
  // 只读证据查询——Zod + Trusted Sender 照常；Renderer 无写权限，
  // 证据写入只发生在 Main 的 T1–T5 触发点。
  handle(IPC.agentJourneyEvidence, (input) =>
    evidence.listForJourney((input as { journeyId: string }).journeyId)
  )
  // 按需读取单文件 Diff——三元组归属校验 + 只读本地 SQLite，
  // 不回工作区、不跑 git、不接受路径；MCP / Remote 无此通道。
  handle(IPC.agentJourneyEvidenceArtifact, (input) => {
    const value = input as { journeyId: string; snapshotId: string; fileId: string }
    return evidence.readArtifact(value.journeyId, value.snapshotId, value.fileId)
  })

  handle(IPC.canvasActivityRecent, (input) =>
    canvasActivity.recent((input as { canvasId: string }).canvasId)
  )

  handle(IPC.canvasJourneys, (input) =>
    services.canvas.journeysForCanvas((input as { canvasId: string }).canvasId)
  )
  handle(IPC.canvasJourneyAdd, (input) => {
    const value = input as { canvasId: string; journeyId: string }
    return services.canvas.placeJourneyOnCanvas(value)
  })
  handle(IPC.canvasJourneyMove, (input) => {
    const value = input as {
      canvasId: string
      journeyId: string
      positionX: number
      positionY: number
    }
    services.canvas.moveJourneyGroupOnCanvas(value)
    return null
  })
  handle(IPC.canvasJourneyEventMove, (input) => {
    const value = input as { canvasId: string; eventId: string; positionX: number; positionY: number }
    services.canvas.moveJourneyEventOnCanvas(value)
    return null
  })
  handle(IPC.canvasJourneyCollapse, (input) => {
    const value = input as { canvasId: string; journeyId: string; collapsed: boolean }
    services.canvas.setJourneyCollapsedOnCanvas(value)
    return null
  })
  handle(IPC.canvasJourneyRemove, (input) => {
    const value = input as { canvasId: string; journeyId: string }
    services.canvas.removeJourneyFromCanvas(value)
    return null
  })

  // MARK: - 设备同步

  handle(IPC.syncStatus, () => sync.status())
  handle(IPC.syncEnable, (input) => sync.enable(Boolean(input)))
  handle(IPC.syncStartPairing, () => sync.startPairing())
  handle(IPC.syncRevokeDevice, (input) => sync.revokeDevice((input as { id: string }).id))
  handle(IPC.syncWipeData, () => sync.wipeSyncedContent())
  handle(IPC.syncConflicts, () => sync.conflicts())
  handle(IPC.syncResolveConflict, (input) => {
    const value = input as { id: string; resolution: 'local' | 'remote' }
    return sync.resolveConflict(value.id, value.resolution)
  })

  // MARK: - Cloud Account
  //
  // 四个意图，没有第五个。入参只有 provider 名字：授权码、state、PKCE
  // verifier 与 Token 全部在主进程内产生与消费，这条通道拿回的永远是无凭据
  // 快照（见 `shared/contracts/account.ts`）。账户层与本地库完全解耦——
  // 未登录时下面所有 channels 照常可用。
  handle(IPC.accountStatus, () => account.snapshot())
  handle(IPC.accountLogin, (input) =>
    account.login((input as { provider: Parameters<AccountService['login']>[0] }).provider)
  )
  handle(IPC.accountCancelLogin, () => account.cancelLogin())
  handle(IPC.accountRefresh, () => account.refresh())
  handle(IPC.accountSignOut, () => account.signOut())

  // MARK: - AI 连接（MCP 客户端授权）

  handle(IPC.mcpClientsList, () => services.clients.list())
  handle(IPC.mcpClientCreate, (input) => services.clients.create(input as never))
  handle(IPC.mcpClientRevoke, (input) => services.clients.revoke((input as { id: string }).id))
  handle(IPC.mcpBridgeStatus, () => bridgeStatus())

  // MARK: - Remote MCP
  //
  // 七个意图，没有 `remote:call`。返回值全部是 `RemoteStatus` / `RemoteDiagnosis`，
  // 里面没有 device_token、私钥、claim_secret，也没有参数与结果——
  // 那些东西连 Renderer 的类型都不该知道。
  handle(IPC.remoteStatus, () => remote.status())
  handle(IPC.remoteEnable, () => remote.enable())
  handle(IPC.remoteDisable, () => remote.disable())
  handle(IPC.remoteRegister, () => remote.register())
  handle(IPC.remoteConfirmRegistration, () => remote.confirmRegistration())
  handle(IPC.remoteCancelRegistration, () => remote.cancelRegistrationNow())
  handle(IPC.remoteForget, () => remote.forget())
  handle(IPC.remoteUnbind, () => remote.unbind())
  handle(IPC.remoteDiagnose, () => remote.diagnose())

  // Remote 写入提案。三个通道都只传 proposalId——待写入内容留在主进程，
  // 渲染层既改不了内容，也没法用参数表示「已经批准」。
  handle(IPC.remoteWriteList, () => remoteWrite.list())
  handle(IPC.remoteWriteListRecent, () => remoteWrite.listRecent())
  handle(IPC.remoteWriteControl, () => remote.remoteWriteControl())
  handle(IPC.remoteWriteContract, () => remote.writeContractState())
  handle(IPC.remoteWriteAcceptContract, () => remote.acceptWriteContract())
  handle(IPC.remoteWriteRevokeContract, () => remote.revokeWriteContract())
  // P2-B2B-5.3B：确认必须先拿到 Cloud 在线执行 Lease；旧客户端不会调用此路径。
  handle(IPC.remoteWriteConfirm, (input) =>
    remote.confirmWriteWithLease((input as { proposalId: string }).proposalId)
  )
  handle(IPC.remoteWriteReject, (input) =>
    remoteWrite.reject((input as { proposalId: string }).proposalId)
  )

  // MARK: - AI Agent 自动配置
  //
  // 目标路径由这里的 bridgeStatus 解析，Renderer 只能传 Agent 类型与 scope。
  // 用户确认之前不会创建 Client；写入失败必须撤销刚建的 Client，否则会留下
  // 一个永远不会被使用的授权。

  handle(IPC.agentsDetect, () => {
    const status = bridgeStatus()
    const target =
      status.mcpEntryPath && status.userDataDir
        ? { entryPath: status.mcpEntryPath, userDataDir: status.userDataDir }
        : null
    return detectAgents(target)
  })

  handle(IPC.agentsPlan, (input) => {
    const status = bridgeStatus()
    if (!status.running) {
      throw new ApplicationError('VALIDATION_ERROR', 'MCP bridge is not running')
    }
    return planAgentConfig((input as { kind: AgentKind }).kind, {
      entryPath: status.mcpEntryPath,
      userDataDir: status.userDataDir
    })
  })

  handle(IPC.agentsApply, (input) => {
    const value = input as {
      kind: AgentKind
      name: string
      scopes: McpScope[]
      replaceExisting: boolean
    }
    const status = bridgeStatus()
    if (!status.running) {
      throw new ApplicationError('VALIDATION_ERROR', 'MCP bridge is not running')
    }

    const target = { entryPath: status.mcpEntryPath, userDataDir: status.userDataDir }
    const plan = planAgentConfig(value.kind, target)
    if (plan.conflict && !value.replaceExisting) {
      throw new ApplicationError(
        'VALIDATION_ERROR',
        'an existing brewphase entry requires explicit replacement'
      )
    }

    const client = services.clients.create({ name: value.name, scopes: value.scopes })
    try {
      const result = applyAgentConfig(value.kind, target, client.token)
      if (!result.ok) {
        // 配置没写成功：撤销刚创建的客户端，不留无用授权。
        services.clients.revoke(client.id)
        return {
          ok: false as const,
          kind: value.kind,
          configPath: result.configPath,
          backupPath: result.backupPath,
          rollbackFailed: result.error?.includes('rollback failed') ?? false
        }
      }
      return {
        ok: true as const,
        kind: value.kind,
        clientId: client.id,
        clientName: client.name,
        configPath: result.configPath,
        backupPath: result.backupPath,
        requiresRestart: result.requiresRestart
      }
    } catch (error) {
      services.clients.revoke(client.id)
      throw error
    }
  })

  // MARK: - AI Workspace（Multi-AI）
  //
  // 自动化全部在主进程：渲染层只能「问、停、看」。这里没有也不需要暴露
  // executeJavaScript、Cookie 或任意页面操作——能做的动作在 Adapter 里写死。
  // ask 是长任务：await 它完成才返回最终快照（含持久化的 conversationId），
  // 期间进度靠 ai-chat:status:changed 广播。

  handle(IPC.aiChatStatus, () => aiChat.platformStatuses())

  handle(IPC.aiChatLastTask, () => aiChat.lastTask())

  handle(IPC.aiChatAsk, async (input) => {
    const value = input as { prompt: string; providers: AIProvider[] }
    if (aiChat.isBusy()) {
      throw new ApplicationError('VALIDATION_ERROR', 'another multi-ai task is running')
    }
    return aiChat.ask(value)
  })

  handle(IPC.aiChatCancel, () => {
    aiChat.cancel()
    return null
  })

  handle(IPC.aiChatOpenLogin, (input) => aiChat.openLogin((input as AIProvider)))

  handle(IPC.aiChatViewURL, (input) => aiChat.viewURL(input as AIProvider))

  handle(IPC.aiChatConversations, () => aiChat.recentConversations(50))

  handle(IPC.aiChatConversation, (input) => {
    const { id } = input as { id: string }
    return aiChat.conversation(id)
  })

  handle(IPC.aiChatDeleteConversation, (input) => {
    const { id } = input as { id: string }
    return aiChat.removeConversation(id)
  })

  // MARK: - 内置浏览器 · Chrome 书签

  // 入参只有 Profile 目录名，且已由正则白名单校验；文件位置由主进程自己解析，
  // 渲染层无法指定任意路径。检测与预览都不写库，只有用户点「导入」才落盘。
  handle(IPC.browserChromeDetect, () => bookmarks.detect())
  handle(IPC.browserBookmarksPreview, (input) =>
    bookmarks.preview((input as { profileId: string }).profileId)
  )
  handle(IPC.browserBookmarksImport, (input) =>
    bookmarks.import((input as { profileId: string }).profileId)
  )
  handle(IPC.browserBookmarksTree, () => bookmarks.tree())
  handle(IPC.browserShowStart, () => browser.showStart())
  handle(IPC.browserShowCurrent, () => browser.showCurrentPage())

  // MARK: - Chrome Companion
  //
  // 只暴露管理动作：网页内容的写入通道是 Native Messaging → 本地 socket，
  // Renderer 拿不到、也不需要「代扩展写记录」的能力。
  handle(IPC.chromeStatus, () => chrome.status())
  handle(IPC.chromeInstall, () => chrome.install())
  handle(IPC.chromeUninstall, () => chrome.uninstall())
  handle(IPC.chromeSelfTest, () => chrome.selfTest())

  // MARK: - 数据目录
  //
  // 迁移会关闭数据库与本地服务，成功后必须重启；这里留一点时间让渲染层
  // 先画出「正在重启」。E2E 用 BREWPHASE_NO_AUTO_RELAUNCH 阻止自动退出。
  const scheduleRelaunch = (delayMs: number): void => {
    if (process.env.BREWPHASE_NO_AUTO_RELAUNCH === '1') return
    setTimeout(() => dataLocation.relaunch(), delayMs)
  }
  handle(IPC.dataLocationStatus, () => dataLocation.status())
  handle(IPC.dataLocationChoose, async () => {
    const result = await dataLocation.choose()
    if (result.ok) scheduleRelaunch(900)
    return result
  })
  handle(IPC.dataLocationReset, async () => {
    const result = await dataLocation.reset()
    if (result.ok) scheduleRelaunch(900)
    return result
  })
  handle(IPC.dataLocationRelaunch, () => {
    scheduleRelaunch(120)
    return null
  })

  // MARK: - Personal Direction
  //
  // 这一组是**唯一**能把草稿变成正式资料的路径，而它只挂在 IPC 上。
  // MCP 侧没有对应工具，所以「AI 不能自己把提议转正」不靠自觉，靠通道不存在。

  handle(IPC.directionOverview, () => services.personalDirection.overview())

  handle(IPC.directionSaveCurrentState, (input) =>
    services.personalDirection.saveCurrentState(input as CurrentStateDraft)
  )

  handle(IPC.directionConfirmCurrentState, (input) =>
    services.personalDirection.confirmCurrentState((input as { id: string }).id)
  )

  handle(IPC.directionCreateDirection, (input) =>
    services.personalDirection.createDirection(input as DirectionInput)
  )

  handle(IPC.directionUpdateDirection, (input) => {
    const value = input as { id: string; expectedUpdatedAt: number; patch: UpdateDirectionPatch }
    return services.personalDirection.updateDirection(value.id, value.expectedUpdatedAt, value.patch)
  })

  handle(IPC.directionDeleteDirection, (input) => {
    services.personalDirection.deleteDirection((input as { id: string }).id)
    return null
  })

  handle(IPC.directionCreateStage, (input) =>
    services.personalDirection.createStage(input as StageGoalInput)
  )

  handle(IPC.directionUpdateStage, (input) => {
    const value = input as { id: string; expectedUpdatedAt: number; patch: UpdateStageGoalPatch }
    return services.personalDirection.updateStage(value.id, value.expectedUpdatedAt, value.patch)
  })

  handle(IPC.directionDeleteStage, (input) => {
    services.personalDirection.deleteStage((input as { id: string }).id)
    return null
  })

  // 确认与丢弃：同一入口分派。Agent 拿不到这两个动作里的任何一个。
  handle(IPC.directionResolveProposal, (input) => {
    const value = input as { kind: ProposalKind; id: string; action: 'confirm' | 'discard' }
    if (value.action === 'discard') {
      services.personalDirection.discardDraft(value.kind, value.id)
      return null
    }
    if (value.kind === 'currentState') {
      return services.personalDirection.confirmCurrentState(value.id)
    }
    if (value.kind === 'direction') {
      return services.personalDirection.confirmDirection(value.id)
    }
    return services.personalDirection.confirmStage(value.id)
  })

  // MARK: - 内置浏览器

  // 这些 handler 只做「转交」：真实状态由 BrowserManager 持有，所有返回值都是
  // 同一份快照。参数已经过 zod，`openExternal` 的地址还会再过一次协议白名单。
  handle(IPC.browserState, () => browser.state())
  handle(IPC.browserOpen, (input) => openBrowserCoordinated(input as { url?: string } | undefined))
  handle(IPC.browserHide, () => browser.hide())
  handle(IPC.browserClose, () => browser.close())
  handle(IPC.browserNavigate, (input) => browser.navigate((input as { input: string }).input))
  handle(IPC.browserBack, () => browser.back())
  handle(IPC.browserForward, () => browser.forward())
  handle(IPC.browserReload, () => browser.reload())
  handle(IPC.browserStop, () => browser.stop())
  handle(IPC.browserSetBounds, (input) => {
    browser.setBounds(input as { x: number; y: number; width: number; height: number })
    return null
  })

  // MARK: - 可拆卸浏览器窗口
  //
  // 归属判定全在主进程：渲染层只报屏幕坐标，这里决定「排序 / 接回 / 移到浮窗 /
  // 拆出新窗口」。DOM 自动化（executeOnTab）是**主进程内部 API**——渲染端
  // 无人调用，已从 IPC 面移除：渲染进程哪怕被完全
  // 攻破，也不能在已登录的内嵌页面里执行任意脚本。

  handle(IPC.browserCreateTab, () => browser.createTab())
  handle(IPC.browserActivateTab, (input) => browser.activateTab((input as { tabId: string }).tabId))
  handle(IPC.browserCloseTab, (input) => browser.closeTab((input as { tabId: string }).tabId))
  handle(IPC.browserReorderTab, (input) => {
    const { tabId, beforeTabId } = input as { tabId: string; beforeTabId: string | null }
    return browser.reorderTab(tabId, beforeTabId)
  })
  handle(IPC.browserResolveDrop, (input) => {
    const { tabId, screenX, screenY } = input as { tabId: string; screenX: number; screenY: number }
    return browser.resolveDrop(tabId, screenX, screenY)
  })
  handle(IPC.browserDragProbe, (input) => {
    const { screenX, screenY } = input as { screenX: number; screenY: number }
    return browser.probeDrag(screenX, screenY)
  })
  handle(IPC.browserReattach, (input) => browser.reattach((input as { tabId: string }).tabId))
  handle(IPC.browserFloatActivate, (input) => {
    const { windowId, tabId } = input as { windowId: number; tabId: string }
    return browser.activateInFloat(windowId, tabId)
  })
  handle(IPC.browserFloatBounds, (input) => {
    const { windowId, bounds } = input as { windowId: number; bounds: BrowserBounds }
    browser.setFloatBounds(windowId, bounds)
    return null
  })
  handle(IPC.browserOpenExternal, (input) => {
    browser.openExternal((input as { url?: string } | undefined)?.url)
    return null
  })

  // MARK: - 卡片架 = 真实标签
  handle(IPC.browserCreateShelfTab, () => browser.createShelfTab())
  handle(IPC.browserNavigateTab, (input) => {
    const { tabId, input: value } = input as { tabId: string; input: string }
    return browser.navigateTab(tabId, value)
  })
  handle(IPC.browserDetachTab, (input) => {
    const { tabId, screenX, screenY } = input as { tabId: string; screenX: number; screenY: number }
    return browser.detachTab(tabId, screenX, screenY)
  })
  handle(IPC.browserRecallTab, (input) => browser.recallToShelf((input as { tabId: string }).tabId))
  handle(IPC.browserPreviewList, () => browser.previewList())
  handle(IPC.browserPreviewGet, (input) => browser.previewFor((input as { tabId: string }).tabId))
  handle(IPC.browserPreviewRequest, (input) => {
    browser.requestPreview((input as { tabId: string }).tabId)
    return null
  })

  // ---- 拖拽会话：渲染层只报意图，归属与松手位置主进程裁定。----
  handle(IPC.browserDragBegin, (input) => browser.beginCardDrag((input as { tabId: string }).tabId))
  handle(IPC.browserDragDropHandled, (input) => {
    browser.cardDropHandled((input as { tabId: string }).tabId)
    return null
  })
  handle(IPC.browserDragEnd, (input) => {
    const { tabId, screenX, screenY } = input as { tabId: string; screenX?: number; screenY?: number }
    browser.endCardDrag(tabId, screenX !== undefined && screenY !== undefined ? { x: screenX, y: screenY } : undefined)
    return null
  })

  // ---- AI 圆桌：主进程唯一状态，两个 Renderer 订阅同一份快照。----
  handle(IPC.roundtableState, () => roundtable.snapshot())
  handle(IPC.roundtableJoin, (input) => roundtable.join((input as { tabId: string }).tabId))
  handle(IPC.roundtableLeave, (input) => roundtable.leave((input as { tabId: string }).tabId))
  handle(IPC.roundtableReorder, (input) => {
    const { tabId, overId } = input as { tabId: string; overId: string }
    return roundtable.reorder(tabId, overId)
  })
  handle(IPC.roundtableSetDraft, (input) => roundtable.setDraft((input as { draft: string }).draft))
  handle(IPC.roundtableDetach, (input) => {
    const point = input as { screenX?: number; screenY?: number } | undefined
    const near =
      point?.screenX !== undefined && point?.screenY !== undefined ? { x: point.screenX, y: point.screenY } : undefined
    return roundtable.detach(near)
  })
  handle(IPC.roundtableDock, () => roundtable.dock())
  handle(IPC.roundtableFocus, () => roundtable.focus())
  handle(IPC.roundtableDragBegin, () => roundtable.beginDrag())
  handle(IPC.roundtableDragDropHandled, () => {
    roundtable.markDragDropHandled()
    return null
  })
  handle(IPC.roundtableDragEnd, (input) => {
    const point = input as { screenX?: number; screenY?: number } | undefined
    roundtable.endDrag(
      point?.screenX !== undefined && point?.screenY !== undefined ? { x: point.screenX, y: point.screenY } : undefined
    )
    return null
  })

  // ---- 圆桌真实 WebCard 问答----
  // Renderer 只传 tabId 与问题文本；成员校验、WebContents 解析、平台识别、
  // 执行与持久化全在主进程。这里没有也不允许出现「对任意 tab 执行任意脚本」
  // 的通道——自动化只发生在 Registry 校验过的 Adapter 里。
  // ask 是长任务：await 到全部参与者落定才返回；进度走广播。
  handle(IPC.roundtableAIAsk, async (input) => {
    const value = input as { prompt: string; participantTabIds: string[] }
    if (roundtableAI.isBusy()) {
      throw new ApplicationError('VALIDATION_ERROR', 'another roundtable task is running')
    }
    return roundtableAI.ask(value)
  })

  handle(IPC.roundtableAICancel, () => {
    roundtableAI.cancel()
    return null
  })

  handle(IPC.roundtableAICancelParticipant, (input) => {
    roundtableAI.cancelParticipant((input as { tabId: string }).tabId)
    return null
  })

  handle(IPC.roundtableAILastTask, () => roundtableAI.lastTask())

  handle(IPC.roundtableAIDescribe, (input) => {
    const { tabIds } = input as { tabIds: string[] }
    return roundtableAI.describeParticipants(tabIds)
  })

  // GPT ↔ Claude 交叉互答：主线程串行三轮 GPT → Claude → GPT；进度由
  // discussion service 广播到两个圆桌窗口，回答正文只在各自真实网页里。
  handle(IPC.roundtableRelayStart, (input) => {
    const value = input as { prompt: string; gptTabId: string; claudeTabId: string }
    if (roundtableRelay.isBusy()) {
      throw new ApplicationError('VALIDATION_ERROR', 'another roundtable discussion is running')
    }
    return roundtableRelay.start(value)
  })

  handle(IPC.roundtableRelayCancel, () => {
    roundtableRelay.cancel()
    return null
  })

  handle(IPC.roundtableRelayLast, () => roundtableRelay.lastSnapshot())

  // ---- 圆桌自由布局工作空间----
  // 布局唯一状态在 RoundtableLayoutManager；原生视图托管在
  // RoundtableViewManager。Renderer 只表达意图与上报测量结果——
  // WebContents / 视图对象绝不跨 IPC。

  // 打开工作空间 overlay：与浏览器面板互斥（原生视图互相叠放会乱序）。
  handle(IPC.roundtableWorkspaceEnter, () => {
    if (browser.state().visible) browser.hide()
    return roundtable.enterWorkspace()
  })

  handle(IPC.roundtableWorkspaceExit, () => roundtable.exitWorkspace())

  // 打开浏览器面板前先退出工作空间（互斥的另一半）。
  const openBrowserCoordinated = (input: unknown): unknown => {
    if (roundtable.snapshot().workspaceOpen) roundtable.exitWorkspace()
    return browser.open(input as never)
  }

  handle(IPC.roundtableLayoutGet, () => roundtableLayout.snapshot())

  handle(IPC.roundtableLayoutMove, (input) => {
    const { tabId, x, y } = input as { tabId: string; x: number; y: number }
    return roundtableLayout.movePanelLive(tabId, x, y)
  })

  handle(IPC.roundtableLayoutResize, (input) => {
    const { tabId, x, y, width, height, anchor } = input as {
      tabId: string
      x: number
      y: number
      width: number
      height: number
      anchor?: 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
    }
    return roundtableLayout.resizePanel(tabId, x, y, width, height, anchor ?? 'se')
  })

  handle(IPC.roundtableLayoutFront, (input) => {
    const { tabId } = input as { tabId: string }
    const snapshot = roundtableLayout.bringToFront(tabId)
    roundtableViews.refreshZOrder()
    return snapshot
  })

  handle(IPC.roundtableLayoutSnap, (input) => {
    const { enabled } = input as { enabled: boolean }
    return roundtableLayout.setSnapEnabled(enabled)
  })

  handle(IPC.roundtableLayoutWorkspaceSize, (input) => {
    const { width, height } = input as { width: number; height: number }
    return roundtableLayout.setWorkspaceSize({ width, height })
  })

  handle(IPC.roundtableLayoutActive, (input) => {
    const { tabId } = input as { tabId: string }
    return roundtableLayout.bringToFront(tabId)
  })

  // 面板内容区 rects（宿主窗口相对坐标）：主进程解析宿主窗口后据此
  // setBounds 原生视图；非宿主渲染层的迟到上报由 view manager 忽略。
  handle(IPC.roundtablePanelBounds, (input) => {
    const { rects } = input as { rects: Array<{ tabId: string; x: number; y: number; width: number; height: number }> }
    roundtableViews.applyRects(rects)
    return null
  })

  // 标题栏浮层（添加网页）展开时临时隐藏原生 view：原生层永远在 DOM 之上，
  // DOM 浮层无法用 z-index 盖过它，只能让原生层暂时让开；关闭后按可见性恢复。
  handle(IPC.roundtablePopoverGuard, (input) => {
    const { active } = input as { active: boolean }
    roundtableViews.setPopoverGuard(Boolean(active))
    return null
  })

  // 圆桌内直接新建网页：创建真实 WebCard（park 到卡片架）→ join →
  // 布局给默认位。同一平台允许多张卡；URL 走既有浏览器安全校验。
  handle(IPC.roundtableAddWeb, (input) => {
    const { url } = input as { url: string }
    const normalized = normalizeBrowserURL(url)
    if (!normalized) {
      throw new ApplicationError('VALIDATION_ERROR', 'invalid web url')
    }
    const tabId = browser.createShelfTabWithURL(normalized)
    if (!tabId) {
      throw new ApplicationError('VALIDATION_ERROR', 'failed to create tab')
    }
    return roundtable.join(tabId)
  })

  // 幽灵面板重开：重启后 WebContents 已消失，布局行还在。创建新标签
  // （真实 WebCard）→ join 成员 → 布局原几何 rebind 到新 tabId——
  // 位置 / 尺寸 / 层级一步不差，不伪造任何页面内容。
  handle(IPC.roundtableLayoutRebind, (input) => {
    const { oldTabId, url } = input as { oldTabId: string; url: string }
    const normalized = normalizeBrowserURL(url)
    if (!normalized) {
      throw new ApplicationError('VALIDATION_ERROR', 'invalid web url')
    }
    const tabId = browser.createShelfTabWithURL(normalized)
    if (!tabId) {
      throw new ApplicationError('VALIDATION_ERROR', 'failed to create tab')
    }
    roundtable.join(tabId)
    return roundtableLayout.rebindPanel(oldTabId, tabId)
  })

  // ---- AI Card Workspace Bridge----
  // 本地工作区登记 + 卡片绑定 + 只读文件访问。文件侧只接受
  // workspaceId + 相对路径（schema 校验），目录选择对话框在主进程弹出。
  handle(IPC.workspaceList, () => localWorkspaces.list())

  handle(IPC.workspaceAdd, async () => localWorkspaces.addFromDialog())

  handle(IPC.workspaceRename, (input) => {
    const { id, name } = input as { id: string; name: string }
    return localWorkspaces.rename(id, name)
  })

  handle(IPC.workspaceRemove, (input) => {
    const { id } = input as { id: string }
    localWorkspaces.remove(id)
    return null
  })

  handle(IPC.workspaceBindingGet, (input) => {
    const { tabId } = input as { tabId: string }
    return localWorkspaces.binding(tabId)
  })

  handle(IPC.workspaceBindingSet, (input) => {
    const { tabId, workspaceId } = input as { tabId: string; workspaceId: string | null }
    return localWorkspaces.setBinding(tabId, workspaceId)
  })

  handle(IPC.workspaceFilesList, async (input) => {
    const { workspaceId, relativePath } = input as { workspaceId: string; relativePath: string }
    return workspaceFiles.listFiles(workspaceId, relativePath)
  })

  handle(IPC.workspaceFileRead, async (input) => {
    const { workspaceId, relativePath } = input as { workspaceId: string; relativePath: string }
    return workspaceFiles.readFile(workspaceId, relativePath)
  })

  handle(IPC.workspaceSearch, async (input) => {
    const { workspaceId, query } = input as { workspaceId: string; query: string }
    return workspaceFiles.searchFiles(workspaceId, query)
  })

  handle(IPC.workspaceContextBuild, async (input) => {
    const { workspaceId, relativePaths } = input as { workspaceId: string; relativePaths: string[] }
    return contextBuilder.build(workspaceId, relativePaths)
  })

  handle(IPC.clipboardCopy, (input) => {
    const { text } = input as { text: string }
    clipboard.writeText(text)
    return null
  })

  // ---- AI Reply Intelligence----
  // 剪贴板只在用户点击「从剪贴板导入」时读取一次；解析在本地规则层，
  // 草稿只存候选文本——没有任何执行通道。
  handle(IPC.replyCaptureClipboard, (input) => {
    const { tabId } = input as { tabId: string }
    return replyIntelligence.captureFromClipboard(tabId)
  })

  handle(IPC.replyCapturePaste, (input) => {
    const { tabId, content } = input as { tabId: string; content: string }
    return replyIntelligence.captureFromPaste(tabId, content)
  })

  handle(IPC.replyList, (input) => {
    const { limit } = (input ?? {}) as { limit?: number }
    return replyIntelligence.list(limit ?? 50)
  })

  handle(IPC.replyGet, (input) => {
    const { id } = input as { id: string }
    return replyIntelligence.detail(id)
  })

  handle(IPC.replyRemove, (input) => {
    const { id } = input as { id: string }
    replyIntelligence.remove(id)
    return null
  })

  handle(IPC.replySegmentUpdate, (input) => {
    const { id, categories, content } = input as {
      id: string
      categories: ReplyCategory[]
      content?: string
    }
    return replyIntelligence.updateSegment(id, categories, content)
  })

  handle(IPC.replySegmentRemove, (input) => {
    const { id } = input as { id: string }
    replyIntelligence.removeSegment(id)
    return null
  })

  handle(IPC.replyDraftCreate, (input) => {
    const { replyId, segmentId } = input as { replyId: string; segmentId?: string | null }
    return replyIntelligence.createDraft({ replyId, segmentId: segmentId ?? null })
  })

  handle(IPC.replyDraftUpdate, (input) => {
    const { id, ...patch } = input as {
      id: string
      title?: string
      description?: string
      workingDirectory?: string
      riskLevel?: ActionRiskLevel
    }
    return replyIntelligence.updateDraft(id, patch)
  })

  handle(IPC.replyDraftRemove, (input) => {
    const { id } = input as { id: string }
    replyIntelligence.removeDraft(id)
    return null
  })

  handle(IPC.replyDraftList, (input) => {
    const { replyId, limit } = (input ?? {}) as { replyId?: string | null; limit?: number }
    return replyIntelligence.listDrafts(replyId ?? null, limit ?? 100)
  })
}

/**
 * 只信任主框架、且 URL 属于我们自己的页面。
 * 开发时是 electron-vite 的 dev server，生产是打包后的 `file://`。
 */
function assertTrustedSender(event: IpcMainInvokeEvent, devServerUrl: string | null): void {
  const frame = event.senderFrame
  if (!frame || frame.parent !== null) throw new Error('untrusted sender: not the top frame')
  const url = frame.url
  if (devServerUrl && url.startsWith(devServerUrl)) return
  if (url.startsWith('file://')) return
  throw new Error('untrusted sender')
}
