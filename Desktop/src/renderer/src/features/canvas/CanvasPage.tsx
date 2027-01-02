import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type React from 'react'
import { Circle, Group, Image as KonvaImage, Layer, Line, Rect, Shape, Stage, Text } from 'react-konva'
import type { KonvaEventObject, Node as KonvaNode } from 'konva/lib/Node'
import type { Context } from 'konva/lib/Context'
import type {
  Canvas,
  CanvasActivityEvent,
  CanvasActivityMove,
  CanvasEdge,
  CanvasJourney,
  CanvasJourneyPlacement,
  CanvasNote,
  CanvasNodeWithRecord,
  CanvasStroke,
  CanvasTool,
  CanvasViewport,
  JourneyCard,
  RecordItem
} from '@shared/contracts'
import { screenToWorld, zoomAt, CANVAS_LIMITS } from '@shared/contracts'
import {
  canvasPlaybackSource,
  resolveCanvasPlayback,
  type CanvasPlaybackInput,
  type CanvasPlaybackPlan
} from '@shared/canvas-playback'
import { nextNodeOrigin, fitViewport } from '@shared/domain/placement'
import { linkCoverHeight } from '@shared/domain/canvas-card-layout'
import { canvasLiveDragKey, liveDrag, type LiveDragKey } from './canvas-live-drag'
import { JourneyDragGuard } from './canvas-journey-drag-guard'
import {
  applyEventConfirmedBaseline,
  applyGroupConfirmedBaselines,
  commitJourneyMove,
  syncJourneyBaselinesFromCanvas,
  type JourneyPlacementCasBaseline
} from './canvas-journey-commit'
import { edgePulses, prefersReducedMotion } from './canvas-edge-pulse'
import { CanvasEdgeItem } from './canvas-edge-item'
import { CanvasActivityPanel } from './CanvasActivityPanel'
import { CanvasLayoutHud } from './CanvasLayoutHud'
import { CanvasOperationCoordinator } from './canvas-operation-coordinator'
import {
  createHistoryRefreshRegistry,
  createJourneyUnpinHandlers,
  type CanvasContentLoadResult,
  type JourneyUnpinHandlers
} from './journey-unpin-handlers'
import { CanvasSnapGuidesLayer } from './CanvasSnapGuidesLayer'
import {
  CANVAS_SNAP_SCREEN_THRESHOLD_PX,
  computeCanvasSnap,
  type SnapGuide,
  type SnapNodeBox
} from '@shared/domain/canvas-snap'
import { computeCanvasJourneyGeometry } from '@shared/domain/journey-placement-geometry'
import { pickerCoverURL, previewFileFor } from './canvas-thumbnail-model'
import { api } from '../../shared/api'
import { useEmbedHostOrigin } from '../../shared/use-embed-host-origin'
import { recordCoverURL } from '@shared/remote-image'
import { useI18n } from '../../i18n'
import { useAppStore } from '../../app/store'
import { refreshThemeColors, themeColors } from '../../shared/tokens'
import { useTheme } from '../../shared/useTheme'
import { titleBarPlatform } from '../../shared/platform'
import { Modal } from '../../shared/Modal'
import { ConfirmDialog } from '../../shared/ConfirmDialog'
import { CanvasThumbnail } from './CanvasThumbnail'
import { JourneyGroupShape } from './JourneyGroupShape'
import { JourneyInspectorBody } from './JourneyInspectorBody'
import {
  EraserIcon,
  FitIcon,
  ImageIcon,
  MinusIcon,
  NoteAddIcon,
  NoteIcon,
  PanIcon,
  PenIcon,
  PlusIcon,
  RecordIcon,
  SelectIcon
} from '../../shared/icons'

/**
 * Canvas 空间的两级结构（对标 iOS CanvasListView → CanvasWorkspaceView）：
 *
 * - **Gallery**：画布集合页。真实空间缩略图（`CanvasThumbnail`，复刻 iOS
 *   CanvasThumbnailPreview 的选点与包围盒算法）、新建、重命名、删除。
 * - **Workspace**：一块画布的工作区。节点 / 便签 / 笔迹全部**世界坐标**，
 *   Stage 只承担缩放平移；笔迹宽度按绘制时的视口比例折算，屏幕观感稳定。
 *
 * 播放对标 iOS CanvasNodeCard：`playingNodeId` 全局唯一，同一时刻只有一个
 * 节点在播；本地视频走 `<video>`，无本地文件但 Embed 合法（YouTube/B 站，
 * `embedURL` 只由内容 ID 拼）走 iframe；切画布 / 返回 Gallery / 卸载都停。
 * 双击打开原记录（跨页导航走 store）；画布备注只写 `CanvasNode.annotation`，
 * 与 Record.note 是两个字段。
 */

type SaveState = 'idle' | 'saving' | 'saved' | 'error'
type StudioTool = CanvasTool | 'select' | 'hand' | 'note'
type LoadState = 'loading' | 'ready' | 'error'

/* 笔迹颜色是画的内容，不是界面主题：切深浅色时它不该跟着变，
   否则用户昨天画的墨绿今天会变成浅米色。 */
const PEN_COLORS = ['#30372f', '#849779', '#97765a', '#9a9f97', '#a8503f']
const NOTE_COLORS = ['#f6f2df', '#e3e9df', '#e8ebe5', '#f7e8df']
const PICKER_PAGE = 60

/** 节点播放解析的输入（record* 字段 → 纯函数入参的唯一转换点）。 */
function playbackInputOf(node: CanvasNodeWithRecord): CanvasPlaybackInput {
  return {
    carrier: node.recordCarrier,
    mediaPath: node.recordMediaPath,
    provider: node.recordProvider,
    platformContentId: node.recordPlatformContentID,
    urlString: node.recordURLString
  }
}

/**
 * 节点可用的远程封面（与 Records 列表同一个函数：记录字段优先，YouTube
 * 用官方缩略图兜底）。没有本地预览文件时卡片用它，避免只剩一块空占位。
 */
function coverURLOf(node: CanvasNodeWithRecord): string | null {
  return recordCoverURL({
    thumbnailUrl: node.recordThumbnailURL,
    provider: node.recordProvider,
    platformContentId: node.recordPlatformContentID,
    urlString: node.recordURLString
  })
}

/**
 * 某个节点能否播放、走哪条路径（对标 iOS CanvasNodeCard.canPlay）。
 *
 * 与播放面共用 `resolveCanvasPlayback`：显示播放入口和真正产出播放地址
 * 是同一个判定，不会出现「badge 在、点开黑框」。YouTube 的 EmbedHost
 * 包装页只在生成 src 时介入（`canvasPlaybackSource`），不影响可播判定。
 */
function playbackOf(node: CanvasNodeWithRecord): 'local' | 'embed' | null {
  const plan = resolveCanvasPlayback(playbackInputOf(node))
  return plan.kind === 'none' ? null : plan.kind
}

/** 全部内容的世界坐标矩形（节点 + 便签 + 笔迹逐点）：装窗计算的唯一输入。 */
/**
 * 一条 Journey 的事件摆位 → `event_id` 索引的 Map。
 *
 * 服务端返回的是数组（分组行 + 事件行混在一起），渲染时按事件逐个查坐标，
 * 转一次 Map 免得每帧 O(n²)。分组行（`event_id === null`）不进这张表——
 * 它是外框的位置，由 `journey.placement` 单独给。
 */
function journeyPlacements(journey: CanvasJourney): Map<string, CanvasJourneyPlacement> {
  const map = new Map<string, CanvasJourneyPlacement>()
  for (const node of journey.nodes) {
    if (!node.event_id) continue
    map.set(node.event_id, node)
  }
  return map
}

function contentRects(
  nodes: CanvasNodeWithRecord[],
  notes: CanvasNote[],
  strokes: CanvasStroke[],
  journeys: CanvasJourney[] = []
): Array<{ x: number; y: number; width: number; height: number }> {
  const rects: Array<{ x: number; y: number; width: number; height: number }> = []
  for (const node of nodes) {
    rects.push({ x: node.positionX, y: node.positionY, width: node.width, height: node.height })
  }
  for (const note of notes) {
    rects.push({ x: note.positionX, y: note.positionY, width: note.width, height: note.height })
  }
  /*
   * Journey 分组也要进包围盒，否则「适配全部内容」会把整组推出视口。
   *
   * 与布局占用共用同一份 Geometry Domain：托盘（含标题条 + 底部通道）与
   * 超出托盘的 Event 卡片都纳入，折叠态只计实际可见托盘。不再直接拿
   * SQLite 中的旧 width/height 当最终视觉边界。
   */
  for (const journey of journeys) {
    const bounds = computeCanvasJourneyGeometry(journey).visualBounds
    rects.push({
      x: bounds.x - 6,
      y: bounds.y - 6,
      width: bounds.width + 12,
      height: bounds.height + 12
    })
  }
  for (const stroke of strokes) {
    for (let i = 0; i < stroke.points.length; i += 2) {
      rects.push({ x: stroke.points[i], y: stroke.points[i + 1], width: 0, height: 0 })
    }
  }
  return rects
}

const EMPTY_SNAP_GUIDES: readonly SnapGuide[] = []

/** 参考线状态签名：只由参考线几何/对齐关系决定，用于避免拖动中每帧 setState。 */
function snapGuideSignatureOf(guides: readonly SnapGuide[]): string {
  if (guides.length === 0) return ''
  return guides
    .map(
      (guide) =>
        `${guide.axis}:${guide.position}:${guide.movingAnchor}:${guide.candidateAnchor}:${guide.candidateId}`
    )
    .join('|')
}

/** Batch 5.6：拖动开始时的 Record 候选快照（排除自身、世界坐标、按 ID 稳定排序）。 */
function snapCandidatesFor(nodeId: string, nodes: readonly CanvasNodeWithRecord[]): SnapNodeBox[] {
  return nodes
    .filter((item) => item.id !== nodeId)
    .map((item) => ({
      id: item.id,
      x: item.positionX,
      y: item.positionY,
      width: item.width,
      height: item.height
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export function CanvasPage() {
  const { t, formatDate, formatNumber } = useI18n()

  // 订阅外观：切浅色/深色时这一层重渲染，下面各个 Shape 取色时 `themeColors()`
  // 会发现 `data-theme` 变了并重读（见 shared/tokens.ts）。画布是唯一读不到
  // CSS 的地方，所以也只有这里需要显式订阅——其余界面由 CSS 变量自己换。
  useTheme()
  /** 参考线颜色跟随当前主题（themeColors 带主题缓存与自动失效）。 */
  const snapGuideColor = themeColors().espresso

  // ===== 视图层级 =====
  const [view, setView] = useState<'gallery' | 'workspace'>('gallery')
  const [canvases, setCanvases] = useState<Canvas[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)

  /**
   * 工作区有自己的工具栏，且画布要顶到窗口上沿：这段时间隐藏全局顶栏。
   * 在 layout 阶段切 body class，避免先画一帧带顶栏的布局再跳。
   */
  useLayoutEffect(() => {
    document.body.classList.toggle('canvas-workspace', view === 'workspace')
    return () => document.body.classList.remove('canvas-workspace')
  }, [view])

  // ===== Gallery =====
  const [galleryLoading, setGalleryLoading] = useState(true)

  // ===== Workspace =====
  const [nodes, setNodes] = useState<CanvasNodeWithRecord[]>([])
  const [edges, setEdges] = useState<CanvasEdge[]>([])
  const [notes, setNotes] = useState<CanvasNote[]>([])
  const [strokes, setStrokes] = useState<CanvasStroke[]>([])
  /**
   * 画布上的 Journey：与 `nodes` 并列的另一类内容。
   * **不是** CanvasNode——Journey 有自己的领域表，这里只是同屏展示。
   */
  const [journeys, setJourneys] = useState<CanvasJourney[]>([])
  /** 选中的 Journey 分组 / 组内事件（Inspector 用）。 */
  const [selectedJourneyId, setSelectedJourneyId] = useState<string | null>(null)
  const [selectedJourneyEventId, setSelectedJourneyEventId] = useState<string | null>(null)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null)
  const [viewport, setViewport] = useState<CanvasViewport>({ scale: 1, offsetX: 0, offsetY: 0 })
  const [error, setError] = useState<string | null>(null)
  const [size, setSize] = useState({ width: 800, height: 600 })
  const [tool, setTool] = useState<StudioTool>('select')
  const [penColor, setPenColor] = useState(PEN_COLORS[0])
  /** 右侧浮层同一时间只有一个：'picker' 选记录，'inspector' 看选中内容。 */
  const [sidePanel, setSidePanel] = useState<'picker' | 'inspector' | null>(null)
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [dialog, setDialog] = useState<{
    kind: 'create' | 'rename' | 'delete'
    canvasId?: string
    value: string
  } | null>(null)
  const [focusMode, setFocusMode] = useState(false)
  const [saveState, setSaveState] = useState<SaveState>('idle')
  /** Batch 5.7.3.3：Drop 等写操作完成后自增，通知 HUD 重新查询 Main 权威历史状态。 */
  const [historyTick, setHistoryTick] = useState(0)
  /**
   * Batch 6.3.3.2：画布级共享操作协调器。HUD 的 Confirm / Undo / Redo 与后续
   * Inspector Journey Unpin 共用这一个实例；useState 惰性初始化保证同一组件
   * 生命周期内只有一个实例、重渲染引用稳定，切换画布不重建（跨 Canvas 由
   * Coordinator 按 canvasId 隔离 lease）。不使用模块级单例，避免隐式全局状态。
   */
  const [operationCoordinator] = useState(() => new CanvasOperationCoordinator())
  /**
   * Batch 6.3.3.4：当前画布在途操作 lease 投影（与 HUD 同一订阅模式）。
   * getSnapshot 返回 Coordinator 的冻结 lease 或 null——同一租约存续期间引用
   * 稳定，满足 useSyncExternalStore 的稳定快照要求；canvasId 切换时依赖数组
   * 变化重新观察新画布。该布尔驱动：Inspector Unpin 入口禁用 + Journey
   * Group/Event 拖动门控（本批明确接受的 UX 收紧：任意 lease 在途期间
   * Journey 不可拖动，Record 节点行为不变）。
   */
  const subscribeOperationLease = useCallback(
    (listener: () => void) => operationCoordinator.subscribe(listener),
    [operationCoordinator]
  )
  const getOperationLeaseSnapshot = useCallback(
    () => operationCoordinator.snapshot(activeId ?? ''),
    [operationCoordinator, activeId]
  )
  const activeOperationLease = useSyncExternalStore(subscribeOperationLease, getOperationLeaseSnapshot)
  const operationLeaseBusy = activeOperationLease !== null
  /** Batch 5.7.3.3：Record 节点拖拽进行中——期间禁用 Undo / Redo（按钮与快捷键）。 */
  const [nodeDragActive, setNodeDragActive] = useState(false)
  /** Batch 5.7.3.3 Final Gate：Journey Group / Event 拖动进行中（HUD 禁用来源）。 */
  const [journeyDragActive, setJourneyDragActive] = useState(false)
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null)
  const [draft, setDraft] = useState<CanvasStroke | null>(null)
  /** 播放状态全局唯一：对标 iOS playingNodeID。 */
  const [playingNodeId, setPlayingNodeId] = useState<string | null>(null)
  /** 右键菜单（DOM，fixed 定位）。 */
  const [contextMenu, setContextMenu] = useState<{ nodeId: string; x: number; y: number } | null>(null)
  /** 手动连线：从节点锚点拖出的进行中连线（起点与当前指针都是世界坐标）。 */
  const [linkDrag, setLinkDrag] = useState<{
    fromNodeId: string
    fromX: number
    fromY: number
    x: number
    y: number
  } | null>(null)
  /** 拖到目标节点后、建边前待确认的关系标签。 */
  const [linkLabelDraft, setLinkLabelDraft] = useState<{
    fromNodeId: string
    toNodeId: string
    value: string
  } | null>(null)
  /** 选中的连线：高亮 + Delete / ✕ 删除。 */
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null)
  /** 悬停中的节点（连线锚点的显示条件）。 */
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  /** 画布备注编辑态（node-panel 内）。 */
  const [annotationDraft, setAnnotationDraft] = useState<{ id: string; value: string } | null>(null)
  /** 内容加载状态：失败不是空画布——保留上一份内容 + 横幅重试。 */
  const [loadState, setLoadState] = useState<LoadState>('loading')

  // 关系流动脉冲（Phase 1）：只在真实 edge_created 后短暂存在。
  // activeCount 是纯读快照：脉冲开始/结束各触发一次重渲染，ticker 的逐帧
  // 版本推进不会改变这个数字，因此不会每帧重渲染整页。
  const activePulseCount = useSyncExternalStore(edgePulses.subscribe, () => edgePulses.activeCount())

  // ===== Picker（分页 + 多选）=====
  const [pickerRecords, setPickerRecords] = useState<RecordItem[]>([])
  const [pickerHasMore, setPickerHasMore] = useState(false)
  const [pickerLoading, setPickerLoading] = useState(false)
  const [pickerLoadingMore, setPickerLoadingMore] = useState(false)
  const [pickerSearch, setPickerSearch] = useState('')
  /** 可加入画布的 Journey 清单（§4.2 的画布内选择面板）。 */
  const [pickerJourneys, setPickerJourneys] = useState<JourneyCard[]>([])
  const [pickerJourneyBusy, setPickerJourneyBusy] = useState<string | null>(null)
  const [pickerCarrier, setPickerCarrier] = useState<'all' | 'image' | 'video' | 'link' | 'text'>('all')
  /** 多选跨筛选保留：iOS 同款（picked: [Record]，换载体不清）。 */
  const [pickedItems, setPickedItems] = useState<Map<string, RecordItem>>(new Map())
  const [pickerError, setPickerError] = useState<string | null>(null)

  const active = canvases.find((canvas) => canvas.id === activeId) ?? null

  // 画布切换时重置拖拽态，避免上一画布中断的拖拽残留禁用新画布的历史操作。
  useEffect(() => {
    setNodeDragActive(false)
    // Journey 活动拖动只作用于当前画布：切换即失去归属，旧拖动不得禁用新画布历史操作。
    journeyDragKeys.current.clear()
    setJourneyDragActive(false)
  }, [activeId])
  /**
   * 画布容器元素用**回调 ref** 存进 state：Gallery / Workspace 两级视图下，
   * wrap 元素在首次渲染（Gallery 分支）时还不存在——普通 ref + `[]` 依赖的
   * effect 会在那时拿到 null 然后永远不再执行，ResizeObserver 就挂空了
   * （size 停在默认 800×600，装窗全错）。元素真正挂载时这里触发重渲染。
   */
  const [wrapElement, setWrapElement] = useState<HTMLDivElement | null>(null)
  const panRef = useRef<{ pointerX: number; pointerY: number; offsetX: number; offsetY: number } | null>(null)
  const spaceRef = useRef(false)
  /** 悬停清除定时器：锚点长在节点边界上，指针离开卡片时要延迟卸载才够得着。 */
  const hoverTimer = useRef(0)
  const saveTimer = useRef(0)
  const pickerSeq = useRef(0)
  /** 内容加载请求序号：只有最新一次请求可以更新页面（防跨画布竞态）。 */
  const loadSeq = useRef(0)
  const pickerQueryRef = useRef<{ search: string; carrier: 'all' | 'image' | 'video' | 'link' | 'text'; offset: number }>({
    search: '',
    carrier: 'all',
    offset: 0
  })
  /**
   * 节点拖拽的实时坐标走 liveDrag store（内存临时态，见 canvas-live-drag.ts）。
   * 这两个 ref 只服务于「保存失败回滚」的竞态守卫：
   * - activeDrags：正在拖拽中的节点——第二次拖拽进行中时，第一次拖拽迟到的
   *   保存失败**不得**触发 setNodes 回滚（否则 Konva 节点会在拖拽中跳位）。
   * - dragSeq：每个节点 dragend 的序号——失败回滚只认「自己仍是最新一次
   *   dragend 且该节点已不在拖拽中」，迟到的失败静默放弃。
   */
  const activeDrags = useRef(new Set<string>())
  const dragSeq = useRef(new Map<string, number>())
  /**
   * 正在拖动的节点对应的 Konva 节点：吸附预览让 React 受控 x/y 停在吸附线，
   * 但 Konva 自身拖拽位置仍是原始指针坐标；dragend 必须把 Konva 节点显式
   * 对回最终提交坐标，否则松手后会停在未吸附位置（而数据库是吸附后坐标）。
   */
  const nodeDragNodes = useRef(new Map<string, KonvaNode>())
  /**
   * Batch 5.6 / 5.6.1：Record 节点软吸附会话与参考线。
   * - snapSession：本次拖动开始时的画布归属与候选快照（预览与 dragend 提交共用同一份）；
   * - snapSuppressed：Escape / Pointer Cancel / 失焦等中断后，本次拖动内不再显示参考线；
   * - snapGuideSignature：签名不变时不 setState，拖动中不重渲染整页；
   * - snapScaleRef：阈值按当前 Stage 缩放换算（10 屏幕像素 → 世界单位）。
   */
  const [snapGuides, setSnapGuides] = useState<readonly SnapGuide[]>(EMPTY_SNAP_GUIDES)
  const snapSession = useRef<{
    nodeId: string
    canvasId: string | null
    candidates: SnapNodeBox[]
    /** Batch 5.7.2：DragStart 权威基线，供 canvas:node:drop CAS 校验。 */
    baseline: {
      positionX: number
      positionY: number
      isPositionManual: boolean
      width: number
      height: number
    }
  } | null>(null)
  const snapSuppressed = useRef(false)
  const snapGuideSignature = useRef('')
  const snapScaleRef = useRef(viewport.scale)
  snapScaleRef.current = viewport.scale
  /** Batch 5.4：Journey 实体级取消 / 序列 / 提交队列（按 LiveDragKey 隔离）。 */
  const journeyGuard = useRef(new JourneyDragGuard())
  const journeyDragNodes = useRef(new Map<LiveDragKey, KonvaNode>())
  /**
   * Batch 5.7.3.3 Final Gate：按 LiveDragKey 记录进行中的 Journey 拖动（同步 ref，
   * 事件入口即时生效）。Group 与 Event 的拖动生命周期互不假设不会交错——每次
   * dragstart 添加、对应 dragend / cancel 只移除自己的 key，不误清其他活动拖动。
   */
  const journeyDragKeys = useRef(new Set<LiveDragKey>())
  /** 已确认的持久化 CAS 基线，只由 loadContent 与成功 IPC 返回值维护，绝不混用乐观状态。 */
  const journeyConfirmed = useRef(new Map<LiveDragKey, JourneyPlacementCasBaseline>())
  const activeIdRef = useRef<string | null>(null)
  activeIdRef.current = activeId
  /**
   * Batch 6.3.3.3：页面存活判定（G3）。不能只用 activeIdRef 作为存活证明——
   * 整个 CanvasPage 卸载后，activeIdRef 仍持有最后一次画布 id，旧请求必须能
   * 区分「画布切换」与「页面已卸载」。StrictMode 双挂载下 effect 重新置 true，
   * 真实卸载后置 false，在途闭包据此跳过一切 UI 收尾。
   */
  const canvasPageAliveRef = useRef(true)
  useEffect(() => {
    canvasPageAliveRef.current = true
    return () => {
      canvasPageAliveRef.current = false
    }
  }, [])
  /** 当前已渲染的最新 Journey DTO（Unpin handler 在取得 Lease 后读取，不用旧闭包快照）。 */
  const journeysRef = useRef<CanvasJourney[]>([])
  journeysRef.current = journeys
  /**
   * Batch 6.3.3.3：Unpin 入口的交互守卫快照——与 HUD disabled 同一来源集合
   * （播放 / 连线拖出 / 笔记编辑 / 保存中 / 节点拖动 / Journey 拖动 / 弹窗 / 切换器）。
   * 每次 render 刷新，handler 调用时读取最新值。
   */
  const interactionBlockedRef = useRef(false)
  interactionBlockedRef.current = Boolean(
    playingNodeId ||
      linkDrag ||
      editingNoteId ||
      saveState === 'saving' ||
      nodeDragActive ||
      journeyDragActive ||
      dialog ||
      switcherOpen
  )

  /** 参考线状态写入：签名不变不触发 setState（拖动中每帧调用也不重渲染整页）。 */
  const applySnapGuides = useCallback((guides: readonly SnapGuide[]) => {
    const signature = snapGuideSignatureOf(guides)
    if (signature === snapGuideSignature.current) return
    snapGuideSignature.current = signature
    setSnapGuides(guides.length === 0 ? EMPTY_SNAP_GUIDES : guides)
  }, [])

  const clearSnapGuides = useCallback(() => {
    if (snapGuideSignature.current === '') return
    snapGuideSignature.current = ''
    setSnapGuides(EMPTY_SNAP_GUIDES)
  }, [])

  /** Escape / Pointer Cancel / 失焦 / 页面隐藏：清参考线，并在本次拖动内抑制其重新出现。 */
  const interruptNodeSnap = useCallback(() => {
    snapSuppressed.current = true
    clearSnapGuides()
  }, [clearSnapGuides])

  // E2E / 调试观测点：仅参考线存在时写入，清空 / 切换 / 卸载立即移除（与 data-journey-preview 同约定）。
  useEffect(() => {
    if (typeof document === 'undefined') return
    const wrap = document.querySelector('.canvas-wrap')
    if (!wrap) return
    if (snapGuides.length === 0) {
      wrap.removeAttribute('data-snap-guides')
    } else {
      wrap.setAttribute('data-snap-guides', JSON.stringify(snapGuides))
    }
    return () => {
      wrap.removeAttribute('data-snap-guides')
    }
  }, [snapGuides])

  /** Journey 拖动活动 key 的同步登记/释放（HUD 禁用状态由 journeyDragActive 投影）。 */
  const beginJourneyDrag = useCallback((key: LiveDragKey) => {
    if (journeyDragKeys.current.has(key)) return
    journeyDragKeys.current.add(key)
    setJourneyDragActive(true)
  }, [])
  const endJourneyDrag = useCallback((key: LiveDragKey) => {
    if (!journeyDragKeys.current.delete(key)) return
    setJourneyDragActive(journeyDragKeys.current.size > 0)
  }, [])

  /**
   * 统一取消入口：抑制 stopDrag() 引发的 dragend → 停 Konva 拖动 → 清对应 LiveDrag key。
   * 只清指定实体（Escape/blur 等取消所有当前拖动实体），不误伤无关节点。
   */
  const cancelJourneyDrag = useCallback((target?: LiveDragKey) => {
    const keys = target ? [target] : [...journeyDragNodes.current.keys()]
    for (const key of keys) {
      const node = journeyDragNodes.current.get(key)
      journeyDragNodes.current.delete(key)
      journeyGuard.current.suppressCommit(key)
      try {
        node?.stopDrag()
      } finally {
        // Konva stopDrag() 同步触发 dragend 并消费抑制标志；未在拖动中则立即清除
        journeyGuard.current.clearSuppression(key)
      }
      liveDrag.clear(key)
    }
    // 被取消的拖动同样结束其活动态：指定目标只移除该 key，取消全部则整组清空。
    if (target) {
      for (const key of keys) journeyDragKeys.current.delete(key)
    } else {
      journeyDragKeys.current.clear()
    }
    setJourneyDragActive(journeyDragKeys.current.size > 0)
  }, [])
  /**
   * Canvas Activity（Phase 1）：MCP 写操作的事件流（新→旧保序，上限 50）。
   * 实时推送 + 打开画布时补拉 Main 内存缓存（去重合并）。
   */
  const [activityEvents, setActivityEvents] = useState<CanvasActivityEvent[]>([])
  const [activityOpen, setActivityOpen] = useState(false)
  /** AI 自动布局过渡：同一时间至多一个在跑，新事件取消旧的。 */
  const arrangeTween = useRef<{ frame: number; moves: CanvasActivityMove[] } | null>(null)

  const selectedNode = nodes.find((node) => node.id === selectedNodeId) ?? null
  const selectedNote = notes.find((note) => note.id === selectedNoteId) ?? null
  /** 选中的 Journey 分组（Inspector 与高亮共用同一份派生值）。 */
  const selectedJourney =
    journeys.find((item) => item.placement.journey_id === selectedJourneyId) ?? null
  const addedRecordIds = useMemo(() => new Set(nodes.map((node) => node.recordID)), [nodes])

  /** 悬停节点：立即显示、延迟清除——锚点在节点边界上，指针离开卡片时不能立刻卸载。 */
  const hoverNode = useCallback((id: string | null) => {
    window.clearTimeout(hoverTimer.current)
    if (id) {
      setHoveredNodeId(id)
      return
    }
    hoverTimer.current = window.setTimeout(() => setHoveredNodeId(null), 220)
  }, [])

  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])

  // 卸载兜底：先取消进行中的 Journey 拖动，再清掉拖拽临时坐标与 pending RAF。
  useEffect(
    () => () => {
      cancelJourneyDrag()
      journeyGuard.current.clearAll()
      journeyDragNodes.current.clear()
      liveDrag.clearAll()
      edgePulses.clearAll()
      snapSession.current = null
      snapSuppressed.current = false
      snapGuideSignature.current = ''
      nodeDragNodes.current.clear()
      if (arrangeTween.current) {
        cancelAnimationFrame(arrangeTween.current.frame)
        arrangeTween.current = null
      }
    },
    [cancelJourneyDrag]
  )

  // Batch 5.4 / 5.6：Escape / Pointer Cancel / 窗口失焦 / 页面隐藏统一取消 Journey 拖动并清理节点参考线。
  useEffect(() => {
    const onBlurOrCancel = () => {
      cancelJourneyDrag()
      interruptNodeSnap()
    }
    const onVisibility = () => {
      if (document.hidden) {
        cancelJourneyDrag()
        interruptNodeSnap()
      }
    }
    window.addEventListener('blur', onBlurOrCancel)
    window.addEventListener('pointercancel', onBlurOrCancel)
    window.addEventListener('touchcancel', onBlurOrCancel)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('blur', onBlurOrCancel)
      window.removeEventListener('pointercancel', onBlurOrCancel)
      window.removeEventListener('touchcancel', onBlurOrCancel)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [cancelJourneyDrag, interruptNodeSnap])

  // 返回 Gallery / 离开工作区：不在画布上留下参考线、残留拖动预览或拖动会话。
  useEffect(() => {
    if (view === 'workspace') return
    snapSession.current = null
    snapSuppressed.current = false
    snapGuideSignature.current = ''
    setSnapGuides(EMPTY_SNAP_GUIDES)
    nodeDragNodes.current.clear()
    liveDrag.clearAll()
  }, [view])

  /**
   * AI 自动布局过渡（nodes_arranged）：事件里的 from/to 都是数据库真实坐标。
   * React state 直接落到目标（最终状态永远等于数据库），过渡期间用 liveDrag
   * 的临时坐标逐帧覆盖——节点（按节点订阅）与关联边（整层订阅）读同一来源，
   * 全程跟随；结束清除临时态，画面即为目标位置。350~600ms ease-in-out。
   */
  const runArrangeTransition = useCallback((moves: CanvasActivityMove[]) => {
    if (prefersReducedMotion()) return // 减少动效：直接落位（state 已是目标），不做运动
    if (arrangeTween.current) {
      cancelAnimationFrame(arrangeTween.current.frame)
      arrangeTween.current = null
    }
    const duration = Math.min(600, 350 + moves.length * 12)
    const easeInOut = (t: number): number => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2)
    const startAt = performance.now()
    const tween = { frame: 0, moves }
    arrangeTween.current = tween
    // 起点：该节点当前临时位置（连续两次布局不闪跳），否则事件里的 from
    const fromPositions = new Map(
      moves.map((move) => [
        move.nodeId,
        liveDrag.getKeySnapshot(canvasLiveDragKey.node(move.nodeId)) ?? { x: move.fromX, y: move.fromY }
      ])
    )
    const step = (): void => {
      if (arrangeTween.current !== tween) return // 已被新事件取代
      const now = performance.now()
      const t = Math.min(1, (now - startAt) / duration)
      const eased = easeInOut(t)
      for (const move of tween.moves) {
        if (activeDrags.current.has(move.nodeId)) continue // 用户正在手动拖：不打架
        const from = fromPositions.get(move.nodeId) ?? { x: move.fromX, y: move.fromY }
        liveDrag.set(
          canvasLiveDragKey.node(move.nodeId),
          from.x + (move.toX - from.x) * eased,
          from.y + (move.toY - from.y) * eased
        )
      }
      if (t < 1) {
        tween.frame = requestAnimationFrame(step)
      } else {
        for (const move of tween.moves) {
          if (!activeDrags.current.has(move.nodeId)) liveDrag.clear(canvasLiveDragKey.node(move.nodeId))
        }
        arrangeTween.current = null
      }
    }
    tween.frame = requestAnimationFrame(step)
  }, [])

  /**
   * Activity 订阅（仅 workspace + 当前画布）：实时推送驱动面板与动画；
   * 打开时补拉 Main 内存缓存（只读当前画布、去重合并），错过页面没开的事件
   * 也能在面板里看到，但**不为缓存事件补放动画**——动画只属于刚刚发生的操作。
   */
  useEffect(() => {
    if (view !== 'workspace' || !activeId) return
    const unsubscribe = api.canvas.onActivity((event) => {
      if (event.canvasId !== activeId) return
      setActivityEvents((current) => [...current, event].slice(-50))
      if (event.operation.kind === 'edge_created') {
        edgePulses.start(event.operation.edgeId)
      }
      if (event.operation.kind === 'nodes_arranged') {
        runArrangeTransition(event.operation.moves)
      }
    })
    void api.canvas
      .recentActivity(activeId)
      .then((recent) => {
        setActivityEvents((current) => {
          const seen = new Set(current.map((item) => item.eventId))
          return [...current, ...recent.filter((item) => !seen.has(item.eventId))].slice(-50)
        })
      })
      .catch(() => undefined)
    return () => unsubscribe()
  }, [view, activeId, runArrangeTransition])

  /** 世界坐标命中的节点（从最上层往下找；excludeId 排除拖拽起点自身）。 */
  const nodeAtWorld = (x: number, y: number, excludeId?: string): CanvasNodeWithRecord | null => {
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index]
      if (node.id === excludeId) continue
      if (
        x >= node.positionX &&
        x <= node.positionX + node.width &&
        y >= node.positionY &&
        y <= node.positionY + node.height
      ) {
        return node
      }
    }
    return null
  }

  /** 收线：落在另一个节点上就建边（已有连线则改为选中），落在空白处取消。 */
  const finishLinkDrag = (pointer: { x: number; y: number } | null) => {
    const drag = linkDrag
    setLinkDrag(null)
    if (!drag || !pointer || !active) return
    const fromNodeId = drag.fromNodeId
    const world = screenToWorld(pointer, viewport)
    const target = nodeAtWorld(world.x, world.y, fromNodeId)
    if (!target) return
    const existing = edges.find(
      (edge) =>
        (edge.fromNodeID === fromNodeId && edge.toNodeID === target.id) ||
        (edge.fromNodeID === target.id && edge.toNodeID === fromNodeId)
    )
    if (existing) {
      setSelectedEdgeId(existing.id) // 已经连过：选中这条边，不重复建
      return
    }
    setLinkLabelDraft({ fromNodeId, toNodeId: target.id, value: t.canvas.link.defaultLabel })
  }

  const openRecord = useAppStore((state) => state.openRecord)
  const openRecordId = useAppStore((state) => state.openRecordId)

  // 顶栏「快速添加 → 新建一块画布」：回到 Gallery 再开这里原有的新建弹窗。
  const setModule = useAppStore((state) => state.setModule)
  const pendingCreate = useAppStore((state) => state.pendingCreate)
  const consumeCreate = useAppStore((state) => state.consumeCreate)
  useEffect(() => {
    if (!pendingCreate) return
    if (consumeCreate() === 'canvas') {
      setView('gallery')
      setActiveId(null)
      setDialog({ kind: 'create', value: t.canvas.newCanvasName })
    }
  }, [pendingCreate, consumeCreate, t])

  const withSave = useCallback(async <T,>(task: () => Promise<T>): Promise<T> => {
    setSaveState('saving')
    try {
      const result = await task()
      setSaveState('saved')
      window.clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => setSaveState('idle'), 1600)
      return result
    } catch (cause) {
      setError((cause as Error).message)
      setSaveState('error')
      throw cause
    }
  }, [])

  /** 从权威画布 DTO 刷新已确认 CAS 基线（loadContent 使用 Batch 5.5.1 共用 helper）。 */
  const syncJourneyConfirmed = useCallback((list: CanvasJourney[]) => {
    syncJourneyBaselinesFromCanvas(journeyConfirmed.current, list)
  }, [])

  /** Journey 提交的 UI 保存状态回调（仅由最新且当前画布的操作触发）。 */
  const journeySaveHandlers = useMemo(() => ({
    onSaving: () => setSaveState('saving'),
    onSaved: () => {
      setSaveState('saved')
      window.clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => setSaveState('idle'), 1600)
    },
    onConflict: () => {
      setError('')
      setSaveState('idle')
    }
  }), [])

  const loadCanvases = useCallback(async () => {
    try {
      const next = await api.canvas.list()
      setCanvases(next)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setGalleryLoading(false)
    }
  }, [])

  /**
   * 内容加载。请求序号防竞态：快速切换画布时，旧画布的响应返回更晚也**必须**
   * 被丢弃，不能覆盖新画布的数据（用户会把旧内容当成放错位置的数据）。
   *
   * silent（同画布重试/写后刷新）：失败保留上一份有效内容，不把「读不到」画成
   * 空画布；跨画布的切换由 activeId effect 先清空再加载。
   *
   * Batch 6.3.3.3：返回明确的完成结果（CanvasContentLoadResult）。过期请求的
   * 提前 return 同样会让 Promise resolve——Unpin Handler 必须区分「本次请求
   * 真正应用了数据」（applied）与「被更高序列取代」（superseded）/「画布不
   * 活动或页面已卸载」（inactive）/「真实失败」（failed）。现有只关注副作用的
   * 调用方忽略返回值即可，数据读取与状态更新语义不变；入口的存活 / 活动画布
   * 前置判定让过期请求不再发起 IPC、也不再推进 loadSeq（不会误杀在途的新
   * 画布加载）。
   */
  const loadContent = useCallback(
    async (canvasId: string, silent = false): Promise<CanvasContentLoadResult> => {
      if (!canvasPageAliveRef.current || activeIdRef.current !== canvasId) {
        return { status: 'inactive' }
      }
      const seq = ++loadSeq.current
      if (!silent) setLoadState('loading')
      try {
        const [nextNodes, nextNotes, nextStrokes, nextJourneys, nextEdges] = await Promise.all([
          api.canvas.nodes(canvasId),
          api.canvas.notes(canvasId),
          api.canvas.strokes(canvasId),
          api.canvas.journeys(canvasId),
          api.canvas.edges(canvasId)
        ])
        if (seq !== loadSeq.current) return { status: 'superseded' } // 过期响应：丢弃
        if (!canvasPageAliveRef.current || activeIdRef.current !== canvasId) {
          return { status: 'inactive' } // 卸载 / 切换：不提交任何状态、不更新 CAS 基线
        }
        syncJourneyConfirmed(nextJourneys)
        setNodes(nextNodes)
        setNotes(nextNotes)
        setStrokes(nextStrokes)
        setJourneys(nextJourneys)
        setEdges(nextEdges)
        // 注意：这里**不清** Journey 选中——loadContent 在每次写入后也会
        // silent 重取（保存笔记、建连、挪分组都会走到），清了会把刚打开的
        // Inspector 关掉。换画布时的清态由 [activeId] 的 effect 负责。
        setLoadState('ready')
        return { status: 'applied' }
      } catch (cause) {
        if (seq !== loadSeq.current) return { status: 'superseded' } // 过期响应的错误：同样丢弃
        if (!canvasPageAliveRef.current || activeIdRef.current !== canvasId) {
          return { status: 'inactive' }
        }
        const message = (cause as Error).message
        setError(message)
        setLoadState('error')
        return { status: 'failed', message }
      }
    },
    [syncJourneyConfirmed]
  )

  /**
   * Batch 6.3.3.3：HUD 权威 History 刷新屏障的注册槽（G4 身份保护）。
   * HUD mount 时注册其刷新函数（复用 HUD seqRef + fetchStatus），cleanup 注销；
   * 旧 HUD 的 cleanup 绝不误删新 HUD 的注册。HUD 未挂载时 request 立即 false，
   * 不等待不存在的 UI（切回画布由 HUD mount 的权威查询恢复状态）。
   */
  const historyRefreshRegistry = useMemo(() => createHistoryRefreshRegistry(), [])

  /**
   * Batch 6.3.3.3：Journey Manual Unpin 编排 handler（Inspector UI 由
   * 6.3.3.4 消费 journeyUnpinHandlersRef）。与 HUD 共享同一个
   * CanvasOperationCoordinator 实例；changed=true 时先权威重读（applied 才
   * 确认 journeyConfirmed CAS 基线已应用），再等待 HUD History 刷新屏障，
   * 最后才在 finally 按原 lease 身份释放。
   */
  const journeyUnpinHandlers = useMemo(
    () =>
      createJourneyUnpinHandlers({
        coordinator: operationCoordinator,
        getCanvasId: () => activeIdRef.current,
        isActiveCanvas: (canvasId) =>
          canvasPageAliveRef.current && activeIdRef.current === canvasId,
        getJourney: (canvasId, journeyId) =>
          journeysRef.current.find(
            (candidate) =>
              candidate.placement.journey_id === journeyId &&
              candidate.placement.canvas_id === canvasId
          ) ?? null,
        unpinEvent: (input) => api.canvas.unpinJourneyEvent(input),
        unpinJourney: (input) => api.canvas.unpinJourney(input),
        loadContent,
        requestHistoryRefresh: (canvasId) => historyRefreshRegistry.request(canvasId),
        isInteractionBlocked: () => interactionBlockedRef.current
      }),
    [operationCoordinator, loadContent, historyRefreshRegistry]
  )
  /** 6.3.3.4 Inspector 的稳定取用点；render 期赋值与 activeIdRef 同约定。 */
  const journeyUnpinHandlersRef = useRef<JourneyUnpinHandlers | null>(null)
  journeyUnpinHandlersRef.current = journeyUnpinHandlers

  /** 删除一条手动连线（removeEdge 幂等；失败以数据库为准回读）。 */
  const removeEdgeById = useCallback(
    async (edgeId: string): Promise<void> => {
      if (!active) return
      const edge = edges.find((item) => item.id === edgeId)
      if (!edge) return
      try {
        await withSave(() => api.canvas.removeEdge(active.id, edge.fromNodeID, edge.toNodeID))
        setEdges((current) => current.filter((item) => item.id !== edgeId))
        setSelectedEdgeId(null)
      } catch {
        await loadContent(active.id, true)
      }
    },
    [active, edges, withSave, loadContent]
  )

  /** 关系标签确认后建边：同一对节点幂等，只在真新建时把边补进 state。 */
  const confirmLinkLabel = useCallback(async (): Promise<void> => {
    const draft = linkLabelDraft
    if (!draft || !active) return
    const relationshipType = draft.value.trim() || t.canvas.link.defaultLabel
    setLinkLabelDraft(null)
    try {
      const result = await withSave(() =>
        api.canvas.createEdge(active.id, draft.fromNodeId, draft.toNodeId, relationshipType)
      )
      if (result.created) setEdges((current) => [...current, result.edge])
      setSelectedEdgeId(result.edge.id)
    } catch {
      await loadContent(active.id, true)
    }
  }, [linkLabelDraft, active, t, withSave, loadContent])

  useEffect(() => {
    void loadCanvases()
    refreshThemeColors()
  }, [loadCanvases])

  // 打开添加面板时拉一次 Journey 清单：与 records 分页列表并列展示。
  useEffect(() => {
    if (sidePanel !== 'picker') return
    let alive = true
    api.agentJourneys
      .list({ limit: 100, offset: 0 })
      .then((result) => {
        if (alive) setPickerJourneys(result.journeys)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [sidePanel])

  // 进入工作区 / 切换画布：清一切上一块画布的痕迹（内容、选中、播放、视角、
  // Picker 会话），再读新内容。旧内容哪怕多显示一帧，都会被当成「放错位置的数据」。
  useEffect(() => {
    setPlayingNodeId(null)
    setSelectedNodeId(null)
    setSelectedNoteId(null)
    setSelectedJourneyId(null)
    setSelectedJourneyEventId(null)
    setSidePanel(null)
    setContextMenu(null)
    setPickedItems(new Map())
    setEditingNoteId(null)
    fitMeta.current = { didFit: false, width: 0, height: 0, userAdjusted: false }
    setViewport({ scale: 1, offsetX: 0, offsetY: 0 })
    // 切换画布时取消进行中的 Journey 拖动并清掉单例 Store 临时坐标
    cancelJourneyDrag()
    journeyGuard.current.clearAll()
    journeyDragNodes.current.clear()
    liveDrag.clearAll()
    snapSession.current = null
    snapSuppressed.current = false
    snapGuideSignature.current = ''
    setSnapGuides(EMPTY_SNAP_GUIDES)
    nodeDragNodes.current.clear()
    if (!activeId) {
      setNodes([])
      setEdges([])
      setNotes([])
      setStrokes([])
      setJourneys([])
      setLoadState('loading')
      return
    }
    setNodes([])
    setEdges([])
    setNotes([])
    setStrokes([])
    setJourneys([])
    setLoadState('loading')
    void loadContent(activeId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId])

  // MCP / 其他主进程写入后的领域通知：刷新画布列表；当前画布 silent 重取
  // （silent 保留上一份有效内容，不把外部写入画成加载态闪烁）。
  useEffect(
    () =>
      api.app.onChanged((domain) => {
        if (domain !== 'canvas') return
        void loadCanvases()
        if (activeId) void loadContent(activeId, true)
      }),
    [activeId, loadCanvases, loadContent]
  )

  useEffect(() => {
    if (!wrapElement) return
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(wrapElement)
    return () => observer.disconnect()
  }, [wrapElement])

  useEffect(() => {
    document.body.classList.toggle('canvas-focus', focusMode)
    return () => {
      document.body.classList.toggle('canvas-focus', false)
    }
  }, [focusMode])

  // MARK: - Picker 数据（分页 + 搜索去抖，复用 records.list 的数据库谓词）

  const loadPickerPage = useCallback(async (page: 'first' | 'more') => {
    const query = pickerQueryRef.current
    const seq = ++pickerSeq.current
    if (page === 'first') setPickerLoading(true)
    else setPickerLoadingMore(true)
    try {
      const rows = await api.records.list({
        search: query.search,
        carrier: query.carrier === 'all' ? null : query.carrier,
        tagId: null,
        limit: PICKER_PAGE,
        offset: page === 'first' ? 0 : query.offset
      })
      if (seq !== pickerSeq.current) return
      setPickerRecords((current) => {
        const merged = page === 'first' ? rows : [...current, ...rows]
        const seen = new Set<string>()
        return merged.filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)))
      })
      setPickerHasMore(rows.length === PICKER_PAGE)
      query.offset = page === 'first' ? rows.length : query.offset + rows.length
      setPickerError(null)
    } catch (cause) {
      if (seq === pickerSeq.current) setPickerError((cause as Error).message)
    } finally {
      if (seq !== pickerSeq.current) return // 过期响应：状态交给最新请求
      setPickerLoading(false)
      setPickerLoadingMore(false)
    }
  }, [])

  // 搜索 / 筛选变化：200ms 去抖后重读第一页（iOS CanvasRecordPicker 同款节奏）。
  useEffect(() => {
    if (sidePanel !== 'picker') return
    const timer = window.setTimeout(() => {
      pickerQueryRef.current = { search: pickerSearch.trim(), carrier: pickerCarrier, offset: 0 }
      void loadPickerPage('first')
    }, 200)
    return () => window.clearTimeout(timer)
  }, [pickerSearch, pickerCarrier, sidePanel, loadPickerPage])

  // 面板打开时载入第一页；面板一旦离开 picker（关闭/切 Inspector），未提交的
  // 多选立即清空——iOS 同款取消语义，不会残留到下一次打开。
  useEffect(() => {
    if (sidePanel !== 'picker') {
      setPickedItems(new Map())
      return
    }
    if (pickerRecords.length === 0 && !pickerHasMore) {
      pickerQueryRef.current = { search: pickerSearch.trim(), carrier: pickerCarrier, offset: 0 }
      void loadPickerPage('first')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sidePanel])

  // MARK: - Fit All / 100%

  /**
   * 装窗元数据（对标 iOS CanvasWorkspaceView.fitIfNeeded）：
   * 只在「第一次看到非空内容」或「尺寸变了且用户还没动过视角」时装窗；
   * 用户一旦平移/缩放过，自动装窗不再覆盖他的视角。
   */
  const fitMeta = useRef({ didFit: false, width: 0, height: 0, userAdjusted: false })
  const markUserAdjusted = useCallback(() => {
    fitMeta.current.userAdjusted = true
  }, [])

  const fitAll = useCallback(() => {
    setViewport(fitViewport(contentRects(nodes, notes, strokes, journeys), size, 80, CANVAS_LIMITS))
    fitMeta.current = {
      didFit: true,
      width: size.width,
      height: size.height,
      userAdjusted: true
    }
  }, [nodes, notes, strokes, journeys, size])

  // 首次拿到非空内容、或（用户没动过时）尺寸变化：自动装窗。
  // 第一次布局时 ResizeObserver 可能还没报出真实尺寸，按占位值装窗会把
  // 整块内容推出屏幕——这是 iOS 在 fittedSize != canvasSize 时重装窗的原因。
  useEffect(() => {
    if (view !== 'workspace' || !activeId || size.width <= 0) return
    const meta = fitMeta.current
    const empty = nodes.length === 0 && notes.length === 0 && strokes.length === 0 && journeys.length === 0
    if (empty) {
      if (meta.didFit) {
        fitMeta.current = { didFit: false, width: 0, height: 0, userAdjusted: false }
        setViewport({ scale: 1, offsetX: 0, offsetY: 0 })
      }
      return
    }
    const sizeChanged = meta.width !== size.width || meta.height !== size.height
    if (!meta.didFit || (!meta.userAdjusted && sizeChanged)) {
      setViewport(fitViewport(contentRects(nodes, notes, strokes, journeys), size, 80, CANVAS_LIMITS))
      fitMeta.current = { didFit: true, width: size.width, height: size.height, userAdjusted: meta.userAdjusted }
    }
  }, [view, activeId, size, nodes, notes, strokes, journeys])

  // MARK: - 快捷键（输入框聚焦时让路）

  useEffect(() => {
    const isTyping = (target: EventTarget | null): boolean => {
      const element = target as HTMLElement | null
      return !!element && ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === 'Space') spaceRef.current = true
      if (isTyping(event.target)) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') return
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedEdgeId) {
        event.preventDefault()
        void removeEdgeById(selectedEdgeId)
        return
      }
      switch (event.key.toLowerCase()) {
        case 'v': setTool('select'); break
        case 'h': setTool('hand'); break
        case 'p': setTool('pen'); break
        case 'e': setTool('eraser'); break
        case 'n': setTool('note'); break
        case '0': fitAll(); break
        case '1': markUserAdjusted(); setViewport((current) => zoomAt(current, 1, { x: size.width / 2, y: size.height / 2 })); break
        case 'escape':
          interruptNodeSnap()
          if (journeyDragNodes.current.size > 0) {
            cancelJourneyDrag()
            break
          }
          if (linkLabelDraft) setLinkLabelDraft(null)
          else if (linkDrag) setLinkDrag(null)
          else if (contextMenu) setContextMenu(null)
          else if (playingNodeId) setPlayingNodeId(null)
          else if (editingNoteId) setEditingNoteId(null)
          else if (dialog) setDialog(null)
          else if (switcherOpen) setSwitcherOpen(false)
          else if (sidePanel) setSidePanel(null)
          else { setSelectedNodeId(null); setSelectedNoteId(null); setSelectedEdgeId(null); setTool('select') }
          break
      }
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') spaceRef.current = false
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitAll, size, sidePanel, editingNoteId, dialog, switcherOpen, contextMenu, playingNodeId, linkLabelDraft, linkDrag, selectedEdgeId, removeEdgeById, cancelJourneyDrag, interruptNodeSnap])

  // MARK: - 写操作

  const createNote = useCallback(async (): Promise<void> => {
    if (!active) return
    const center = screenToWorld({ x: size.width / 2, y: size.height / 2 }, viewport)
    try {
      const note = await withSave(() => api.canvas.createNote(active.id, center.x - 110, center.y - 90))
      setNotes((current) => [...current, note])
      setSelectedNoteId(note.id)
      setEditingNoteId(note.id)
    } catch {
      await loadContent(active.id, true) // 失败恢复：以数据库为准
    }
  }, [active, size, viewport, withSave, loadContent])

  const updateNote = useCallback(
    async (note: CanvasNote): Promise<void> => {
      const previous = notes.find((item) => item.id === note.id)
      setNotes((current) => current.map((item) => (item.id === note.id ? note : item)))
      try {
        await withSave(() => api.canvas.updateNote(note))
      } catch {
        if (previous) setNotes((current) => current.map((item) => (item.id === previous.id ? previous : item)))
        else if (active) await loadContent(active.id, true)
      }
    },
    [withSave, notes, active, loadContent]
  )

  const removeNote = useCallback(
    async (id: string): Promise<void> => {
      const previous = notes.find((note) => note.id === id)
      setNotes((current) => current.filter((note) => note.id !== id))
      setSelectedNoteId(null)
      setEditingNoteId(null)
      try {
        await withSave(() => api.canvas.removeNote(id))
      } catch {
        // 失败恢复：便签还在库里，把它放回来——界面不能显示「已删除」的假象
        if (previous) setNotes((current) => [...current, previous].sort((a, b) => a.createdAt - b.createdAt))
        else if (active) await loadContent(active.id, true)
      }
    },
    [withSave, notes, active, loadContent]
  )

  const removeNodeById = useCallback(
    async (nodeId: string): Promise<void> => {
      const previous = nodes.find((node) => node.id === nodeId)
      setNodes((current) => current.filter((node) => node.id !== nodeId))
      if (selectedNodeId === nodeId) setSelectedNodeId(null)
      if (playingNodeId === nodeId) setPlayingNodeId(null)
      try {
        await withSave(() => api.canvas.removeNode(nodeId))
      } catch {
        // 失败恢复：节点还在库里，放回原位——不允许「看起来删了、其实没删」
        if (previous) setNodes((current) => [...current, previous])
        else if (active) await loadContent(active.id, true)
      }
    },
    [nodes, selectedNodeId, playingNodeId, withSave, active, loadContent]
  )

  const saveAnnotation = useCallback(async (): Promise<void> => {
    if (!annotationDraft) return
    const { id, value } = annotationDraft
    const previousAnnotation = nodes.find((node) => node.id === id)?.annotation ?? ''
    setNodes((current) => current.map((node) => (node.id === id ? { ...node, annotation: value.trim() } : node)))
    setAnnotationDraft(null)
    try {
      await withSave(() => api.canvas.annotateNode(id, value))
    } catch {
      // 失败恢复：备注没存进去，回滚显示——不允许「看起来保存了、库里没有」
      setNodes((current) => current.map((node) => (node.id === id ? { ...node, annotation: previousAnnotation } : node)))
    }
  }, [annotationDraft, nodes, withSave])

  const addImage = useCallback(async (): Promise<void> => {
    if (!active) return
    try {
      const imported = await api.records.importImage()
      if (!imported) return
      const created = await api.records.create({
        carrier: 'image',
        title: imported.fileName.replace(/\.[a-z0-9]+$/i, ''),
        note: '',
        urlString: '',
        canonicalURL: null,
        platformContentID: null,
        provider: 'generic',
        sourceName: '',
        authorName: '',
        summary: '',
        mediaPath: imported.fileName,
        previewPath: imported.previewName,
        tagIds: []
      })
      const center = screenToWorld({ x: size.width / 2, y: size.height / 2 }, viewport)
      const node = await withSave(() => api.canvas.addNode(active.id, created.id))
      // 程序化落位（搬入视野）：写坐标但不标 manual，避免把自动落位当作用户拖动。
      await api.canvas.placeNode(node.id, center.x - node.width / 2, center.y - node.height / 2)
      await loadContent(active.id, true)
    } catch {
      await loadContent(active.id, true) // 任一步失败：以数据库为准恢复
    }
  }, [active, size, viewport, withSave, loadContent])

  /**
   * 批量加入。两个可靠性要点：
   * 1. **最终坐标进 occupied**——节点被搬进视野后，occupied 必须存 moveNode
   *    之后的坐标，否则同批次后续节点仍按它原来的位置避让，会叠在它上面；
   * 2. **部分失败明确告知**——某一条失败不代表整批回滚，已成功的内容要列出。
   */
  const addPicked = useCallback(async (): Promise<void> => {
    if (!active || pickedItems.size === 0) return
    const batch: Array<{ x: number; y: number; width: number; height: number }> = nodes.map((node) => ({
      x: node.positionX,
      y: node.positionY,
      width: node.width,
      height: node.height
    }))
    const viewLeft = -viewport.offsetX / viewport.scale
    const viewTop = -viewport.offsetY / viewport.scale
    const succeeded: string[] = []
    let lastError: string | null = null
    for (const record of pickedItems.values()) {
      try {
        const node = await withSave(() => api.canvas.addNode(active.id, record.id))
        let finalX = node.positionX
        let finalY = node.positionY
        const inside =
          node.positionX + node.width > viewLeft &&
          node.positionX < viewLeft + size.width / viewport.scale &&
          node.positionY + node.height > viewTop &&
          node.positionY < viewTop + size.height / viewport.scale
        if (!inside) {
          const origin = nextNodeOrigin({
            occupied: batch,
            width: node.width,
            height: node.height,
            startX: Math.round(viewLeft),
            startY: Math.round(viewTop)
          })
          await api.canvas.placeNode(node.id, origin.x, origin.y)
          finalX = origin.x
          finalY = origin.y
        }
        batch.push({ x: finalX, y: finalY, width: node.width, height: node.height })
        succeeded.push(record.title || t.canvas.untitledRecord)
      } catch (cause) {
        lastError = (cause as Error).message
        break // 连续失败大概率是同一原因：停止本批，已成功的保留
      }
    }
    if (succeeded.length > 0) {
      setPickedItems((current) => {
        const next = new Map(current)
        for (const record of pickedItems.values()) {
          if (succeeded.includes(record.title || t.canvas.untitledRecord)) next.delete(record.id)
        }
        return next
      })
      await loadContent(active.id, true)
    }
    if (lastError) {
      const skipped = pickedItems.size - succeeded.length
      setPickerError(t.canvas.picker.batchPartial(succeeded.length, succeeded, skipped, lastError))
    }
  }, [active, pickedItems, nodes, viewport, size, withSave, loadContent, t])

  // MARK: - 笔迹

  const beginStroke = useCallback(
    (screen: { x: number; y: number }) => {
      if (!active) return
      const world = screenToWorld(screen, viewport)
      setDraft({
        id: crypto.randomUUID(),
        canvasID: active.id,
        toolType: 'pen',
        points: [world.x, world.y],
        color: penColor,
        width: Math.max(0.75, 2 / viewport.scale),
        opacity: 1,
        zIndex: 5,
        createdAt: Date.now(),
        updatedAt: Date.now()
      })
    },
    [active, penColor, viewport]
  )

  const extendStroke = useCallback(
    (screen: { x: number; y: number }) => {
      const world = screenToWorld(screen, viewport)
      setDraft((current) => (current ? { ...current, points: [...current.points, world.x, world.y] } : current))
    },
    [viewport]
  )

  const endStroke = useCallback(async () => {
    const stroke = draft
    setDraft(null)
    if (!stroke || stroke.points.length < 4) return
    setStrokes((current) => [...current, stroke])
    try {
      await withSave(() => api.canvas.saveStroke(stroke))
    } catch {
      setStrokes((current) => current.filter((item) => item.id !== stroke.id)) // 笔迹没存进去，回滚
    }
  }, [draft, withSave])

  const eraseStroke = useCallback(
    async (id: string) => {
      const previous = strokes.find((stroke) => stroke.id === id)
      setStrokes((current) => current.filter((stroke) => stroke.id !== id))
      try {
        await withSave(() => api.canvas.removeStroke(id))
      } catch {
        if (previous) setStrokes((current) => [...current, previous].sort((a, b) => a.createdAt - b.createdAt))
        else if (active) await loadContent(active.id, true)
      }
    },
    [withSave, strokes, active, loadContent]
  )

  // MARK: - Dialog 确认执行

  const confirmDialog = useCallback(async (): Promise<void> => {
    if (!dialog) return
    if (dialog.kind === 'create') {
      const created = await api.canvas.create(dialog.value.trim() || t.canvas.untitledCanvas)
      await loadCanvases()
      setActiveId(created.id)
      setView('workspace')
      setDialog(null)
      return
    }
    if (dialog.kind === 'rename' && dialog.canvasId) {
      await withSave(() => api.canvas.rename(dialog.canvasId!, dialog.value.trim() || t.canvas.untitledCanvas))
      await loadCanvases()
      setDialog(null)
      return
    }
    if (dialog.kind === 'delete' && dialog.canvasId) {
      await api.canvas.remove(dialog.canvasId)
      if (activeId === dialog.canvasId) {
        setActiveId(null)
        setView('gallery')
      }
      await loadCanvases()
      setDialog(null)
    }
  }, [dialog, activeId, loadCanvases, withSave, t])

  // MARK: - Gallery

  if (view === 'gallery') {
    return (
      <div className="page">
        <header className="page-header">
          <div className="page-header__titles">
            <button type="button" className="back-link" onClick={() => setModule('studio')}>
              <span aria-hidden="true">←</span> {t.studio.back}
            </button>
            <h1 className="page-title">{t.canvas.title}</h1>
            <p className="page-sub">{t.canvas.gallerySubtitle(canvases.length)}</p>
          </div>
          <div className="page-header__actions">
            <button
              className="button button--primary"
              onClick={() => setDialog({ kind: 'create', value: t.canvas.newCanvasName })}
            >
              {t.canvas.gallery.newCanvas}
            </button>
          </div>
        </header>

        <div className="page-body page-body--gutter">
          {error && <div className="error">{error}</div>}
          {galleryLoading ? (
            <div className="empty">{t.canvas.gallery.loading}</div>
          ) : canvases.length === 0 ? (
            <div className="empty" style={{ padding: '60px 0' }}>
              <strong>{t.canvas.gallery.emptyTitle}</strong>
              <div style={{ marginTop: 8, color: 'var(--ink-faint)' }}>{t.canvas.gallery.emptyBody}</div>
            </div>
          ) : (
            <div className="gallery-grid">
              {canvases.map((canvas) => (
                <div key={canvas.id} className="gallery-card">
                  <button className="gallery-card__open" onClick={() => { setActiveId(canvas.id); setView('workspace') }}>
                    <CanvasThumbnail canvas={canvas} />
                    <span className="gallery-card__body">
                      <span className="gallery-card__name">{canvas.name || t.canvas.untitledCanvas}</span>
                      {canvas.note && <span className="gallery-card__note">{canvas.note}</span>}
                      <span className="gallery-card__meta">{t.canvas.updatedAt(formatDate(canvas.updatedAt))}</span>
                    </span>
                  </button>
                  <span className="gallery-card__actions">
                    <button
                      className="button button--ghost"
                      title={t.canvas.gallery.rename}
                      aria-label={t.canvas.gallery.renameNamed(canvas.name || t.canvas.untitledCanvas)}
                      onClick={() => setDialog({ kind: 'rename', canvasId: canvas.id, value: canvas.name || '' })}
                    >
                      ✎
                    </button>
                    <button
                      className="button button--ghost"
                      title={t.canvas.gallery.deleteCanvas}
                      aria-label={t.canvas.gallery.deleteNamed(canvas.name || t.canvas.untitledCanvas)}
                      onClick={() => setDialog({ kind: 'delete', canvasId: canvas.id, value: '' })}
                    >
                      ✕
                    </button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {dialog && (
          <CanvasDialog
            dialog={dialog}
            onChange={(value) => setDialog((current) => (current ? { ...current, value } : current))}
            onCancel={() => setDialog(null)}
            onConfirm={() => void confirmDialog()}
          />
        )}
      </div>
    )
  }

  // MARK: - Workspace

  return (
    <div className="page">
      <div className="canvas-shell">
        <div className="canvas-topbar" data-platform={titleBarPlatform()}>
          <button
            className="button button--ghost canvas-back"
            aria-label={t.canvas.workspace.back}
            title={t.canvas.workspace.back}
            onClick={() => {
              // 返回画廊即取消进行中的 Journey 拖动，避免随后画廊点击的 mouseup 误触发 dragend 提交
              cancelJourneyDrag()
              setPlayingNodeId(null)
              setView('gallery')
            }}
          >
            ‹
          </button>
          {active && (
            <div className="switcher-wrap">
              <button
                className="switcher-trigger"
                data-open={switcherOpen}
                onClick={() => setSwitcherOpen((value) => !value)}
                aria-label={t.canvas.workspace.switchCanvas}
              >
                <span className="switcher-trigger__name">{active.name || t.canvas.untitledCanvas}</span>
                <span className="switcher-trigger__arrow">▾</span>
              </button>
              {switcherOpen && (
                <>
                  <div className="pop-backdrop" onClick={() => setSwitcherOpen(false)} />
                  <div className="switcher-pop" role="menu">
                    <div className="row row--between" style={{ padding: '2px 4px 10px' }}>
                      <span className="overline" style={{ margin: 0 }}>{t.canvas.workspace.myCanvases}</span>
                      <button
                        className="button button--ghost"
                        onClick={() => setDialog({ kind: 'create', value: t.canvas.newCanvasName })}
                      >
                        {t.canvas.workspace.newCanvas}
                      </button>
                    </div>
                    <div className="switcher-list">
                      {canvases.map((canvas) => (
                        <div key={canvas.id} className="switcher-item" data-active={canvas.id === active.id}>
                          <button
                            className="switcher-item__main"
                            onClick={() => {
                              setActiveId(canvas.id)
                              setSwitcherOpen(false)
                            }}
                          >
                            <span className="switcher-item__name">{canvas.name || t.canvas.untitledCanvas}</span>
                            <span className="switcher-item__meta">
                              {t.canvas.updatedAt(formatDate(canvas.updatedAt))}
                            </span>
                          </button>
                          <button
                            className="switcher-item__more"
                            title={t.canvas.gallery.rename}
                            onClick={() => setDialog({ kind: 'rename', canvasId: canvas.id, value: canvas.name || '' })}
                          >
                            ✎
                          </button>
                          <button
                            className="switcher-item__more"
                            title={t.canvas.gallery.deleteCanvas}
                            onClick={() => setDialog({ kind: 'delete', canvasId: canvas.id, value: '' })}
                          >
                            ✕
                          </button>
                        </div>
                      ))}
                      {canvases.length === 0 && <div className="empty">{t.canvas.gallery.emptyTitle}</div>}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
          <SaveBadge state={saveState} />
          <span className="spacer" />
          <button className="button button--ghost" title={t.canvas.workspace.focusMode} onClick={() => setFocusMode(true)}>
            {t.canvas.workspace.focus}
          </button>
        </div>

        {/* 视口可观测性：E2E 与调试用（世界坐标 → 屏幕换算的唯一事实来源） */}
        <div
          className={`canvas-wrap canvas-cursor--${tool}`}
          ref={setWrapElement}
          data-viewport={`${viewport.scale},${viewport.offsetX},${viewport.offsetY}`}
          // 关系脉冲活跃数（0/1/…）：真实 edge_created 才短暂 >0；供样式与 E2E 观察生命周期
          data-activity-pulse={String(activePulseCount)}
        >
          {active ? (
            <Stage
              width={size.width}
              height={size.height}
              scaleX={viewport.scale}
              scaleY={viewport.scale}
              x={viewport.offsetX}
              y={viewport.offsetY}
              onWheel={(event) => {
                event.evt.preventDefault()
                markUserAdjusted()
                const stage = event.target.getStage()
                const pointer = stage?.getPointerPosition()
                if (!pointer) return
                if (event.evt.ctrlKey) {
                  const factor = event.evt.deltaY > 0 ? 0.94 : 1.06
                  setViewport((current) => zoomAt(current, current.scale * factor, pointer))
                  return
                }
                setViewport((current) => ({
                  ...current,
                  offsetX: current.offsetX - event.evt.deltaX,
                  offsetY: current.offsetY - event.evt.deltaY
                }))
              }}
              onMouseDown={(event) => {
                const stage = event.target.getStage()
                if (!stage) return
                const pointer = stage.getPointerPosition()
                if (!pointer) return
                const onBlank = event.target === stage
                if (linkDrag) {
                  setLinkDrag(null) // 连线拖到一半又按下：取消，不进平移/画笔分支
                  return
                }
                const wantPan =
                  spaceRef.current || tool === 'hand' || event.evt.button === 1 || (onBlank && tool === 'select')
                if (wantPan) {
                  if (onBlank) {
                    setSelectedNodeId(null)
                    setSelectedNoteId(null)
                    setSelectedEdgeId(null)
                  }
                  markUserAdjusted()
                  panRef.current = {
                    pointerX: pointer.x,
                    pointerY: pointer.y,
                    offsetX: viewport.offsetX,
                    offsetY: viewport.offsetY
                  }
                  return
                }
                if (tool === 'pen') {
                  beginStroke(pointer)
                  return
                }
                if (tool === 'note' && onBlank) {
                  const world = screenToWorld(pointer, viewport)
                  void (async () => {
                    if (!active) return
                    const note = await withSave(() => api.canvas.createNote(active.id, world.x, world.y))
                    setNotes((current) => [...current, note])
                    setSelectedNoteId(note.id)
                    setEditingNoteId(note.id)
                    setTool('select')
                  })()
                  return
                }
                if (onBlank) {
                  setSelectedNodeId(null)
                  setSelectedNoteId(null)
                  setSelectedEdgeId(null)
                }
              }}
              onMouseMove={(event) => {
                const stage = event.target.getStage()
                const pointer = stage?.getPointerPosition()
                if (!pointer) return
                const pan = panRef.current
                if (pan) {
                  setViewport((current) => ({
                    ...current,
                    offsetX: pan.offsetX + (pointer.x - pan.pointerX),
                    offsetY: pan.offsetY + (pointer.y - pan.pointerY)
                  }))
                  return
                }
                if (linkDrag) {
                  const world = screenToWorld(pointer, viewport)
                  setLinkDrag((current) => (current ? { ...current, x: world.x, y: world.y } : current))
                  return
                }
                if (draft) extendStroke(pointer)
              }}
              onMouseUp={(event) => {
                panRef.current = null
                void endStroke()
                if (linkDrag) finishLinkDrag(event.target.getStage()?.getPointerPosition() ?? null)
              }}
              onMouseLeave={() => {
                panRef.current = null
                void endStroke()
                setLinkDrag(null) // 指针离开画布：放弃这次拖拽
              }}
            >
              <Layer listening={false}>
                <DotGrid width={size.width} height={size.height} viewport={viewport} />
              </Layer>
              <Layer>
                {strokes.map((stroke) => (
                  <Line
                    key={stroke.id}
                    points={stroke.points}
                    stroke={stroke.color}
                    strokeWidth={stroke.width}
                    opacity={stroke.opacity}
                    lineCap="round"
                    lineJoin="round"
                    tension={0.35}
                    onClick={() => {
                      if (tool === 'eraser') void eraseStroke(stroke.id)
                    }}
                  />
                ))}
                {draft && (
                  <Line
                    points={draft.points}
                    stroke={draft.color}
                    strokeWidth={draft.width}
                    opacity={draft.opacity}
                    lineCap="round"
                    lineJoin="round"
                    tension={0.35}
                  />
                )}
              </Layer>
              {/* 节点关联边画在节点层**之下**：线从卡片中心连出、被卡片盖住，
                  视觉上就是从卡片边缘出发；拖动节点时 edges 层经 liveDrag
                  store 逐帧跟随（见 canvas-live-drag.ts），dragend 一次性提交。
                  点边选中 → Delete / 标签旁 ✕ 删除（手动连线的移除入口）。 */}
              <CanvasEdgesLayer
                edges={edges}
                nodes={nodes}
                selectedEdgeId={selectedEdgeId}
                onSelect={setSelectedEdgeId}
                onRemove={(edge) => void removeEdgeById(edge.id)}
              />
              <Layer>
                {/* Batch 5.6：对齐参考线画在节点层内、节点卡片之前——位于连线层之上、
                    卡片之下，不覆盖节点内容、不拦截命中；无参考线时组件返回 null。 */}
                <CanvasSnapGuidesLayer
                  guides={snapGuides}
                  viewport={viewport}
                  width={size.width}
                  height={size.height}
                  color={snapGuideColor}
                />
                {nodes.map((node) => (
                  <CanvasNodeShape
                    key={node.id}
                    node={node}
                    selected={node.id === selectedNodeId}
                    draggable={tool === 'select'}
                    isPlaying={playingNodeId === node.id}
                    onSelect={() => {
                      setSelectedNodeId(node.id)
                      setSelectedEdgeId(null)
                      setSidePanel('inspector')
                      setAnnotationDraft(null)
                    }}
                    onHoverChange={(hovered) => hoverNode(hovered ? node.id : null)}
                    onOpenRecord={() => {
                      if (playingNodeId === node.id) return // 播放中点击让给播放器
                      openRecord(node.recordID)
                    }}
                    onTogglePlay={() => {
                      // 播放面（video/iframe）与播放按钮同心。若在 pointerdown 的
                      // 处理里立即渲染，真实 pointerup 会落进新 DOM 而不冒泡回
                      // Konva——capture 永不释放，之后画布上所有点击都失效
                      // （Konva 的 canClick 要求 down/up 的 target 一致）。
                      // 推迟到宏任务：up 先回到画布，再出现播放面。
                      window.setTimeout(() => {
                        setPlayingNodeId((current) => (current === node.id ? null : node.id))
                      }, 0)
                    }}
                    onContextMenu={(x, y) => {
                      setSelectedNodeId(node.id)
                      setContextMenu({ nodeId: node.id, x, y })
                    }}
                    onDragStart={(x, y, konvaNode) => {
                      activeDrags.current.add(node.id)
                      setNodeDragActive(true)
                      nodeDragNodes.current.set(node.id, konvaNode)
                      // Batch 5.6 / 5.6.1：开始拖动时固定画布归属与本次候选快照（排除自身、按 ID 排序），
                      // 预览与 dragend 提交共用同一份，避免中途 state / 画布变化导致结果漂移。
                      snapSession.current = {
                        nodeId: node.id,
                        canvasId: activeIdRef.current,
                        candidates: snapCandidatesFor(node.id, nodes),
                        baseline: {
                          positionX: node.positionX,
                          positionY: node.positionY,
                          isPositionManual: node.isPositionManual,
                          width: node.width,
                          height: node.height
                        }
                      }
                      snapSuppressed.current = false
                      applySnapGuides(EMPTY_SNAP_GUIDES)
                      // dragstart 即写实时坐标：零移动的拖拽也让关联线对齐真实起点
                      liveDrag.set(canvasLiveDragKey.node(node.id), x, y)
                    }}
                    onLiveMove={(x, y) => {
                      const session =
                        snapSession.current && snapSession.current.nodeId === node.id
                          ? snapSession.current
                          : null
                      if (!session) {
                        // 无会话：只更新内存临时坐标，不吸附、不写参考线（不碰 IPC / 数据库）
                        liveDrag.set(canvasLiveDragKey.node(node.id), x, y)
                        return
                      }
                      if (session.canvasId !== activeIdRef.current) {
                        // 画布已切换的迟到 dragmove：不吸附、不写参考线，也不动新画布状态
                        return
                      }
                      if (snapSuppressed.current) {
                        liveDrag.set(canvasLiveDragKey.node(node.id), x, y)
                        return
                      }
                      const threshold =
                        CANVAS_SNAP_SCREEN_THRESHOLD_PX / Math.max(0.0001, snapScaleRef.current)
                      const snapped = computeCanvasSnap({
                        moving: { id: node.id, x, y, width: node.width, height: node.height },
                        candidates: session.candidates,
                        thresholdX: threshold,
                        thresholdY: threshold
                      })
                      liveDrag.set(canvasLiveDragKey.node(node.id), snapped.x, snapped.y)
                      applySnapGuides(snapped.guides)
                    }}
                    onMoved={async (positionX, positionY) => {
                      setNodeDragActive(false)
                      const session =
                        snapSession.current && snapSession.current.nodeId === node.id
                          ? snapSession.current
                          : null
                      // Batch 5.6.1：dragend 必须携带 dragstart 建立的会话，且画布仍是当前活动画布。
                      // 切画布 / 卸载后的迟到 dragend：不重算候选、不吸附、不写库、不改更新状态，
                      // 也不清理新画布可能正在进行的 session / guides / LiveDrag；
                      // 只清理可确认属于该旧节点的临时资源。
                      if (!session || session.canvasId !== activeIdRef.current) {
                        if (session && snapSession.current === session) snapSession.current = null
                        nodeDragNodes.current.delete(node.id)
                        activeDrags.current.delete(node.id)
                        liveDrag.clear(canvasLiveDragKey.node(node.id))
                        return
                      }
                      const suppressed = snapSuppressed.current
                      snapSession.current = null
                      snapSuppressed.current = false
                      let finalX = positionX
                      let finalY = positionY
                      if (!suppressed) {
                        // dragend 必须使用同一个纯函数与同一候选快照，得到与最后一帧预览一致的吸附结果；
                        // 纯函数幂等，即使 Konva 上报的已是吸附后坐标也不会二次偏移。
                        const threshold =
                          CANVAS_SNAP_SCREEN_THRESHOLD_PX / Math.max(0.0001, snapScaleRef.current)
                        const snapped = computeCanvasSnap({
                          moving: {
                            id: node.id,
                            x: positionX,
                            y: positionY,
                            width: node.width,
                            height: node.height
                          },
                          candidates: session.candidates,
                          thresholdX: threshold,
                          thresholdY: threshold
                        })
                        finalX = snapped.x
                        finalY = snapped.y
                      }
                      clearSnapGuides()
                      const konvaNode = nodeDragNodes.current.get(node.id)
                      nodeDragNodes.current.delete(node.id)
                      // 预览坐标是吸附后的受控值，Konva 拖拽自身仍停在原始指针坐标；
                      // 把 Konva 节点显式对齐到最终提交坐标，避免松手后画面停在未吸附位置。
                      if (konvaNode) konvaNode.position({ x: finalX, y: finalY })
                      const seq = (dragSeq.current.get(node.id) ?? 0) + 1
                      dragSeq.current.set(node.id, seq)
                      activeDrags.current.delete(node.id)
                      const dropCanvasId = session.canvasId
                      const baseline = session.baseline
                      const operationId = crypto.randomUUID()
                      const dropLoadSeq = loadSeq.current
                      // 先清临时坐标（连带取消 pending RAF）再提交最终位置：
                      // edges 层同一帧只渲染一次最终几何，不闪回旧值
                      liveDrag.clear(canvasLiveDragKey.node(node.id))
                      setNodes((current) =>
                        current.map((item) =>
                          item.id === node.id
                            ? { ...item, positionX: finalX, positionY: finalY, isPositionManual: true }
                            : item
                        )
                      )
                      if (!dropCanvasId) return
                      // Batch 5.7.2：唯一 Drop 提交入口；响应必须仍属于同一画布且未被更新的加载/拖拽取代。
                      const isStillCurrent = () =>
                        activeIdRef.current === dropCanvasId &&
                        loadSeq.current === dropLoadSeq &&
                        dragSeq.current.get(node.id) === seq &&
                        !activeDrags.current.has(node.id)
                      try {
                        const result = await withSave(() =>
                          api.canvas.dropCommit({
                            canvasId: dropCanvasId,
                            nodeId: node.id,
                            operationId,
                            targetX: finalX,
                            targetY: finalY,
                            expectedPositionX: baseline.positionX,
                            expectedPositionY: baseline.positionY,
                            expectedIsPositionManual: baseline.isPositionManual,
                            expectedWidth: baseline.width,
                            expectedHeight: baseline.height
                          })
                        )
                        if (!isStillCurrent()) return
                        // Batch 5.7.3.3：任何 Drop 结局（成功 / 无变化 / 冲突）后同步 Main 历史状态。
                        setHistoryTick((tick) => tick + 1)
                        if (
                          result.status === 'stale_drop' ||
                          result.status === 'node_missing' ||
                          result.status === 'drop_conflict'
                        ) {
                          setError(`canvas drop conflict: ${result.status}`)
                          void loadContent(dropCanvasId, true)
                          return
                        }
                        // Batch 5.7.3.1：零有效变化 Drop（坐标与 manual 全等）零写库，
                        // 本地状态已是最终状态，无需权威回读，也不算保存失败。
                        if (!result.changed) return
                        if (result.applied.length === 0) {
                          void loadContent(dropCanvasId, true)
                          return
                        }
                        // 整组应用权威结果：被拖节点 + 全部避让邻居，关联线随节点状态同步。
                        const byId = new Map(result.applied.map((entry) => [entry.id, entry.after]))
                        setNodes((current) =>
                          current.map((item) => {
                            const after = byId.get(item.id)
                            return after
                              ? {
                                  ...item,
                                  positionX: after.x,
                                  positionY: after.y,
                                  isPositionManual: after.isPositionManual,
                                  width: after.width,
                                  height: after.height
                                }
                              : item
                          })
                        )
                      } catch {
                        // 失败回滚（数据库是事实来源）：整组受保护的权威回读，
                        // 只认同画布、同 loadSeq、同 dragend 序号且未开始下一次拖拽的结果。
                        if (isStillCurrent()) {
                          setHistoryTick((tick) => tick + 1)
                          void loadContent(dropCanvasId, true)
                        }
                      }
                    }}
                    onLiveResize={(width, height) => {
                      setNodes((current) =>
                        current.map((item) => (item.id === node.id ? { ...item, width, height } : item))
                      )
                    }}
                    onResized={async (width, height) => {
                      const previous = { width: node.width, height: node.height }
                      try {
                        await withSave(() => api.canvas.resizeNode(node.id, width, height))
                      } catch {
                        setNodes((current) =>
                          current.map((item) =>
                            item.id === node.id ? { ...item, width: previous.width, height: previous.height } : item
                          )
                        )
                      }
                    }}
                  />
                ))}
                {notes.map((note) => (
                  <NoteShape
                    key={note.id}
                    note={note}
                    selected={note.id === selectedNoteId}
                    draggable={tool === 'select'}
                    onSelect={() => {
                      setSelectedNoteId(note.id)
                      setSidePanel('inspector')
                      setAnnotationDraft(null)
                    }}
                    onDoubleClick={() => {
                      setSelectedNoteId(note.id)
                      setEditingNoteId(note.id)
                    }}
                    onMoved={async (positionX, positionY) => {
                      const previous = { x: note.positionX, y: note.positionY }
                      setNotes((current) =>
                        current.map((item) => (item.id === note.id ? { ...item, positionX, positionY } : item))
                      )
                      try {
                        await withSave(() => api.canvas.updateNote({ ...note, positionX, positionY }))
                      } catch {
                        setNotes((current) =>
                          current.map((item) =>
                            item.id === note.id ? { ...item, positionX: previous.x, positionY: previous.y } : item
                          )
                        )
                      }
                    }}
                  />
                ))}
                {/*
                  * Journey 分组：与普通 Record Node 同一坐标系、
                  * 同一 Layer，因此能共存、对齐、互相连接。
                  * 拖动只写 `canvas_journey_placements`——sequence 与业务 Edge 不动。
                  */}
                {journeys.map((journey) => (
                  <JourneyGroupShape
                    key={journey.placement.id}
                    journey={journey}
                    placements={journeyPlacements(journey)}
                    recordNodes={nodes}
                    links={journey.links.map((link) => ({
                      id: link.id,
                      eventId: link.event_id,
                      recordId: link.record_id,
                      relationshipType: link.relationship_type
                    }))}
                    collapsed={journey.placement.collapsed}
                    selected={journey.placement.journey_id === selectedJourneyId}
                    selectedEventId={
                      journey.placement.journey_id === selectedJourneyId
                        ? selectedJourneyEventId
                        : null
                    }
                    // Batch 6.3.3.4：任意操作 lease（HUD 布局操作 / Inspector Unpin）在途
                    // 期间禁止 Journey 拖动。JourneyGroupShape 的 Group 层与 Event 卡片层
                    // 都读取同一 props.draggable，一处门控同时覆盖两层；Lease 释放后经
                    // 订阅自动恢复。Record 节点不受影响（其提交由 moveNodes 指纹 CAS 保护）。
                    draggable={tool === 'select' && !operationLeaseBusy}
                    onGroupDragStart={(x, y, node) => {
                      const key = canvasLiveDragKey.journey(journey.placement.journey_id)
                      beginJourneyDrag(key)
                      journeyGuard.current.beginDrag(key)
                      if (node && typeof (node as KonvaNode).stopDrag === 'function') {
                        journeyDragNodes.current.set(key, node as KonvaNode)
                      }
                      liveDrag.set(key, x, y)
                    }}
                    onGroupDragMove={(x, y) => {
                      liveDrag.set(canvasLiveDragKey.journey(journey.placement.journey_id), x, y)
                    }}
                    onEventDragStart={(eventId, x, y, node) => {
                      const key = canvasLiveDragKey.journeyEvent(eventId)
                      beginJourneyDrag(key)
                      journeyGuard.current.beginDrag(key)
                      if (node && typeof (node as KonvaNode).stopDrag === 'function') {
                        journeyDragNodes.current.set(key, node as KonvaNode)
                      }
                      liveDrag.set(key, x, y)
                    }}
                    onEventDragMove={(eventId, x, y) => {
                      liveDrag.set(canvasLiveDragKey.journeyEvent(eventId), x, y)
                    }}
                    onSelect={() => {
                      setSelectedJourneyId(journey.placement.journey_id)
                      setSelectedJourneyEventId(null)
                      setSelectedNodeId(null)
                      setSelectedNoteId(null)
                      setSidePanel('inspector')
                    }}
                    onSelectEvent={(eventId) => {
                      setSelectedJourneyId(journey.placement.journey_id)
                      setSelectedJourneyEventId(eventId)
                      setSelectedNodeId(null)
                      setSelectedNoteId(null)
                      setSidePanel('inspector')
                    }}
                    onToggleCollapsed={() => {
                      void withSave(() =>
                        api.canvas.collapseJourney(
                          activeId!,
                          journey.placement.journey_id,
                          !journey.placement.collapsed
                        )
                      ).then(() => loadContent(activeId!, true))
                    }}
                    onGroupMoved={(positionX, positionY) => {
                      const key = canvasLiveDragKey.journey(journey.placement.journey_id)
                      // 无论被抑制与否，这次 Group 拖动都已结束：先释放自己的活动 key。
                      endJourneyDrag(key)
                      // cancelJourneyDrag() 调用 stopDrag() 会同步触发 dragend：此处必须拦截
                      if (journeyGuard.current.consumeSuppressedCommit(key)) return
                      journeyDragNodes.current.delete(key)
                      const canvasId = activeId!
                      // 切画布后迟到的 dragend 不得提交到旧画布
                      if (activeIdRef.current !== canvasId) return
                      const seq = journeyGuard.current.currentSeq(key)
                      liveDrag.clear(key)
                      for (const node of journey.nodes) {
                        if (node.event_id) liveDrag.clear(canvasLiveDragKey.journeyEvent(node.event_id))
                      }
                      const previous = {
                        x: journey.placement.position_x,
                        y: journey.placement.position_y,
                        manual: journey.placement.is_position_manual,
                        nodes: journey.nodes.map((node) => ({
                          eventId: node.event_id,
                          x: node.position_x,
                          y: node.position_y,
                          manual: node.is_position_manual
                        }))
                      }
                      const rollback = () => {
                        setJourneys((current) =>
                          current.map((item) =>
                            item.placement.id === journey.placement.id
                              ? {
                                  ...item,
                                  placement: {
                                    ...item.placement,
                                    position_x: previous.x,
                                    position_y: previous.y,
                                    is_position_manual: previous.manual
                                  },
                                  nodes: item.nodes.map((node) => {
                                    const prev = previous.nodes.find(
                                      (entry) => entry.eventId === node.event_id
                                    )
                                    return prev
                                      ? {
                                          ...node,
                                          position_x: prev.x,
                                          position_y: prev.y,
                                          is_position_manual: prev.manual
                                        }
                                      : node
                                  })
                                }
                              : item
                          )
                        )
                      }
                      // 乐观更新：整组（分组行 + 事件行）一起平移，并同步 manual=1
                      setJourneys((current) =>
                        current.map((item) =>
                          item.placement.id === journey.placement.id
                            ? {
                                ...item,
                                placement: {
                                  ...item.placement,
                                  position_x: positionX,
                                  position_y: positionY,
                                  is_position_manual: true
                                },
                                nodes: item.nodes.map((node) => ({
                                  ...node,
                                  position_x: node.position_x + (positionX - previous.x),
                                  position_y: node.position_y + (positionY - previous.y),
                                  is_position_manual: true
                                }))
                              }
                            : item
                        )
                      )
                      void commitJourneyMove({
                        guard: journeyGuard.current,
                        key,
                        seq,
                        canvasId,
                        isActiveCanvas: () => activeIdRef.current === canvasId,
                        baselines: journeyConfirmed.current,
                        // Batch 6.3.3.3：loadContent 现在返回明确完成结果；
                        // resync 契约仍是 Promise<void>，await 后丢弃返回值。
                        resync: async () => {
                          await loadContent(canvasId, true)
                        },
                        send: (expected) =>
                          api.canvas.moveJourney(
                            canvasId,
                            journey.placement.journey_id,
                            positionX,
                            positionY,
                            expected
                          ),
                        // Group 事务同时改写了全部关联 Event 的坐标与 updated_at：
                        // 用同一事务返回的权威 placement 全量交接 Event 基线
                        applyConfirmedBaselines: (result) =>
                          applyGroupConfirmedBaselines(
                            journeyConfirmed.current,
                            journey.placement.journey_id,
                            result
                          ),
                        rollback,
                        ...journeySaveHandlers,
                        onError: (message) => {
                          setError(message)
                          setSaveState('error')
                        }
                      })
                    }}
                    onEventMoved={(eventId, positionX, positionY) => {
                      const key = canvasLiveDragKey.journeyEvent(eventId)
                      // 无论被抑制与否，这次 Event 拖动都已结束：先释放自己的活动 key。
                      endJourneyDrag(key)
                      if (journeyGuard.current.consumeSuppressedCommit(key)) return
                      journeyDragNodes.current.delete(key)
                      const canvasId = activeId!
                      if (activeIdRef.current !== canvasId) return
                      const seq = journeyGuard.current.currentSeq(key)
                      liveDrag.clear(key)
                      liveDrag.clear(canvasLiveDragKey.journey(journey.placement.journey_id))
                      const target = journey.nodes.find((node) => node.event_id === eventId)
                      const previous = target
                        ? { x: target.position_x, y: target.position_y, manual: target.is_position_manual }
                        : { x: positionX, y: positionY, manual: false }
                      const rollback = () => {
                        setJourneys((current) =>
                          current.map((item) =>
                            item.placement.journey_id === journey.placement.journey_id
                              ? {
                                  ...item,
                                  nodes: item.nodes.map((node) =>
                                    node.event_id === eventId
                                      ? {
                                          ...node,
                                          position_x: previous.x,
                                          position_y: previous.y,
                                          is_position_manual: previous.manual
                                        }
                                      : node
                                  )
                                }
                              : item
                          )
                        )
                      }
                      // 用户单独拖动事件：只把该事件行标 manual=1，分组行不变。
                      setJourneys((current) =>
                        current.map((item) =>
                          item.placement.journey_id === journey.placement.journey_id
                            ? {
                                ...item,
                                nodes: item.nodes.map((node) =>
                                  node.event_id === eventId
                                    ? {
                                        ...node,
                                        position_x: positionX,
                                        position_y: positionY,
                                        is_position_manual: true
                                      }
                                    : node
                                )
                              }
                            : item
                        )
                      )
                      void commitJourneyMove({
                        guard: journeyGuard.current,
                        key,
                        seq,
                        canvasId,
                        isActiveCanvas: () => activeIdRef.current === canvasId,
                        baselines: journeyConfirmed.current,
                        // Batch 6.3.3.3：loadContent 现在返回明确完成结果；
                        // resync 契约仍是 Promise<void>，await 后丢弃返回值。
                        resync: async () => {
                          await loadContent(canvasId, true)
                        },
                        send: (expected) =>
                          api.canvas.moveJourneyEvent(
                            canvasId,
                            eventId,
                            positionX,
                            positionY,
                            expected
                          ),
                        applyConfirmedBaselines: (placement) =>
                          applyEventConfirmedBaseline(journeyConfirmed.current, eventId, placement),
                        rollback,
                        ...journeySaveHandlers,
                        onError: (message) => {
                          setError(message)
                          setSaveState('error')
                        }
                      })
                    }}
                  />
                ))}
              </Layer>
              {/* 手动连线：节点边缘锚点 + 拖拽预览，画在最上层。
                  锚点是独立 Layer 里的独立命中区，不挂在节点 Group 下——
                  节点本身 draggable，锚点若做成子元素拖动会连带整张卡一起走。 */}
              <CanvasLinkLayer
                nodes={nodes}
                anchorNodeId={hoveredNodeId ?? selectedNodeId}
                linkDrag={linkDrag}
                targetNodeId={
                  linkDrag ? (nodeAtWorld(linkDrag.x, linkDrag.y, linkDrag.fromNodeId)?.id ?? null) : null
                }
                active={tool === 'select' && playingNodeId === null}
                onHoverNode={hoverNode}
                onLinkStart={(nodeId, x, y) =>
                  setLinkDrag({ fromNodeId: nodeId, fromX: x, fromY: y, x, y })
                }
              />
            </Stage>
          ) : (
            <div className="canvas-empty">{t.canvas.workspace.noCanvas}</div>
          )}

          {active && loadState === 'loading' && nodes.length === 0 && (
            <div className="canvas-loading">{t.canvas.workspace.loading}</div>
          )}

          {active && loadState === 'error' && (
            <div className="canvas-failure">
              <span>{t.canvas.workspace.loadFailed}</span>
              <button className="button" onClick={() => active && void loadContent(active.id)}>
                {t.canvas.workspace.reload}
              </button>
            </div>
          )}

          {active && loadState === 'ready' && nodes.length === 0 && notes.length === 0 && strokes.length === 0 && (
            <CanvasEmptyState
              onAddRecord={() => setSidePanel('picker')}
              onAddImage={() => void addImage()}
              onAddNote={() => void createNote()}
              onStartDraw={() => setTool('pen')}
            />
          )}

          {active &&
            (() => {
              const hint =
                tool === 'note'
                  ? t.canvas.workspace.noteHint
                  : linkDrag
                    ? t.canvas.link.dropHint
                    : selectedEdgeId
                      ? t.canvas.link.edgeHint
                      : tool === 'select' && hoveredNodeId && !linkLabelDraft
                        ? t.canvas.link.dragHint
                        : null
              return hint ? <div className="canvas-hint">{hint}</div> : null
            })()}

          <StudioToolbar
            tool={tool}
            penColor={penColor}
            pickerActive={sidePanel === 'picker'}
            onTool={setTool}
            onPenColor={setPenColor}
            onNote={() => void createNote()}
            onAddImage={() => void addImage()}
            onAddRecord={() => setSidePanel((value) => (value === 'picker' ? null : 'picker'))}
          />

          {/* 缩放控件与底部 Studio 工具栏同一套胶囊语言：一个容器、一条分隔线、
              步进区（− 读数 +）和视图预设区分开。旧实现是五个各自带白底的方块，
              固定 40px 宽度装不下「适配」，中文会撑破按钮，看起来像散落的标签。 */}
          <div className="canvas-hud" role="group" aria-label={t.canvas.zoom.controls}>
            <button
              className="canvas-hud__icon"
              aria-label={t.canvas.zoom.out}
              title={t.canvas.zoom.out}
              onClick={() => { markUserAdjusted(); setViewport((current) => zoomAt(current, current.scale / 1.15, { x: size.width / 2, y: size.height / 2 })) }}
            >
              <MinusIcon size={16} />
            </button>
            <span className="canvas-hud__zoom mono">{formatNumber(Math.round(viewport.scale * 100))}%</span>
            <button
              className="canvas-hud__icon"
              aria-label={t.canvas.zoom.in}
              title={t.canvas.zoom.in}
              onClick={() => { markUserAdjusted(); setViewport((current) => zoomAt(current, current.scale * 1.15, { x: size.width / 2, y: size.height / 2 })) }}
            >
              <PlusIcon size={16} />
            </button>
            <span className="canvas-hud__divider" />
            <button
              className="canvas-hud__action"
              aria-label={t.canvas.zoom.fit}
              title={t.canvas.zoom.fitTitle}
              onClick={() => fitAll()}
            >
              <FitIcon size={15} />
              {t.canvas.zoom.fitLabel}
            </button>
            <button
              className="canvas-hud__action mono"
              aria-label={t.canvas.zoom.reset}
              title={t.canvas.zoom.resetTitle}
              onClick={() => { markUserAdjusted(); setViewport((current) => zoomAt(current, 1, { x: size.width / 2, y: size.height / 2 })) }}
            >
              1:1
            </button>
            {active && loadState === 'ready' && (
              <CanvasLayoutHud
                canvasId={active.id}
                nodes={nodes}
                historyTick={historyTick}
                operationCoordinator={operationCoordinator}
                onRegisterHistoryRefresh={historyRefreshRegistry.register}
                disabled={Boolean(
                  playingNodeId ||
                    linkDrag ||
                    editingNoteId ||
                    saveState === 'saving' ||
                    nodeDragActive ||
                    journeyDragActive ||
                    dialog ||
                    switcherOpen
                )}
                onRefresh={() => void loadContent(active.id, true)}
                onTransition={runArrangeTransition}
              />
            )}
          </div>

          {/* AI Activity（Phase 1）：MCP 整理操作的事实流。紧凑浮动面板，
              默认折叠为计数胶囊，不遮挡画布；只显示操作事实，不含 prompt/路径。 */}
          {active && (
            <CanvasActivityPanel
              events={activityEvents}
              open={activityOpen}
              onToggle={() => setActivityOpen((current) => !current)}
              onLocate={(event) => {
                const operation = event.operation
                if (operation.kind === 'edge_created' || operation.kind === 'edge_removed') {
                  setSelectedEdgeId(operation.edgeId)
                  setSelectedNodeId(null)
                  setSidePanel(null)
                } else if (operation.kind === 'node_added' || operation.kind === 'node_annotated') {
                  setSelectedNodeId(operation.nodeId)
                  setSelectedEdgeId(null)
                  setSidePanel('inspector')
                } else if (operation.kind === 'nodes_arranged') {
                  const first = operation.moves[0]
                  if (first) {
                    setSelectedNodeId(first.nodeId)
                    setSelectedEdgeId(null)
                    setSidePanel('inspector')
                  }
                } else if (operation.kind === 'note_created') {
                  setSelectedNoteId(operation.noteId)
                  setSelectedNodeId(null)
                  setSelectedEdgeId(null)
                }
              }}
            />
          )}

          {/* 添加记录：独立 Picker（搜索走 records.list 数据库谓词 + 分页 + 多选） */}
          {sidePanel === 'picker' && active && (
            <aside className="picker-panel" role="dialog" aria-label={t.canvas.picker.title}>
              <div className="row row--between" style={{ marginBottom: 4 }}>
                <span className="overline" style={{ margin: 0 }}>{t.canvas.picker.title}</span>
                <button
                  className="button button--ghost"
                  aria-label={t.canvas.workspace.closePanel}
                  onClick={() => setSidePanel(null)}
                >
                  ✕
                </button>
              </div>
              <p className="page-sub" style={{ margin: '0 0 10px' }}>{t.canvas.picker.subtitle}</p>

              <input
                placeholder={t.canvas.picker.searchPlaceholder}
                value={pickerSearch}
                onChange={(event) => setPickerSearch(event.target.value)}
                style={{ marginBottom: 10 }}
              />

              <div className="chips" style={{ marginBottom: 12 }}>
                {([
                  ['all', t.canvas.carrier.all],
                  ['image', t.canvas.carrier.image],
                  ['video', t.canvas.carrier.video],
                  ['link', t.canvas.carrier.link],
                  ['text', t.canvas.carrier.text]
                ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      className="chip"
                      data-active={pickerCarrier === key}
                      onClick={() => setPickerCarrier(key)}
                    >
                      {label}
                    </button>
                  )
                )}
              </div>

              <div
                className="picker-list"
                onScroll={(event) => {
                  const element = event.currentTarget
                  if (!pickerHasMore || pickerLoading || pickerLoadingMore) return
                  if (element.scrollHeight - element.scrollTop - element.clientHeight < 80) {
                    void loadPickerPage('more')
                  }
                }}
              >
                {pickerRecords.map((record) => {
                  const already = addedRecordIds.has(record.id)
                  const isOn = pickedItems.has(record.id)
                  return (
                    <button
                      key={record.id}
                      className="add-card"
                      disabled={already}
                      style={{ opacity: already ? 0.5 : 1 }}
                      onClick={() => {
                        if (already) return
                        setPickedItems((current) => {
                          const next = new Map(current)
                          if (next.has(record.id)) next.delete(record.id)
                          else next.set(record.id, record)
                          return next
                        })
                      }}
                    >
                      <PickerThumb
                        record={record}
                        fallback={
                          record.carrier === 'text'
                            ? (record.title || record.summary || record.note || t.canvas.carrier[record.carrier]).slice(0, 2)
                            : record.carrier === 'video'
                              ? '▶'
                              : '↗'
                        }
                      />
                      <span className="add-card__body">
                        <span className="add-card__title">{record.title || t.canvas.untitledRecord}</span>
                        <span className="add-card__meta">
                          {t.canvas.carrier[record.carrier]}
                          {already && t.canvas.picker.alreadyOnCanvas}
                          {isOn && t.canvas.picker.selected}
                        </span>
                      </span>
                      <span className={`add-card__check${isOn ? ' add-card__check--on' : ''}`} aria-hidden>
                        {isOn ? '✓' : ''}
                      </span>
                    </button>
                  )
                })}
                {pickerLoading && <div className="empty">{t.canvas.picker.loading}</div>}
                {pickerLoadingMore && <div className="empty">{t.canvas.picker.loadingMore}</div>}
                {!pickerLoading && pickerRecords.length === 0 && (
                  <div className="empty">
                    {t.canvas.picker.empty}
                    {pickerSearch.trim() && (
                      <button className="button" style={{ marginTop: 8 }} onClick={() => setPickerSearch('')}>
                        {t.canvas.picker.clearSearch}
                      </button>
                    )}
                  </div>
                )}
                {pickerError && <div className="error">{pickerError}</div>}
              </div>

              {/* ── Agent Journey 选择区（§4.2）──────────────────
                  与上面的 Record 列表并列：同一面板、同一搜索语义，
                  但 Journey 走的是**独立领域**，加入画布调 addJourney
                  （写 canvas_journey_placements，不创建任何 Record）。 */}
              <div className="picker-journeys">
                <div className="overline" style={{ margin: '14px 0 6px' }}>
                  {t.canvas.journey.section}
                </div>
                <p className="page-sub" style={{ margin: '0 0 8px' }}>
                  {t.canvas.journey.sectionHint}
                </p>

                {pickerJourneys.length === 0 ? (
                  <div className="empty">
                    {t.canvas.journey.empty}
                    <div className="page-sub">{t.canvas.journey.emptyHint}</div>
                  </div>
                ) : (
                  <div className="picker-list picker-list--journeys">
                    {pickerJourneys
                      .filter((journey) =>
                        pickerSearch.trim()
                          ? `${journey.title} ${journey.goal}`
                              .toLowerCase()
                              .includes(pickerSearch.trim().toLowerCase())
                          : true
                      )
                      .map((journey) => {
                        const onCanvas = journeys.some(
                          (item) => item.placement.journey_id === journey.id
                        )
                        const busy = pickerJourneyBusy === journey.id
                        return (
                          <button
                            key={journey.id}
                            className="add-card add-card--journey"
                            disabled={onCanvas || busy}
                            style={{ opacity: onCanvas ? 0.55 : 1 }}
                            onClick={() => {
                              if (onCanvas || !activeId) return
                              setPickerJourneyBusy(journey.id)
                              void api.canvas
                                .addJourney(activeId, journey.id)
                                .then(() => loadContent(activeId, true))
                                .catch((cause: Error) => setError(cause.message))
                                .finally(() => setPickerJourneyBusy(null))
                            }}
                          >
                            <span className="add-card__thumb add-card__thumb--text">⟲</span>
                            <span className="add-card__body">
                              <span className="add-card__title">
                                {journey.title || t.canvas.untitledCanvas}
                              </span>
                              <span className="add-card__meta">
                                {t.canvas.journey.eventCount(journey.event_count)}
                                {onCanvas && ` · ${t.canvas.journey.added}`}
                              </span>
                            </span>
                          </button>
                        )
                      })}
                  </div>
                )}
              </div>

              {pickedItems.size > 0 && (
                <button className="button button--primary picker-join" onClick={() => void addPicked()}>
                  {t.canvas.picker.addCount(pickedItems.size)}
                </button>
              )}
            </aside>
          )}

          {/* ── Journey Inspector（R6-4.1 §4.4 / §5 / §6）────────
              选中分组 → Journey 级信息与笔记；选中事件节点 → 事件详情、
              该节点的笔记、以及到普通 Record 的跨记录连接。
              笔记与连接都写**独立的表**，Agent 原始事件在这里只读。 */}
          {sidePanel === 'inspector' && active && selectedJourney && (
            <aside
              className="node-panel"
              role="dialog"
              aria-label={t.canvas.journey.detailTitle}
            >
              <div className="row row--between" style={{ marginBottom: 12 }}>
                <span className="overline" style={{ margin: 0 }}>
                  {t.canvas.journey.detailTitle}
                </span>
                <button
                  className="button button--ghost"
                  aria-label={t.canvas.workspace.closePanel}
                  onClick={() => setSidePanel(null)}
                >
                  ✕
                </button>
              </div>

              <JourneyInspectorBody
                journey={selectedJourney}
                eventId={selectedJourneyEventId}
                canvasId={activeId!}
                recordNodes={nodes}
                operationLeaseBusy={operationLeaseBusy}
                unpinEvent={journeyUnpinHandlers.unpinEvent}
                unpinJourney={journeyUnpinHandlers.unpinJourney}
                onChanged={() => void loadContent(activeId!, true)}
                onRemove={() => {
                  void withSave(() =>
                    api.canvas.removeJourney(activeId!, selectedJourney.placement.journey_id)
                  ).then(() => {
                    setSelectedJourneyId(null)
                    setSelectedJourneyEventId(null)
                    setSidePanel(null)
                  })
                }}
              />
            </aside>
          )}

          {/* 选中内容：节点 / 便签 inspector（备注编辑只写 CanvasNode.annotation） */}
          {sidePanel === 'inspector' && active && (selectedNode || selectedNote) && (
            <aside className="node-panel" role="dialog" aria-label={t.canvas.inspector.title}>
              <div className="row row--between" style={{ marginBottom: 12 }}>
                <span className="overline" style={{ margin: 0 }}>{t.canvas.inspector.overline}</span>
                <button
                  className="button button--ghost"
                  aria-label={t.canvas.workspace.closePanel}
                  onClick={() => setSidePanel(null)}
                >
                  ✕
                </button>
              </div>

              {selectedNode ? (
                <div className="stack">
                  <div className="note">{selectedNode.recordTitle || t.canvas.untitledRecord}</div>
                  <div className="note mono">
                    {selectedNode.width}×{selectedNode.height} · ({selectedNode.positionX.toFixed(0)},{' '}
                    {selectedNode.positionY.toFixed(0)})
                  </div>
                  {playbackOf(selectedNode) && (
                    <button
                      className="button button--primary"
                      onClick={() =>
                        setPlayingNodeId((current) => (current === selectedNode.id ? null : selectedNode.id))
                      }
                    >
                      {playingNodeId === selectedNode.id ? t.canvas.inspector.stopPlay : t.canvas.inspector.play}
                    </button>
                  )}

                  {annotationDraft && annotationDraft.id === selectedNode.id ? (
                    <>
                      <span className="overline">{t.canvas.inspector.annotationLabel}</span>
                      <textarea
                        value={annotationDraft.value}
                        placeholder={t.canvas.inspector.annotationPlaceholder}
                        autoFocus
                        onChange={(event) =>
                          setAnnotationDraft({ id: selectedNode.id, value: event.target.value })
                        }
                      />
                      <div className="row">
                        <button className="button button--primary" onClick={() => void saveAnnotation()}>
                          {t.common.save}
                        </button>
                        <button className="button" onClick={() => setAnnotationDraft(null)}>
                          {t.common.cancel}
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      {selectedNode.annotation && (
                        <div className="note" style={{ fontStyle: 'italic', color: 'var(--ink-soft)' }}>
                          {t.canvas.inspector.annotationQuote(selectedNode.annotation)}
                        </div>
                      )}
                      <button
                        className="button"
                        onClick={() => setAnnotationDraft({ id: selectedNode.id, value: selectedNode.annotation })}
                      >
                        {t.canvas.inspector.editAnnotation}
                      </button>
                    </>
                  )}

                  <button className="button button--danger" onClick={() => void removeNodeById(selectedNode.id)}>
                    {t.canvas.inspector.remove}
                  </button>
                  <div className="note">{t.canvas.inspector.removeHint}</div>
                </div>
              ) : selectedNote ? (
                <NoteEditor
                  note={selectedNote}
                  onChange={(next) => void updateNote(next)}
                  onRemove={() => void removeNote(selectedNote.id)}
                />
              ) : null}
            </aside>
          )}

          {/* 右键菜单：打开原记录 / 原始来源 / 备注 / 移除 */}
          {contextMenu && (
            <>
              <div className="pop-backdrop" onClick={() => setContextMenu(null)} onContextMenu={(event) => { event.preventDefault(); setContextMenu(null) }} />
              <div className="node-context-menu" role="menu" style={{ left: contextMenu.x, top: contextMenu.y }}>
                {(() => {
                  const node = nodes.find((item) => item.id === contextMenu.nodeId)
                  if (!node) return null
                  return (
                    <>
                      <button role="menuitem" onClick={() => { openRecord(node.recordID); setContextMenu(null) }}>
                        {t.canvas.contextMenu.openRecord}
                      </button>
                      {node.recordURLString && (
                        <button
                          role="menuitem"
                          onClick={() => {
                            window.open(node.recordURLString, '_blank')
                            setContextMenu(null)
                          }}
                        >
                          {t.canvas.contextMenu.openSource}
                        </button>
                      )}
                      <button
                        role="menuitem"
                        onClick={() => {
                          setSelectedNodeId(node.id)
                          setAnnotationDraft({ id: node.id, value: node.annotation })
                          setSidePanel('inspector')
                          setContextMenu(null)
                        }}
                      >
                        {t.canvas.inspector.editAnnotation}
                      </button>
                      <button
                        role="menuitem"
                        className="node-context-menu__danger"
                        onClick={() => {
                          void removeNodeById(node.id)
                          setContextMenu(null)
                        }}
                      >
                        {t.canvas.inspector.remove}
                      </button>
                    </>
                  )
                })()}
              </div>
            </>
          )}

          {/* 播放面（DOM overlay，跟随视口）：本地视频 <video>；Embed 走 embedURL 白名单 */}
          {playingNodeId &&
            (() => {
              const node = nodes.find((item) => item.id === playingNodeId)
              if (!node) return null
              return (
                <NodePlaySurface
                  node={node}
                  viewport={viewport}
                  wrapElement={wrapElement}
                  onStop={() => setPlayingNodeId(null)}
                />
              )
            })()}

          {editingNoteId && selectedNote && (
            <NoteEditorOverlay
              note={selectedNote}
              viewport={viewport}
              onChange={(next) => void updateNote(next)}
              onClose={() => setEditingNoteId(null)}
            />
          )}

          {dialog && (
            <CanvasDialog
              dialog={dialog}
              onChange={(value) => setDialog((current) => (current ? { ...current, value } : current))}
              onCancel={() => setDialog(null)}
              onConfirm={() => void confirmDialog()}
            />
          )}

          {/* 手动建边的关系标签：拖到目标节点松手后弹出，Enter 确认 */}
          {linkLabelDraft && (
            <LinkLabelDialog
              value={linkLabelDraft.value}
              onChange={(value) => setLinkLabelDraft((current) => (current ? { ...current, value } : current))}
              onCancel={() => setLinkLabelDraft(null)}
              onConfirm={() => void confirmLinkLabel()}
            />
          )}
        </div>
      </div>
    </div>
  )
}

// MARK: - 播放面

/**
 * 节点内播放：fixed 定位在节点的**窗口矩形**上。
 *
 * 坐标换算唯一入口：Stage 内坐标（世界 × scale + offset）必须再加画布容器的
 * 窗口偏移——fixed 的参照系是窗口视口，直接用 Stage 坐标会整体偏移一个顶栏。
 * 尺寸严格等于节点的屏幕矩形（iOS 节点内嵌语义）：缩小时播放器跟着小，
 * 不额外放大遮挡相邻节点；窗口尺寸变化由 ResizeObserver 驱动重渲染。
 */
function NodePlaySurface(props: {
  node: CanvasNodeWithRecord
  viewport: CanvasViewport
  wrapElement: HTMLDivElement | null
  onStop: () => void
}) {
  const { node, viewport, wrapElement } = props
  const { t } = useI18n()
  const [, forceTick] = useState(0)
  // EmbedHost 包装页 origin（异步；与 Records 详情共用同一个 hook / 缓存）。
  const embedHostOrigin = useEmbedHostOrigin()
  // 播放器浮在节点上：坐标必须与节点、连线共用同一份临时坐标（liveDrag）——
  // 手动拖动与 AI 自动布局过渡期间，播放器都不能留在旧位置。
  const nodeDragKey = canvasLiveDragKey.node(node.id)
  const livePosition = useSyncExternalStore(
    (callback) => liveDrag.subscribeKey(nodeDragKey, callback),
    () => liveDrag.getKeySnapshot(nodeDragKey)
  )
  const nodeX = livePosition ? livePosition.x : node.positionX
  const nodeY = livePosition ? livePosition.y : node.positionY
  // 窗口/容器尺寸变化 → 重取 getBoundingClientRect（fixed 坐标随布局走）。
  // handler 在 effect 内定义一次：add 与 remove 必须是同一个引用。
  useEffect(() => {
    if (!wrapElement) return
    const bump = () => forceTick((tick) => tick + 1)
    const observer = new ResizeObserver(bump)
    observer.observe(wrapElement)
    window.addEventListener('resize', bump)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', bump)
    }
  }, [wrapElement])
  const rect = wrapElement?.getBoundingClientRect()
  const left = (rect?.left ?? 0) + nodeX * viewport.scale + viewport.offsetX
  const top = (rect?.top ?? 0) + nodeY * viewport.scale + viewport.offsetY
  const width = node.width * viewport.scale
  const height = node.height * viewport.scale

  // 播放计划与 src 走共享纯函数（与 Records 详情同一套 ID 校验 / EmbedHost 规则）。
  const [localFailed, setLocalFailed] = useState(false)
  useEffect(() => {
    setLocalFailed(false)
  }, [node.recordMediaPath])
  const plan: CanvasPlaybackPlan = resolveCanvasPlayback(playbackInputOf(node), {
    // 本地视频加载失败 → 跳过本地再解析，允许回退到合法的远程 Embed
    skipLocal: localFailed
  })
  const source = canvasPlaybackSource(plan, embedHostOrigin)

  // 打包版渲染进程是 file://（null origin）：YouTube 直链会被拒播（错误 153）。
  // 此时必须给明确提示，不能静默留一个黑框。
  const fileOrigin = typeof window !== 'undefined' && window.location.protocol === 'file:'
  const needsEmbedHostWarning =
    plan.kind === 'embed' && plan.provider === 'youtube' && !source?.viaEmbedHost && fileOrigin

  let body: React.ReactNode
  if (plan.kind === 'local') {
    body = (
      <video
        key={plan.mediaPath}
        src={api.records.mediaUrl(plan.mediaPath)}
        controls
        autoPlay
        onError={() => setLocalFailed(true)}
      />
    )
  } else if (source) {
    body = (
      <>
        {needsEmbedHostWarning && (
          <div className="node-play-surface__hint">
            <span>{t.canvas.player.fallbackWarning}</span>
            {plan.kind === 'embed' && node.recordURLString && (
              <button className="button" onClick={() => window.open(node.recordURLString, '_blank')}>
                {t.canvas.player.openInBrowser}
              </button>
            )}
          </div>
        )}
        <iframe
          src={source.src}
          title={t.canvas.player.videoTitle}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          allowFullScreen
          referrerPolicy="strict-origin-when-cross-origin"
        />
      </>
    )
  } else {
    const openURL = plan.kind === 'none' ? plan.openURL : node.recordURLString || null
    body = (
      <div className="node-play-surface__error">
        <span>{t.canvas.player.loadFailed}</span>
        {openURL && (
          <button className="button" onClick={() => window.open(openURL, '_blank')}>
            {t.canvas.player.openInBrowser}
          </button>
        )}
      </div>
    )
  }

  return (
    <div
      className="node-play-surface"
      style={{ left, top, width, height }}
      data-playback={plan.kind}
      data-via-embed-host={source?.viaEmbedHost ? '1' : '0'}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {body}
      <button
        className="node-play-surface__stop"
        aria-label={t.canvas.player.stop}
        title={t.canvas.player.stopTitle}
        onClick={props.onStop}
      >
        ⏸
      </button>
    </div>
  )
}

// MARK: - Gallery 对话框

function CanvasDialog(props: {
  dialog: { kind: 'create' | 'rename' | 'delete'; canvasId?: string; value: string }
  onChange: (value: string) => void
  onCancel: () => void
  onConfirm: () => void
}) {
  const { dialog } = props
  const { t } = useI18n()

  // 删除是纯确认：标题说清动作，正文说清后果，动作区靠右。
  // 走共享确认框，和记录 / 豆子 / 同步冲突的删除保持同一种形状。
  if (dialog.kind === 'delete') {
    return (
      <ConfirmDialog
        title={t.canvas.dialog.deleteTitle}
        description={t.canvas.dialog.deleteBody}
        confirmLabel={t.canvas.dialog.confirmDelete}
        cancelLabel={t.common.cancel}
        tone="danger"
        onConfirm={props.onConfirm}
        onCancel={props.onCancel}
      />
    )
  }

  const isCreate = dialog.kind === 'create'
  return (
    <Modal
      title={isCreate ? t.canvas.dialog.createTitle : t.canvas.dialog.renameTitle}
      onClose={props.onCancel}
      width="sm"
      footer={
        <>
          <button className="button" type="button" onClick={props.onCancel}>
            {t.common.cancel}
          </button>
          <button className="button button--primary" type="button" onClick={props.onConfirm}>
            {t.common.confirm}
          </button>
        </>
      }
    >
      <input
        value={dialog.value}
        autoFocus
        placeholder={t.canvas.dialog.namePlaceholder}
        aria-label={t.canvas.dialog.namePlaceholder}
        onChange={(event) => props.onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') props.onConfirm()
        }}
      />
    </Modal>
  )
}

/**
 * 添加记录列表的缩略图：本地预览优先，其次远程封面（og:image / YouTube 官方图）。
 * 远程图失败时退回文字/箭头占位，不留破图，也不让列表项消失。
 */
function PickerThumb(props: { record: RecordItem; fallback: React.ReactNode }) {
  const [remoteFailed, setRemoteFailed] = useState(false)
  const localFile = previewFileFor(props.record.carrier, props.record.previewPath, props.record.mediaPath)
  if (localFile) {
    return <img className="add-card__thumb" src={api.records.mediaUrl(localFile)} alt="" loading="lazy" />
  }
  const remote = remoteFailed ? null : pickerCoverURL(props.record)
  if (remote) {
    return (
      <img
        className="add-card__thumb"
        src={remote}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setRemoteFailed(true)}
      />
    )
  }
  return <span className="add-card__thumb add-card__thumb--text">{props.fallback}</span>
}

// MARK: - 工具栏

function StudioToolbar(props: {
  tool: StudioTool
  penColor: string
  pickerActive: boolean
  onTool: (tool: StudioTool) => void
  onPenColor: (color: string) => void
  onNote: () => void
  onAddImage: () => void
  onAddRecord: () => void
}) {
  const { t } = useI18n()
  /*
     三段，按「我在做什么」排：先是指针（看和选），再是画（留下痕迹），
     最后是往上放内容。全部图标 + tooltip，不再混排文字按钮——文字按钮
     宽窄不一，会让这一条看起来像几个不同控件的拼凑。
  */
  const pointerTools: Array<{ key: StudioTool; hint: string; icon: React.ReactNode }> = [
    { key: 'select', hint: t.canvas.tools.selectHint, icon: <SelectIcon size={18} /> },
    { key: 'hand', hint: t.canvas.tools.handHint, icon: <PanIcon size={18} /> }
  ]
  const drawTools: Array<{ key: StudioTool; hint: string; icon: React.ReactNode }> = [
    { key: 'pen', hint: t.canvas.tools.penHint, icon: <PenIcon size={18} /> },
    { key: 'eraser', hint: t.canvas.tools.eraserHint, icon: <EraserIcon size={18} /> },
    { key: 'note', hint: t.canvas.tools.noteHint, icon: <NoteIcon size={18} /> }
  ]

  return (
    <div className="studio-toolbar">
      <span className="studio-toolbar__group">
        {pointerTools.map((item) => (
          <button
            key={item.key}
            className="studio-toolbar__tool"
            data-active={props.tool === item.key}
            title={item.hint}
            aria-label={item.hint}
            aria-pressed={props.tool === item.key}
            onClick={() => props.onTool(item.key)}
          >
            {item.icon}
          </button>
        ))}
      </span>

      <span className="studio-toolbar__divider" />

      <span className="studio-toolbar__group">
        {drawTools.map((item) => (
          <button
            key={item.key}
            className="studio-toolbar__tool"
            data-active={props.tool === item.key}
            title={item.hint}
            aria-label={item.hint}
            aria-pressed={props.tool === item.key}
            onClick={() => props.onTool(item.key)}
          >
            {item.icon}
          </button>
        ))}
      </span>

      {props.tool === 'pen' && (
        <span className="studio-toolbar__colors">
          {PEN_COLORS.map((color) => (
            <button
              key={color}
              className="studio-toolbar__color"
              style={{ background: color }}
              data-active={props.penColor === color}
              aria-label={t.canvas.tools.penColor(color)}
              onClick={() => props.onPenColor(color)}
            />
          ))}
        </span>
      )}

      <span className="studio-toolbar__divider" />

      <span className="studio-toolbar__group">
        <button
          className="studio-toolbar__tool"
          title={t.canvas.toolbar.newNoteTitle}
          aria-label={t.canvas.toolbar.newNoteTitle}
          onClick={props.onNote}
        >
          <NoteAddIcon size={18} />
        </button>
        <button
          className="studio-toolbar__tool"
          title={t.canvas.toolbar.importImageTitle}
          aria-label={t.canvas.toolbar.importImageTitle}
          onClick={props.onAddImage}
        >
          <ImageIcon size={18} />
        </button>
        {/* 主操作：这一条里只有它常年带一点底色，其余靠 hover 出声 */}
        <button
          className="studio-toolbar__tool studio-toolbar__tool--primary"
          data-active={props.pickerActive}
          title={t.canvas.toolbar.addRecordTitle}
          aria-label={t.canvas.toolbar.addRecordTitle}
          onClick={props.onAddRecord}
        >
          <RecordIcon size={18} />
        </button>
      </span>
    </div>
  )
}

function SaveBadge({ state }: { state: SaveState }) {
  const { t } = useI18n()
  if (state === 'idle') return null
  return (
    <span className="canvas-save" data-state={state}>
      {state === 'saving' ? t.common.saving : state === 'saved' ? t.canvas.save.saved : t.canvas.save.failed}
    </span>
  )
}

// MARK: - 便签

function NoteShape(props: {
  note: CanvasNote
  selected: boolean
  draggable: boolean
  onSelect: () => void
  onDoubleClick: () => void
  onMoved: (x: number, y: number) => void | Promise<void>
}) {
  const colors = themeColors()
  const { t } = useI18n()
  return (
    <Group
      x={props.note.positionX}
      y={props.note.positionY}
      draggable={props.draggable}
      onClick={props.onSelect}
      onTap={props.onSelect}
      onDblClick={props.onDoubleClick}
      onDblTap={props.onDoubleClick}
      onDragEnd={(event) => {
        void props.onMoved(event.target.x(), event.target.y())
      }}
    >
      <Rect
        width={props.note.width}
        height={props.note.height}
        fill={props.note.color}
        cornerRadius={14}
        stroke={props.selected ? colors.espresso : colors.canvasRule}
        strokeWidth={props.selected ? 1.5 : 1}
        /* 便签是唯一允许带一点浮起感的节点：它就是「贴」在台面上的 */
        shadowColor={colors.ink}
        shadowOpacity={0.07}
        shadowBlur={10}
        shadowOffsetY={3}
      />
      {/* 便签纸的颜色是用户数据，不随主题翻转；纸上的字也永远用墨水色，
          否则深色模式下浅黄纸上会出现暖白字，什么都读不到。 */}
      <Text
        x={14}
        y={12}
        width={props.note.width - 28}
        text={props.note.title || t.canvas.note.defaultTitle}
        fontSize={13}
        fontStyle="600"
        fontFamily={KONVA_FONT}
        fill={colors.mediaControlInk}
        lineHeight={1.3}
        wrap="word"
        ellipsis
        height={22}
      />
      <Text
        x={14}
        y={40}
        width={props.note.width - 28}
        height={props.note.height - 54}
        text={props.note.body || t.canvas.note.defaultBody}
        fontSize={12}
        fontFamily={KONVA_FONT}
        fill={colors.mediaControlInk}
        opacity={0.78}
        lineHeight={1.5}
        wrap="word"
        ellipsis
      />
    </Group>
  )
}

function NoteEditor(props: {
  note: CanvasNote
  onChange: (next: CanvasNote) => void
  onRemove: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="stack">
      <input
        value={props.note.title}
        placeholder={t.canvas.note.titlePlaceholder}
        onChange={(event) => void props.onChange({ ...props.note, title: event.target.value })}
      />
      <textarea
        value={props.note.body}
        placeholder={t.canvas.note.bodyPlaceholder}
        onChange={(event) => void props.onChange({ ...props.note, body: event.target.value })}
      />
      <div className="row">
        {NOTE_COLORS.map((color) => (
          <button
            key={color}
            className="studio-toolbar__color"
            style={{ background: color }}
            data-active={props.note.color === color}
            aria-label={t.canvas.note.colorLabel(color)}
            onClick={() => void props.onChange({ ...props.note, color })}
          />
        ))}
        <span style={{ flex: 1 }} />
        <button className="button button--danger" onClick={props.onRemove}>
          {t.canvas.note.delete}
        </button>
      </div>
    </div>
  )
}

/** 双击便签后的就地编辑浮层（屏幕坐标定位）。 */
function NoteEditorOverlay(props: {
  note: CanvasNote
  viewport: CanvasViewport
  onChange: (next: CanvasNote) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const left = props.note.positionX * props.viewport.scale + props.viewport.offsetX
  const top = props.note.positionY * props.viewport.scale + props.viewport.offsetY
  return (
    <div
      className="note-editor-overlay"
      style={{
        left: Math.min(left, window.innerWidth - 330),
        top: Math.min(top, window.innerHeight - 280),
        width: Math.max(260, props.note.width * props.viewport.scale)
      }}
    >
      <input
        value={props.note.title}
        placeholder={t.canvas.note.titlePlaceholder}
        autoFocus
        onChange={(event) => void props.onChange({ ...props.note, title: event.target.value })}
      />
      <textarea
        value={props.note.body}
        placeholder={t.canvas.note.bodyPlaceholder}
        onChange={(event) => void props.onChange({ ...props.note, body: event.target.value })}
      />
      <div className="row">
        {NOTE_COLORS.map((color) => (
          <button
            key={color}
            className="studio-toolbar__color"
            style={{ background: color }}
            data-active={props.note.color === color}
            aria-label={t.canvas.note.colorLabel(color)}
            onClick={() => void props.onChange({ ...props.note, color })}
          />
        ))}
        <span style={{ flex: 1 }} />
        <button className="button" onClick={props.onClose}>
          {t.canvas.note.done}
        </button>
      </div>
    </div>
  )
}

// MARK: - 节点（对标 iOS CanvasNodeCard 的四类内容 + 独立播放按钮）

function CanvasNodeShape(props: {
  node: CanvasNodeWithRecord
  selected: boolean
  draggable: boolean
  isPlaying: boolean
  onSelect: () => void
  onOpenRecord: () => void
  onTogglePlay: () => void
  onContextMenu: (screenX: number, screenY: number) => void
  /** 悬停进出（连线锚点的显示条件）；不传则不订阅。 */
  onHoverChange?: (hovered: boolean) => void
  onMoved: (x: number, y: number) => void | Promise<void>
  /** 拖拽开始（dragstart，世界坐标）：父级登记拖拽态并初始化实时坐标。 */
  onDragStart?: (x: number, y: number, node: KonvaNode) => void
  /** 拖拽进行中（dragmove，世界坐标）：父级写入实时坐标 store，连线每帧跟随。 */
  onLiveMove?: (x: number, y: number) => void
  onLiveResize?: (width: number, height: number) => void
  onResized?: (width: number, height: number) => void | Promise<void>
}) {
  const { node, isPlaying } = props
  const { t } = useI18n()
  const playback = playbackOf(node)
  // 按节点订阅实时坐标：手动拖动 = Konva 原生拖拽（值相同，重渲染无害）；
  // AI 自动布局过渡 = 程序化写入（只有移动中的节点逐帧重渲染）。
  const nodeDragKey = canvasLiveDragKey.node(node.id)
  const livePosition = useSyncExternalStore(
    (callback) => liveDrag.subscribeKey(nodeDragKey, callback),
    () => liveDrag.getKeySnapshot(nodeDragKey)
  )
  const nodeX = livePosition ? livePosition.x : node.positionX
  const nodeY = livePosition ? livePosition.y : node.positionY
  // 按载体选预览文件（视频本体绝不当图片）；播放中封面不需要再加载。
  const coverDisabled = isPlaying && playback !== null
  const localImage = useLocalImage(
    coverDisabled ? null : previewFileFor(node.recordCarrier, node.recordPreviewPath, node.recordMediaPath)
  )
  // 没有本地预览（同步来的链接、尚未生成缩略图的视频）→ 用记录自带的远程封面。
  // Records 列表一直这么显示；Canvas 卡片此前只读本地文件，所以只剩空占位。
  const remoteCoverURL = coverDisabled || localImage ? null : coverURLOf(node)
  const remoteImage = useRemoteImage(remoteCoverURL)
  const image = localImage ?? remoteImage
  const colors = themeColors()
  const radius = 14

  return (
    <Group
      x={nodeX}
      y={nodeY}
      draggable={props.draggable}
      onClick={props.onSelect}
      onTap={props.onSelect}
      onDblClick={() => {
        if (!isPlaying) props.onOpenRecord()
      }}
      onDblTap={() => {
        if (!isPlaying) props.onOpenRecord()
      }}
      onContextMenu={(event: KonvaEventObject<PointerEvent>) => {
        event.cancelBubble = true
        props.onContextMenu(event.evt.clientX, event.evt.clientY)
      }}
      onMouseEnter={() => props.onHoverChange?.(true)}
      onMouseLeave={() => props.onHoverChange?.(false)}
      onDragStart={(event) => {
        // Batch 5.6 P1：缩放手柄等子节点拖拽的 drag 事件会冒泡到本 Group；
        // 只有拖 Group 自身（target === currentTarget）才写节点移动预览。
        if (event.target !== event.currentTarget) return
        props.onDragStart?.(event.target.x(), event.target.y(), event.target)
      }}
      onDragMove={(event) => {
        if (event.target !== event.currentTarget) return
        props.onLiveMove?.(event.target.x(), event.target.y())
      }}
      onDragEnd={(event) => {
        if (event.target !== event.currentTarget) return
        void props.onMoved(event.target.x(), event.target.y())
      }}
    >
      {/* 交互层：透明命中区域覆盖整卡（视觉元素全部 listening={false}）。 */}
      <Rect width={node.width} height={node.height} fill="rgba(255,255,255,0.001)" />

      {node.recordCarrier === 'image' && (
        <MediaCover
          node={node}
          image={image}
          colors={colors}
          radius={radius}
          selected={props.selected}
          missingSymbol="▣"
          fallbackTitle={t.canvas.untitledRecord}
        />
      )}
      {node.recordCarrier === 'video' && (
        <>
          <MediaCover
            node={node}
            image={image}
            colors={colors}
            radius={radius}
            selected={props.selected}
            missingSymbol="▶"
            fallbackTitle={t.canvas.untitledVideo}
            carrierLabel={t.canvas.carrier.video}
          />
          {playback !== null && !isPlaying && <PlayBadge onTogglePlay={props.onTogglePlay} node={node} />}
        </>
      )}
      {node.recordCarrier === 'link' && (
        <LinkCardBody
          node={node}
          image={image}
          hasCover={image !== null || remoteCoverURL !== null}
          isPlaying={isPlaying}
          canPlay={playback === 'embed'}
          colors={colors}
          radius={radius}
          selected={props.selected}
          onTogglePlay={props.onTogglePlay}
          onOpenSource={() => window.open(node.recordURLString, '_blank')}
        />
      )}
      {node.recordCarrier === 'text' && (
        <TextCardBody node={node} colors={colors} radius={radius} selected={props.selected} />
      )}

      {/*
          选中只用 espresso 细描边 + 一个角柄：sage 留给业务状态（阶段、库存），
          两者混用之后「这个绿点是什么意思」就说不清了。
          描边压在卡片边缘内侧，不遮挡任何内容。
      */}
      {props.selected && (
        <>
          <Rect
            width={node.width}
            height={node.height}
            cornerRadius={radius}
            stroke={colors.espresso}
            strokeWidth={1.5}
            listening={false}
          />
          <Rect
            x={node.width - 8}
            y={node.height - 8}
            width={13}
            height={13}
            fill={colors.espresso}
            cornerRadius={3.5}
            opacity={0.9}
            draggable
            onDragStart={(event) => {
              // Batch 5.6 P1：手柄拖拽只负责缩放，不得冒泡触发节点移动/提交。
              event.cancelBubble = true
            }}
            onDragMove={(event) => {
              event.cancelBubble = true
              const nextW = Math.max(120, event.target.x() + 8)
              const nextH = Math.max(90, event.target.y() + 8)
              event.target.position({ x: nextW - 8, y: nextH - 8 })
              props.onLiveResize?.(nextW, nextH)
            }}
            onDragEnd={(event) => {
              event.cancelBubble = true
              void props.onResized?.(event.target.x() + 8, event.target.y() + 8)
            }}
          />
        </>
      )}
    </Group>
  )
}

/**
 * 媒体卡（图片 / 视频）：图片出血铺满，不留边框——图片本身就是主角。
 * 底部压一层与 --media-scrim 同色的渐隐，标题与备注才能在任何封面上读清；
 * 视频在标题上方多一行极小的类型标签，不做成播放器控制条。
 */
function MediaCover(props: {
  node: CanvasNodeWithRecord
  image: HTMLImageElement | null
  colors: ReturnType<typeof themeColors>
  radius: number
  selected: boolean
  /** 图片缺失占位符：图片卡 ▣ / 视频卡 ▶ */
  missingSymbol: string
  /** 标题缺失时的兜底文案（区分图片/视频） */
  fallbackTitle: string
  /** 视频卡传类型标签；图片卡不传。 */
  carrierLabel?: string
}) {
  const { node, image, colors } = props
  if (!image) {
    return <MissingMediaBody node={node} symbol={props.missingSymbol} colors={colors} radius={props.radius} />
  }
  const caption = captionHeight(node)
  const labelHeight = props.carrierLabel ? 14 : 0
  return (
    <Group clipFunc={(ctx) => roundedRectPath(ctx, 0, 0, node.width, node.height, props.radius)}>
      <KonvaImage
        image={image}
        width={node.width}
        height={node.height}
        crop={coverCrop(image, node.width, node.height)}
        listening={false}
      />
      <Rect
        y={node.height - caption}
        width={node.width}
        height={caption}
        fillLinearGradientStartPoint={{ x: 0, y: 0 }}
        fillLinearGradientEndPoint={{ x: 0, y: caption }}
        fillLinearGradientColorStops={[0, 'rgba(24,20,16,0)', 0.55, colors.mediaScrim, 1, colors.mediaScrim]}
        listening={false}
      />
      {props.carrierLabel && (
        <Text
          x={13}
          y={node.height - caption + 9}
          width={node.width - 26}
          text={props.carrierLabel}
          fontSize={9}
          fontStyle="600"
          letterSpacing={0.8}
          fontFamily={KONVA_FONT}
          fill={colors.mediaInkSoft}
          height={12}
          listening={false}
        />
      )}
      <Text
        x={13}
        y={node.height - caption + 10 + labelHeight}
        width={node.width - 26}
        text={node.recordTitle || props.fallbackTitle}
        fontSize={12.5}
        fontStyle="600"
        fontFamily={KONVA_FONT}
        fill={colors.mediaInk}
        wrap="word"
        ellipsis
        height={20}
        listening={false}
      />
      {node.annotation && (
        <Text
          x={13}
          y={node.height - caption + 32 + labelHeight}
          width={node.width - 26}
          text={`❝ ${node.annotation}`}
          fontSize={10}
          fontStyle="italic"
          fontFamily={KONVA_FONT}
          fill={colors.mediaInkSoft}
          wrap="word"
          ellipsis
          height={caption - 38 - labelHeight}
          listening={false}
        />
      )}
    </Group>
  )
}

/**
 * 链接卡：一张剪报。
 *
 * 结构固定为「封面 → 来源行 → 标题 → 摘要 → 备注」，来源用一个小圆点加域名
 * 统一表达，不用彩色徽章——每张卡颜色都不一样的话，颜色就失去意义了。
 * 备注单独压在底部，左侧一条细竖线把它和正文分开，读起来像贴上去的一张便条。
 */
function LinkCardBody(props: {
  node: CanvasNodeWithRecord
  image: HTMLImageElement | null
  /** 是否预留封面区：有本地预览或远程封面 URL 时为 true（加载中也不跳版）。 */
  hasCover: boolean
  isPlaying: boolean
  canPlay: boolean
  colors: ReturnType<typeof themeColors>
  radius: number
  selected: boolean
  onTogglePlay: () => void
  onOpenSource: () => void
}) {
  const { node, image, colors } = props
  const { t } = useI18n()
  // 封面占比与下限/上限统一在 `shared/domain/canvas-card-layout`：渲染与 E2E
  // 读同一份常量。没有封面时返回 0——**不留空白色块**，正文从顶部排起。
  const coverHeight = linkCoverHeight(node.height, props.hasCover)
  const bodyTop = coverHeight
  const bodyHeight = node.height - coverHeight
  const host = node.recordSourceName || providerHostOf(node)
  const noteReserve = node.annotation ? 26 : 0
  return (
    <>
      <Group clipFunc={(ctx) => roundedRectPath(ctx, 0, 0, node.width, node.height, props.radius)}>
        <Rect width={node.width} height={node.height} fill={colors.canvasNode} listening={false} />
        {image ? (
          <KonvaImage image={image} width={node.width} height={coverHeight} listening={false} />
        ) : (
          <>
            <Rect width={node.width} height={coverHeight} fill={colors.canvasChip} listening={false} />
            {/* 无封面时用域名首字压住这块空当，比一块纯色更像个来源 */}
            <Text
              text={(host || '·').slice(0, 1).toUpperCase()}
              width={node.width}
              height={coverHeight}
              align="center"
              verticalAlign="middle"
              fontSize={Math.min(30, coverHeight * 0.42)}
              fontFamily={KONVA_FONT}
              fill={colors.inkFaint}
              opacity={0.5}
              listening={false}
            />
          </>
        )}

        {/* 封面与正文之间的那条线：有图时才画，避免无封面时多出一道横杠 */}
        {image && (
          <Rect y={bodyTop} width={node.width} height={1} fill={colors.canvasRule} opacity={0.7} listening={false} />
        )}

        {/* 来源行：一个淡点 + 域名，全应用统一这一种来源表达 */}
        {host !== '' && (
          <>
            <Rect x={13} y={bodyTop + 15} width={4} height={4} cornerRadius={2} fill={colors.latte} listening={false} />
            <Text
              x={21}
              y={bodyTop + 11}
              width={node.width - 34}
              text={host}
              fontSize={9.5}
              letterSpacing={0.3}
              fontFamily={KONVA_FONT}
              fill={colors.inkFaint}
              ellipsis
              height={12}
              listening={false}
            />
          </>
        )}

        <Text
          x={13}
          y={bodyTop + 27}
          width={node.width - 26}
          text={node.recordTitle || t.canvas.untitledLink}
          fontSize={13}
          fontStyle="600"
          fontFamily={KONVA_FONT}
          fill={colors.ink}
          lineHeight={1.35}
          wrap="word"
          ellipsis
          height={36}
          listening={false}
        />

        {node.recordSummary && bodyHeight > 88 && (
          <Text
            x={13}
            y={bodyTop + 66}
            width={node.width - 26}
            height={Math.max(0, bodyHeight - 66 - noteReserve - 8)}
            text={node.recordSummary}
            fontSize={10.5}
            fontFamily={KONVA_FONT}
            fill={colors.inkSoft}
            lineHeight={1.5}
            wrap="word"
            ellipsis
            listening={false}
          />
        )}

        {node.annotation && (
          <>
            <Rect
              x={13}
              y={node.height - 22}
              width={2}
              height={13}
              cornerRadius={1}
              fill={colors.canvasRule}
              listening={false}
            />
            <Text
              x={21}
              y={node.height - 24}
              width={node.width - 34}
              text={node.annotation}
              fontSize={9.5}
              fontStyle="italic"
              fontFamily={KONVA_FONT}
              fill={colors.inkFaint}
              ellipsis
              height={16}
              listening={false}
            />
          </>
        )}
      </Group>

      {/* 打开来源：鼠标形状的轻按钮，不给它上色，免得抢标题 */}
      {node.recordURLString && (
        <Group
          x={node.width - 30}
          y={bodyTop + 6}
          onClick={(event) => {
            event.cancelBubble = true
            props.onOpenSource()
          }}
        >
          <Rect width={22} height={22} cornerRadius={6} fill="rgba(255,255,255,0.001)" />
          <Text
            text="↗"
            fontSize={12.5}
            fontFamily={KONVA_FONT}
            fill={colors.inkFaint}
            width={22}
            height={22}
            align="center"
            verticalAlign="middle"
            listening={false}
          />
        </Group>
      )}
      {props.canPlay && !props.isPlaying && (
        <PlayBadge
          onTogglePlay={props.onTogglePlay}
          node={node}
          small
          centerY={coverHeight > 0 ? coverHeight / 2 : undefined}
          colors={colors}
        />
      )}
    </>
  )
}

/**
 * 文字卡：一张稿纸。
 *
 * 与其他三类刻意不同——没有图、没有来源行，靠排版本身站住：顶部一小段
 * espresso 标记当作章节起头，标题与正文用更松的行距，底部备注压一条细线。
 * 卡片本身不投影：台面上已经有层级，再加阴影就脏了。
 */
function TextCardBody(props: {
  node: CanvasNodeWithRecord
  colors: ReturnType<typeof themeColors>
  radius: number
  selected: boolean
}) {
  const { node, colors } = props
  const { t } = useI18n()
  const hasTitle = !!node.recordTitle.trim()
  const noteH = node.annotation ? 24 : 0
  return (
    <>
      <Rect
        width={node.width}
        height={node.height}
        fill={colors.canvasNode}
        cornerRadius={props.radius}
        stroke={props.selected ? colors.espresso : colors.canvasRule}
        strokeWidth={props.selected ? 1.5 : 1}
      />
      {/* 章节起头：一小段墨线，比图标安静，但让人知道这是一页文字 */}
      <Rect x={16} y={17} width={18} height={2} cornerRadius={1} fill={colors.espresso} opacity={0.8} listening={false} />

      {hasTitle && (
        <Text
          x={16}
          y={27}
          width={node.width - 32}
          text={node.recordTitle}
          fontSize={13.5}
          fontStyle="600"
          fontFamily={KONVA_FONT}
          fill={colors.ink}
          lineHeight={1.45}
          wrap="word"
          ellipsis
          height={40}
          listening={false}
        />
      )}
      <Text
        x={16}
        y={hasTitle ? 72 : 30}
        width={node.width - 32}
        height={node.height - (hasTitle ? 72 : 30) - 16 - noteH}
        text={node.recordNote || t.canvas.textCard.noBody}
        fontSize={12}
        fontFamily={KONVA_FONT}
        fill={colors.inkSoft}
        lineHeight={1.65}
        wrap="word"
        ellipsis
        listening={false}
      />
      {node.annotation && (
        <>
          <Rect
            x={16}
            y={node.height - 26}
            width={node.width - 32}
            height={1}
            fill={colors.canvasRule}
            listening={false}
          />
          <Text
            x={16}
            y={node.height - 21}
            width={node.width - 32}
            text={node.annotation}
            fontSize={9.5}
            fontStyle="italic"
            fontFamily={KONVA_FONT}
            fill={colors.inkFaint}
            ellipsis
            height={16}
            listening={false}
          />
        </>
      )}
    </>
  )
}

/** 媒体缺失占位（iOS missingMedia）：中性底 + 类型符号。 */
function MissingMediaBody(props: {
  node: CanvasNodeWithRecord
  symbol: string
  colors: ReturnType<typeof themeColors>
  radius: number
}) {
  const { node, colors } = props
  const { t } = useI18n()
  return (
    <>
      <Rect
        width={node.width}
        height={node.height}
        fill={colors.canvasChip}
        cornerRadius={props.radius}
        stroke={colors.canvasRule}
        strokeWidth={1}
      />
      <Text
        text={props.symbol}
        fontSize={24}
        fontFamily={KONVA_FONT}
        fill={colors.inkFaint}
        width={node.width}
        height={node.height}
        align="center"
        verticalAlign="middle"
        listening={false}
      />
      <Text
        x={12}
        y={node.height - 26}
        width={node.width - 24}
        text={node.recordTitle || carrierLabelOf(t.canvas.carrier, node.recordCarrier)}
        fontSize={11}
        fontStyle="600"
        fontFamily={KONVA_FONT}
        fill={colors.inkSoft}
        wrap="word"
        ellipsis
        height={22}
        listening={false}
      />
    </>
  )
}

/**
 * 播放按钮是**独立按钮**：点它只播放，cancelBubble 隔离选中 / 拖动 /
 * 双击打开（iOS playBadge 同语义）。
 */
function PlayBadge(props: {
  onTogglePlay: () => void
  node: CanvasNodeWithRecord
  small?: boolean
  /** 覆盖默认的整卡中心：链接卡放封面区中心，避免压住标题行。 */
  centerY?: number
  colors?: ReturnType<typeof themeColors>
}) {
  const colors = props.colors ?? themeColors()
  const size = props.small ? 34 : 44
  return (
    <Group
      x={props.node.width / 2 - size / 2}
      y={(props.centerY ?? props.node.height / 2) - size / 2}
      onClick={(event) => {
        event.cancelBubble = true
        props.onTogglePlay()
      }}
      onTap={(event) => {
        event.cancelBubble = true
        props.onTogglePlay()
      }}
    >
      <Rect width={size} height={size} cornerRadius={size / 2} fill="rgba(255,255,255,0.001)" />
      {/* 压在封面上的控件永远是浅底深字：图片自己会亮，跟着主题翻转就看不清了 */}
      <Rect width={size} height={size} cornerRadius={size / 2} fill={colors.mediaControl} opacity={0.94} listening={false} />
      <Text
        text="▶"
        fontSize={size * 0.32}
        fontFamily={KONVA_FONT}
        fill={colors.mediaControlInk}
        width={size}
        height={size}
        align="center"
        verticalAlign="middle"
        listening={false}
      />
    </Group>
  )
}

function CanvasEmptyState(props: {
  onAddRecord: () => void
  onAddImage: () => void
  onAddNote: () => void
  onStartDraw: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="canvas-empty canvas-empty--guide">
      <span className="overline" style={{ margin: 0 }}>{t.canvas.empty.overline}</span>
      <div className="row" style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
        <button className="button" onClick={props.onAddRecord}>{t.canvas.empty.addRecord}</button>
        <button className="button" onClick={props.onAddImage}>{t.canvas.empty.addImage}</button>
        <button className="button" onClick={props.onAddNote}>{t.canvas.empty.addNote}</button>
        <button className="button" onClick={props.onStartDraw}>{t.canvas.empty.draw}</button>
      </div>
    </div>
  )
}

const KONVA_FONT = "-apple-system, 'PingFang SC', 'Segoe UI', sans-serif"

function carrierLabelOf(
  labels: { image: string; video: string; link: string; text: string },
  carrier: string
): string {
  return carrier === 'text' ? labels.text : carrier === 'link' ? labels.link : carrier === 'video' ? labels.video : labels.image
}

function providerHostOf(node: CanvasNodeWithRecord): string {
  try {
    return node.recordURLString ? new URL(node.recordURLString).hostname : ''
  } catch {
    return ''
  }
}

/**
 * Cover crop（对标 iOS `scaledToFill().clipped()`）：保持图片原始比例等比放大
 * 到盖满节点，居中裁掉超出部分。crop 是源图上的取样矩形，width/height 是
 * 节点尺寸——两者比例一致，视觉上无拉伸。
 */
function coverCrop(
  image: HTMLImageElement | null,
  width: number,
  height: number
): { x: number; y: number; width: number; height: number } | undefined {
  if (!image || !image.naturalWidth || !image.naturalHeight) return undefined
  const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight)
  const cropWidth = width / scale
  const cropHeight = height / scale
  return {
    x: (image.naturalWidth - cropWidth) / 2,
    y: (image.naturalHeight - cropHeight) / 2,
    width: cropWidth,
    height: cropHeight
  }
}

/** 媒体卡底部渐变标题区的高度：标题一行 + 备注两行的安全高度。 */
function captionHeight(node: CanvasNodeWithRecord): number {
  const base = 46
  const annotation = node.annotation ? 26 : 0
  return Math.min(node.height * 0.6, base + annotation)
}

function roundedRectPath(ctx: Context, x: number, y: number, width: number, height: number, radius: number): void {
  const r = Math.min(radius, width / 2, height / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + width, y, x + width, y + height, r)
  ctx.arcTo(x + width, y + height, x, y + height, r)
  ctx.arcTo(x, y + height, x, y, r)
  ctx.arcTo(x, y, x + width, y, r)
  ctx.closePath()
}

/** 点阵：世界坐标网格，屏幕间距钳在 16–44px，淡墨低透明度。 */
/**
 * 工作台点阵。
 *
 * 两层：一层均匀细点负责定位，一层每 5 格一个稍大的点给尺度感——
 * 放大到很远时人容易失去比例，那一点节奏能帮上忙，但它比细点更暗，
 * 只在余光里存在，不会盖过内容。
 *
 * 屏幕点距钳在 18–40px：缩放时「看起来的密度」不变，节点的相对关系
 * 才不会因为点阵跳动而失真。
 */
function DotGrid(props: { width: number; height: number; viewport: CanvasViewport }) {
  const { width, height, viewport } = props
  return (
    <Shape
      sceneFunc={(context) => {
        const colors = themeColors()
        const { scale, offsetX, offsetY } = viewport
        if (scale <= 0) return
        let spacing = 28
        while (spacing * scale < 18) spacing *= 2
        while (spacing * scale > 40) spacing /= 2
        const x0 = -offsetX / scale
        const y0 = -offsetY / scale
        const x1 = (width - offsetX) / scale
        const y1 = (height - offsetY) / scale
        const dot = 1 / scale
        const startX = Math.floor(x0 / spacing) * spacing
        const startY = Math.floor(y0 / spacing) * spacing
        context.fillStyle = colors.canvasDot

        context.globalAlpha = 0.9
        for (let wx = startX; wx <= x1; wx += spacing) {
          for (let wy = startY; wy <= y1; wy += spacing) {
            context.beginPath()
            context.arc(wx, wy, dot, 0, Math.PI * 2)
            context.fill()
          }
        }

        context.globalAlpha = 0.55
        const step = spacing * 5
        const majorX = Math.floor(x0 / step) * step
        const majorY = Math.floor(y0 / step) * step
        for (let wx = majorX; wx <= x1; wx += step) {
          for (let wy = majorY; wy <= y1; wy += step) {
            context.beginPath()
            context.arc(wx, wy, dot * 1.9, 0, Math.PI * 2)
            context.fill()
          }
        }
      }}
    />
  )
}

/**
 * 节点关联边层（`canvas_edges`）：二次贝塞尔弧 + 关系标签。
 * 两端取节点**中心**——线层在节点层之下，中心到中心的线段被卡片盖住两端，
 * 视觉上就是从卡片边缘连出。可交互：点线或标签选中（hitStrokeWidth 放宽命中），
 * 选中后点标签旁的 ✕ 或按 Delete 删除。
 *
 * Phase 2.2（§24.0 / §24.13）：单边渲染抽到 `CanvasEdgeItem`（React.memo +
 * 节点级 liveDrag 订阅 + 脉冲帧订阅下沉），拖动时只有相邻边重渲染；
 * 绘制公式仍为旧 `getCanvasEdgeGeometry`，本阶段不切换生产绘制 API，
 * 也不引入新内核曲线视口裁剪。
 */
function CanvasEdgesLayer(props: {
  edges: CanvasEdge[]
  nodes: CanvasNodeWithRecord[]
  selectedEdgeId: string | null
  onSelect: (edgeId: string | null) => void
  onRemove: (edge: CanvasEdge) => void
}) {
  const byId = useMemo(() => new Map(props.nodes.map((node) => [node.id, node])), [props.nodes])
  // 稳定回调引用：memo 子项忽略函数 prop，这里经 ref 转发到父级最新闭包，
  // 既避免每次渲染换引用，也不会让子项持有过期闭包（§24.5）。
  const onSelectRef = useRef(props.onSelect)
  onSelectRef.current = props.onSelect
  const onRemoveRef = useRef(props.onRemove)
  onRemoveRef.current = props.onRemove
  const handleSelect = useCallback((edgeId: string | null) => onSelectRef.current(edgeId), [])
  const handleRemove = useCallback((edge: CanvasEdge) => onRemoveRef.current(edge), [])
  // 光点位置（世界坐标）逐帧写到画布容器上：给 E2E / 调试一个**不读 canvas**
  // 的观测点。整幅 getImageData 的 readback 会阻塞合成器、把 rAF 掐停（实测踩过）。
  // 只在脉冲期间存在，普通渲染下只是一次 hasAttribute 检查。
  const pulseWrap = typeof document !== 'undefined' ? document.querySelector('.canvas-wrap') : null
  if (pulseWrap?.hasAttribute('data-pulse-dot')) pulseWrap.removeAttribute('data-pulse-dot')
  return (
    <Layer>
      {props.edges.map((edge) => {
        const from = byId.get(edge.fromNodeID)
        const to = byId.get(edge.toNodeID)
        if (!from || !to) return null // 节点已不在画布：跳过，线不悬空
        return (
          <CanvasEdgeItem
            key={edge.id}
            edge={edge}
            fromNode={from}
            toNode={to}
            selected={edge.id === props.selectedEdgeId}
            onSelect={handleSelect}
            onRemove={handleRemove}
            pulseWrap={pulseWrap}
          />
        )
      })}
    </Layer>
  )
}

/**
 * 手动连线层（画在节点之上）：悬停 / 选中节点的四边锚点，从锚点拖出虚线预览，
 * 松手落在另一个节点上就弹出关系标签确认。锚点只在 select 工具且未播放时出现。
 */
function CanvasLinkLayer(props: {
  nodes: CanvasNodeWithRecord[]
  /** 显示锚点的节点（悬停优先；拖拽中固定为起点）。 */
  anchorNodeId: string | null
  linkDrag: { fromNodeId: string; fromX: number; fromY: number; x: number; y: number } | null
  /** 拖拽指针下的目标节点（高亮提示可落点）。 */
  targetNodeId: string | null
  active: boolean
  onHoverNode: (nodeId: string | null) => void
  onLinkStart: (nodeId: string, x: number, y: number) => void
}) {
  const colors = themeColors()
  const drag = props.linkDrag
  const anchorNode =
    props.active && !drag && props.anchorNodeId
      ? (props.nodes.find((node) => node.id === props.anchorNodeId) ?? null)
      : null
  const target = drag && props.targetNodeId ? (props.nodes.find((node) => node.id === props.targetNodeId) ?? null) : null
  const anchors: Array<[number, number]> = anchorNode
    ? [
        [anchorNode.positionX + anchorNode.width / 2, anchorNode.positionY],
        [anchorNode.positionX + anchorNode.width, anchorNode.positionY + anchorNode.height / 2],
        [anchorNode.positionX + anchorNode.width / 2, anchorNode.positionY + anchorNode.height],
        [anchorNode.positionX, anchorNode.positionY + anchorNode.height / 2]
      ]
    : []
  return (
    <Layer>
      {target && (
        <Rect
          x={target.positionX - 3}
          y={target.positionY - 3}
          width={target.width + 6}
          height={target.height + 6}
          cornerRadius={17}
          stroke={colors.espresso}
          strokeWidth={2}
          listening={false}
        />
      )}
      {drag && (
        <Line
          points={[drag.fromX, drag.fromY, drag.x, drag.y]}
          stroke={colors.espresso}
          strokeWidth={1.5}
          dash={[6, 5]}
          lineCap="round"
          listening={false}
        />
      )}
      {anchorNode &&
        anchors.map(([x, y]) => (
          <Group
            key={`${x}:${y}`}
            x={x}
            y={y}
            onMouseEnter={() => props.onHoverNode(anchorNode.id)}
            onMouseLeave={() => props.onHoverNode(null)}
            onMouseDown={() => props.onLinkStart(anchorNode.id, x, y)}
          >
            {/* 命中圈 13px 比视觉点大一圈：细线边界上也好抓 */}
            <Circle radius={13} fill="rgba(255,255,255,0.001)" />
            <Circle
              radius={5.5}
              fill={colors.canvasNode}
              stroke={colors.espresso}
              strokeWidth={1.5}
              listening={false}
            />
          </Group>
        ))}
    </Layer>
  )
}

/** 手动建边前的关系标签确认（Modal + 常用标签快选，Enter 提交）。 */
function LinkLabelDialog(props: {
  value: string
  onChange: (value: string) => void
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useI18n()
  return (
    <Modal
      title={t.canvas.link.labelTitle}
      onClose={props.onCancel}
      width="sm"
      footer={
        <>
          <button className="button" type="button" onClick={props.onCancel}>
            {t.common.cancel}
          </button>
          <button className="button button--primary" type="button" onClick={props.onConfirm}>
            {t.common.confirm}
          </button>
        </>
      }
    >
      {/*
        说明文字 → 输入框 → 常用标签：统一用 .stack 的 10px 节奏。
        此前是裸的 <p className="page-sub"> + <input>：page-sub 的 margin 为 0，
        说明文字的下沿直接贴着输入框上边框，聚焦光环再往外扩 3px，把最后一行
        压掉一截（截图里「（最多 64 字符）」被框线穿过）。
      */}
      <div className="stack">
        <p className="page-sub">{t.canvas.link.labelHint}</p>
        <input
          value={props.value}
          autoFocus
          maxLength={64}
          placeholder={t.canvas.link.labelPlaceholder}
          onChange={(event) => props.onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') props.onConfirm()
          }}
        />
        <div className="chips">
          {LINK_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className="chip"
              data-active={props.value === preset}
              onClick={() => props.onChange(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
      </div>
    </Modal>
  )
}

/** 手动连线的常用关系标签：与 MCP 侧 link_canvas_nodes 的示例保持同一套词。 */
const LINK_PRESETS = ['same-source', 'references', 'same-topic', 'same-project']

function useLocalImage(fileName: string | null): HTMLImageElement | null {
  const [image, setImage] = useState<HTMLImageElement | null>(null)
  useEffect(() => {
    if (!fileName) {
      setImage(null)
      return
    }
    const element = new window.Image()
    element.src = api.records.mediaUrl(fileName)
    element.onload = () => setImage(element)
    element.onerror = () => setImage(null)
    return () => {
      element.onload = null
      element.onerror = null
    }
  }, [fileName])
  return image
}

/**
 * 远程封面（https，已过 `recordCoverURL` 校验）：加载成功才交给 Konva 绘制，
 * 失败/离线自然回落平台占位，不影响卡片其它内容。
 *
 * 不设 crossOrigin：i.ytimg.com 等 CDN 不保证给 CORS 头，设了反而会被拒；
 * 画布只把这张图画到屏幕上，不做 toDataURL（画廊缩略图是 DOM 渲染）。
 */
function useRemoteImage(url: string | null): HTMLImageElement | null {
  const [image, setImage] = useState<HTMLImageElement | null>(null)
  useEffect(() => {
    if (!url) {
      setImage(null)
      return
    }
    const element = new window.Image()
    element.src = url
    element.onload = () => setImage(element)
    element.onerror = () => setImage(null)
    return () => {
      element.onload = null
      element.onerror = null
    }
  }, [url])
  return image
}
