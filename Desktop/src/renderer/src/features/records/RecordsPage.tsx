import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  JourneyCard,
  JourneyDetail,
  RecordCarrier,
  RecordDraft,
  RecordItem,
  RecordTag
} from '@shared/contracts'
import { coalesce } from '@shared/coalesce'
import { canOpenInBrowser } from '@shared/browser-url'
import { api } from '../../shared/api'
import { useAppStore } from '../../app/store'
import { SearchIcon } from '../../shared/icons'
import { Modal } from '../../shared/Modal'
import { parseLink } from '@shared/link-parser'
import { useI18n } from '../../i18n'
import { useBrowserStore } from '../browser/browser-store'
import { confirmAction } from '../../shared/ConfirmDialog'
import { LinkPlayer } from './preview/LinkPlayer'
import { RecordTilePreview } from './preview/RecordTilePreview'
import { detectPlatform } from './preview/platform'
import { buildPreview, formatCount, recordDisplayTitle, type RecordPreview } from './preview/preview-model'
import { JourneyTile } from './JourneyTile'
import { JourneyDetailView } from './JourneyDetail'
import { createJourneyDetailLoader } from './journey-evidence-view'
import {
  createInspectorForm,
  editField,
  editTags,
  markInspectorFieldsSaved,
  mergeInspectorItem,
  snapshotInspector,
  type InspectorForm
} from './inspector-state'

const CARRIERS: (RecordCarrier | null)[] = [null, 'link', 'image', 'video', 'text']

/**
 * 内容类型筛选里多出的一档：`'journey'` 表示只看 Agent Journey。
 * Journey **不写进 `records` 表**——它是独立领域，只在展示层与 Record 并列。
 */
type ContentFilter = RecordCarrier | 'journey'

const MASONRY_ROW = 8
const MASONRY_GAP = 18

/**
 * 瀑布流单元：把卡片真实高度换算成 grid 跨行数，下一张卡会自动落进
 * 当前最短的列。CSS 多列（column-count）按列高平衡，卡片数不能被列数
 * 整除时整列会留大片空白——这里用网格跨行替代，保留无缺口排布。
 */
function MasonryItem(props: { children: ReactNode }) {
  const wrapperRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const wrapper = wrapperRef.current
    const card = wrapper?.firstElementChild
    if (!wrapper || !card) return
    const update = () => {
      const height = card.getBoundingClientRect().height
      wrapper.style.gridRowEnd = `span ${Math.max(1, Math.ceil((height + MASONRY_GAP) / MASONRY_ROW))}`
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(card)
    return () => observer.disconnect()
  }, [])
  return (
    <div ref={wrapperRef} className="masonry-item">
      {props.children}
    </div>
  )
}

/**
 * Records：四种载体、标签多对多、搜索与载体筛选。
 *
 * 视觉上是一间「个人资料图书馆」：内容以收藏网格呈现，图片/封面是主角，
 * 文字以正文摘录为主角；选中后的详情与编辑收在右侧上下文栏。图片走
 * `bpmedia://` 协议显示，renderer 从头到尾拿不到真实路径。
 */
export function RecordsPage() {
  const { t, formatDate, formatNumber } = useI18n()
  /** 浏览器浮窗：链接记录的「在 BrewPhase 中打开」走这个入口。 */
  const openBrowser = useBrowserStore((store) => store.open)
  const [items, setItems] = useState<RecordItem[]>([])
  const [journeys, setJourneys] = useState<JourneyCard[]>([])
  const [tags, setTags] = useState<RecordTag[]>([])
  const [search, setSearch] = useState('')
  const [carrier, setCarrier] = useState<ContentFilter | null>(null)
  const [tagId, setTagId] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState<'text' | 'link' | null>(null)

  /** 详情浮层按需出现：点卡片打开，✕ 关闭；不再常驻右侧挤压内容区。 */
  const [panelOpen, setPanelOpen] = useState(false)
  /**
   * 跨页跳转 pinned 的记录：目标可能在当前搜索/筛选之外、甚至不在最近 100 条里。
   * 用 `api.records.get(id)` 取完整详情，与列表数据解耦；删除则给提示。
   */
  const [pinnedRecord, setPinnedRecord] = useState<RecordItem | null>(null)
  const selected = items.find((item) => item.id === selectedId) ?? pinnedRecord

  /** Journey 详情：独立取数（不塞进 RecordItem 列表，两者类型不同）。 */
  const [selectedJourneyId, setSelectedJourneyId] = useState<string | null>(null)
  const [journeyDetail, setJourneyDetail] = useState<JourneyDetail | null>(null)
  const selectedJourney =
    journeys.find((item) => item.id === selectedJourneyId) ?? journeyDetail?.journey ?? null
  const previewCopy = useMemo(
    () => ({ webPlatform: t.records.platform.web, socialPost: t.records.preview.socialPost }),
    [t]
  )

  // 画布双击节点跳转过来：按 ID 直接取记录详情（不依赖列表数据），然后清掉待办。
  // consume 放在 fetch 成功之后：StrictMode 下 effect 会双跑，先消费会取消第一次
  // 的取数且第二次拿不到待办 ID——跳转就静默丢失了。
  const openRecordId = useAppStore((state) => state.openRecordId)
  const consumeOpenRecord = useAppStore((state) => state.consumeOpenRecord)
  useEffect(() => {
    if (!openRecordId) return
    const id = openRecordId
    let alive = true
    api.records
      .get(id)
      .then((record) => {
        if (!alive) return
        consumeOpenRecord()
        if (!record) {
          setError(t.records.errors.recordDeleted)
          return
        }
        setPinnedRecord(record)
        setSelectedId(id)
        setPanelOpen(true)
      })
      .catch((cause: Error) => {
        if (alive) {
          consumeOpenRecord()
          setError(t.records.errors.openFailed(cause.message))
        }
      })
    return () => {
      alive = false
    }
  }, [openRecordId, consumeOpenRecord])

  // 列表刷新后 pinned 记录若已回到列表中，解除 pinned（数据以列表为准）。
  useEffect(() => {
    if (pinnedRecord && items.some((item) => item.id === pinnedRecord.id)) {
      setPinnedRecord(null)
    }
  }, [items, pinnedRecord])

  // 顶栏「快速添加 → 写一段文字 / 收藏一个链接」：只开本页已有的浮窗。
  const setModule = useAppStore((state) => state.setModule)
  const pendingCreate = useAppStore((state) => state.pendingCreate)
  const consumeCreate = useAppStore((state) => state.consumeCreate)
  useEffect(() => {
    if (!pendingCreate) return
    const kind = consumeCreate()
    if (kind === 'text' || kind === 'link') setCreating(kind)
  }, [pendingCreate, consumeCreate])

  /**
   * 媒体版本：只用来给 `bpmedia://` 加 `?v=`。
   *
   * 同步的顺序是「先写记录、再分块传文件」，记录先出现在列表里时图片还是
   * 破图；等 finalize 完，如果 URL 没变，浏览器会沿用上一次失败的结果，
   * 图片就一直不显示，直到切页或重启。版本号 +1 强制重新请求。
   */
  const [mediaVersion, setMediaVersion] = useState(0)
  const mediaUrl = useCallback(
    (name: string) => api.records.mediaUrl(name, mediaVersion),
    [mediaVersion]
  )

  /** 并发刷新保护：同步事件与元数据事件可能同时到，只认最后一次请求的结果。 */
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      // `carrier` 可能是 'journey'——那是**内容类型**筛选，不是 Record 载体，
      // 传给 records.list 会得到空列表，所以只在非 journey 时才作为载体传。
      const recordCarrier = carrier === 'journey' ? null : carrier
      const [nextItems, nextTags, nextJourneys] = await Promise.all([
        api.records.list({ search, carrier: recordCarrier, tagId, limit: 100, offset: 0 }),
        api.records.listTags(),
        // Journey 与 Record 是两个领域，各自取数，在展示层并列。
        api.agentJourneys.list({ search, limit: 100, offset: 0 })
      ])
      if (seq !== loadSeq.current) return
      setItems(nextItems)
      setTags(nextTags)
      setJourneys(nextJourneys.journeys)
      // 选中的记录被手机删掉（或不再匹配当前筛选）时，退回列表第一条；
      // 列表为空则清空选中，不让详情栏继续显示已经不存在的记录。
      setSelectedId((current) => (nextItems.some((item) => item.id === current) ? current : null))
      setSelectedJourneyId((current) =>
        nextJourneys.journeys.some((item) => item.id === current) ? current : null
      )
    } catch (cause) {
      if (seq === loadSeq.current) setError((cause as Error).message)
    }
  }, [search, carrier, tagId])

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 180)
    return () => window.clearTimeout(timer)
  }, [load])

  /**
   * 手机同步写库 → 当前页面自动刷新（不需要切页或手动点）。
   *
   * 触发点已经在服务端接好：`POST /api/sync/apply` 事务提交后、以及
   * `POST /api/sync/media/finalize` 落盘后都会广播 `sync:changed`。
   * 一次同步会来多条，用 `coalesce` 合并成一轮查询，媒体版本跟着走一格。
   */
  useEffect(() => {
    const refresh = coalesce(() => {
      setMediaVersion((current) => current + 1)
      void load()
    }, 150)
    const off = api.sync.onChanged(refresh.run)
    return () => {
      // 先取消待执行的那一次，再解绑：卸载后不会再触发查询。
      refresh.cancel()
      off()
    }
  }, [load])

  // 后台元数据补全完成（成功/失败）后自动刷新：不需要用户切页才看到结果
  useEffect(() => api.records.onMetadataUpdated(() => void load()), [load])

  // Esc 关闭详情浮层：与右上角 ✕ 同一语义。
  // 播放器放大时 Esc 归播放器（退出放大，不销毁播放器），所以这一层必须让位——
  // 两个监听都挂在 window 上，注册顺序决定谁先跑，只能显式判断。
  // 新建浮窗打开时 Esc 归浮窗，详情侧栏保持不动。
  // 浏览器浮窗在最上层：它开着的时候 Esc 归它，否则会「关掉底下的详情、
  // 却把浏览器留在屏幕上」。
  useEffect(() => {
    if (!panelOpen || creating) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('.link-player--zoomed')) return
      if (document.querySelector('.browser-panel')) return
      setPanelOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [panelOpen, creating])

  // MCP / 其他主进程写入后的领域通知：页面没有发起请求，收到事件再取一次
  useEffect(
    () =>
      api.app.onChanged((domain) => {
        // Journey 是独立领域：MCP 写入、笔记、关系都会广播 'agentJourneys'。
        if (domain === 'records' || domain === 'agentJourneys') void load()
      }),
    [load]
  )

  /**
   * Journey 详情单独取：列表数据里没有 events/edges/notes/links 全量。
   *
   * R6-P5.1 §四.3：打开中的详情也要随 `agentJourneys` 领域更新刷新——
   * MCP 写事件 / 笔记 / 证据落库后，详情（events 全量）会跟着变新。
   * 序号守卫与卸载保护在 `createJourneyDetailLoader`（纯函数，可单测）：
   * **快速切换 Journey 时旧请求不覆盖新详情**。
   */
  const detailLoaderRef = useRef<ReturnType<typeof createJourneyDetailLoader> | null>(null)
  useEffect(() => {
    const loader = createJourneyDetailLoader({
      fetchDetail: (id) => api.agentJourneys.get(id),
      onChange: setJourneyDetail
    })
    detailLoaderRef.current = loader
    loader.open(selectedJourneyId)
    const off = api.app.onChanged((domain) => {
      if (domain === 'agentJourneys') loader.refresh()
    })
    return () => {
      off()
      loader.dispose()
      detailLoaderRef.current = null
    }
  }, [selectedJourneyId])

  const tagName = useMemo(() => new Map(tags.map((tag) => [tag.id, tag.name])), [tags])

  // 详情区与播放器共用同一份预览视图：列表看到的和详情看到的永远一致。
  const selectedPreview = useMemo(
    () => (selected ? buildPreview(selected, mediaUrl, previewCopy) : null),
    [selected, mediaUrl, previewCopy]
  )

  return (
    <div className="page">
      <header className="page-header">
        <div className="page-header__titles">
          <button type="button" className="back-link" onClick={() => setModule('studio')}>
            <span aria-hidden="true">←</span> {t.studio.back}
          </button>
          <h1 className="page-title">{t.records.title}</h1>
          <p className="page-sub">
            {t.records.subtitle} · {t.records.count(formatNumber(items.length))}
          </p>
        </div>
        <div className="page-header__actions">
          <div className="search">
            <SearchIcon size={15} />
            <input
              placeholder={t.records.searchPlaceholder}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <button className="button button--ghost" onClick={() => setCreating('text')}>
            {t.records.newText}
          </button>
          <button className="button button--primary" onClick={() => setCreating('link')}>
            {t.records.newLink}
          </button>
          <button
            className="button button--ghost"
            onClick={async () => {
              try {
                const imported = await api.records.importImage()
                if (!imported) return
                const created = await api.records.create({
                  carrier: 'image',
                  title: t.records.importedImageTitle,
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
                await load()
                setSelectedId(created.id)
                setPanelOpen(true)
              } catch (cause) {
                setError((cause as Error).message)
              }
            }}
          >
            {t.records.importImage}
          </button>
        </div>
      </header>

      <div className="page-body">
        <div className="record-layout">
          <section className="record-grid-wrap">
            <div className="record-toolbar">
              <div className="chips">
                {CARRIERS.map((item) => (
                  <button
                    key={item ?? 'all'}
                    className="chip"
                    data-active={carrier === item}
                    onClick={() => setCarrier(item)}
                  >
                    {item ? t.records.carrier[item] : t.common.all}
                  </button>
                ))}
                {/*
                  * Agent Journey 是**独立内容类型**，不是第五种载体：
                  * 它不写 `records` 表，只在展示层与 Record 并列。
                  * 单独一档，点它只看 Journey。
                  */}
                <button
                  type="button"
                  className="chip chip--journey"
                  data-active={carrier === 'journey'}
                  onClick={() => setCarrier(carrier === 'journey' ? null : 'journey')}
                >
                  {t.records.journey.chip}
                </button>
              </div>
              <select
                value={tagId ?? ''}
                onChange={(event) => setTagId(event.target.value || null)}
                style={{ width: 160 }}
              >
                <option value="">{t.records.allTags}</option>
                {tags.map((tag) => (
                  <option key={tag.id} value={tag.id}>
                    {tag.name}
                  </option>
                ))}
              </select>
              {error && <span className="error">{error}</span>}
            </div>

            {(() => {
              // 筛选决定展示哪一类内容：'journey' 只看 Journey，其余看 Record。
              const showJourneys = carrier === 'journey' || carrier === null
              const showRecords = carrier !== 'journey'
              const visibleRecords = showRecords ? items : []
              const visibleJourneys = showJourneys ? journeys : []
              if (visibleRecords.length === 0 && visibleJourneys.length === 0) {
                return (
                  <div className="empty">
                    {carrier === 'journey' ? t.records.journey.empty : t.records.empty}
                  </div>
                )
              }
              return (
                <div className="record-masonry">
                  {visibleJourneys.map((journey) => (
                    <MasonryItem key={journey.id}>
                      <JourneyTile
                        journey={journey}
                        active={journey.id === selectedJourney?.id}
                        onClick={() => {
                          setSelectedJourneyId(journey.id)
                          setSelectedId(null)
                          setPanelOpen(true)
                        }}
                      />
                    </MasonryItem>
                  ))}
                  {visibleRecords.map((item) => (
                    <MasonryItem key={item.id}>
                      <RecordTile
                        item={item}
                        mediaUrl={mediaUrl}
                        active={item.id === selected?.id}
                        tagNames={item.tagIds
                          .slice(0, 2)
                          .map((id) => tagName.get(id))
                          .filter((name): name is string => Boolean(name))}
                        onClick={() => {
                          setSelectedId(item.id)
                          setSelectedJourneyId(null)
                          setPanelOpen(true)
                        }}
                      />
                    </MasonryItem>
                  ))}
                </div>
              )
            })()}
          </section>

          {/*
            * Journey 详情与 Record 详情**互斥**：两者是不同内容类型，
            * 共用同一个浮层位，但渲染完全不同的内容。
            */}
          {/*
            * 归属检查（P5.1.1 §四）：展示中的详情必须**属于当前选中**的
            * Journey——两个对象同时存在还不够，切换间隙的旧详情在这里被挡下。
            */}
          {panelOpen &&
            selectedJourney &&
            journeyDetail &&
            journeyDetail.journey.id === selectedJourneyId && (
            <aside
              className="float-panel"
              role="dialog"
              aria-label={t.records.journey.detailAria}
            >
              <JourneyDetailView
                detail={journeyDetail}
                onChanged={() => void load()}
                onClose={() => {
                  setPanelOpen(false)
                  setSelectedJourneyId(null)
                }}
              />
            </aside>
          )}

          {panelOpen && selected && (
          <aside className="float-panel" role="dialog" aria-label={t.records.detail.ariaLabel}>
              <>
                {/* 关闭键放在面板顶层：sticky 才能在整个浮层滚动期间一直可见 */}
                <div className="row row--between float-panel__header">
                  <span className="overline" style={{ margin: 0 }}>{t.records.carrier[selected.carrier]}</span>
                  <button
                    className="button button--ghost"
                    aria-label={t.records.detail.close}
                    onClick={() => setPanelOpen(false)}
                  >
                    ✕
                  </button>
                </div>
                <div className="record-side__detail">
                  <h2 className="detail-title">{recordDisplayTitle(selected) || t.records.untitled}</h2>
                  <div className="detail-meta">
                    <span>{formatDate(selected.createdAt)}</span>
                    {(selected.sourceName || selected.metadata?.sourceName) && (
                      <span>{selected.sourceName || selected.metadata?.sourceName}</span>
                    )}
                    {(selected.authorName || selected.metadata?.authorName) && (
                      <span>{selected.authorName || selected.metadata?.authorName}</span>
                    )}
                  </div>

                  {selected.carrier === 'link' && selectedPreview && (
                    <LinkPlayer key={selected.id} preview={selectedPreview} />
                  )}

                  {selected.carrier === 'image' && selected.mediaPath && (
                    <img
                      className="detail-image"
                      src={mediaUrl(selected.mediaPath)}
                      alt={selected.title}
                    />
                  )}

                  {selected.carrier === 'link' && selected.urlString && (
                    <div className="detail-link-row">
                      <a className="detail-link" href={selected.urlString} target="_blank" rel="noreferrer">
                        {selected.urlString}
                      </a>
                      {/*
                        * 链接记录的上下文入口：交给**同一个**浏览器浮窗，不新建实例。
                        * 只在地址能过 http/https 白名单时出现——`javascript:`、`file:`
                        * 这类记录不该在界面上留一个「打开」的口子。
                        */}
                      {canOpenInBrowser(selected.urlString) && (
                        <button
                          type="button"
                          className="button button--ghost detail-link-row__open"
                          onClick={() => void openBrowser({ url: selected.urlString })}
                        >
                          {t.browser.records.openInside}
                        </button>
                      )}
                    </div>
                  )}

                  {selected.carrier !== 'link' && selected.summary && (
                    <p className="note" style={{ marginBottom: 14 }}>{selected.summary}</p>
                  )}
                  {selected.note && <div className="detail-note">{selected.note}</div>}
                </div>

                <div className="hairline" />
                <RecordInspector
                  item={selected}
                  tags={tags}
                  onChanged={load}
                  onDeleted={() => {
                    setSelectedId(null)
                    void load()
                  }}
                />
              </>
          </aside>
          )}

          {creating && (
            <Modal
              title={creating === 'text' ? t.records.newText : t.records.newLink}
              onClose={() => setCreating(null)}
              width={creating === 'link' ? 'md' : 'sm'}
            >
              <NewRecordForm
                carrier={creating}
                tags={tags}
                hideTitle
                onCancel={() => setCreating(null)}
                onSubmit={async (draft) => {
                  const created = await api.records.create(draft)
                  setCreating(null)
                  await load()
                  setSelectedId(created.id)
                  setPanelOpen(true)
                  // 元数据补全不阻塞保存：先让记录落到列表，再后台抓取并刷新。
                  if (draft.carrier === 'link' && draft.urlString.trim()) {
                    void api.records
                      .resolveMetadata(created.id)
                      .then(() => load())
                      .catch(() => undefined)
                  }
                }}
              />
            </Modal>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * 收藏网格里的一块内容：媒体区按平台差异化渲染（GitHub 像 GitHub、
 * 视频像视频、X 像 X），标题/标签/时间保持既有排版。
 */
function RecordTile(props: {
  item: RecordItem
  mediaUrl: (name: string) => string
  active: boolean
  tagNames: string[]
  onClick: () => void
}) {
  const { item } = props
  const { t, formatDate } = useI18n()
  const platform = useMemo(() => detectPlatform(item, t.records.platform.web), [item, t])
  // 平台标签：链接用平台识别，本地媒体与文字用载体名——本地内容不该显示「网页」。
  const metaLabel = item.carrier === 'link' ? platform.label : t.records.carrier[item.carrier]
  const previewTitle = useMemo(() => {
    // 用户标题 → 本地派生标题 → GitHub 仓库身份 → 摘要首行 → 载体名
    const composed = recordDisplayTitle(item)
    if (composed) return composed
    const identity = item.platformContentID ?? item.metadata?.contentId ?? null
    if (platform.platform === 'github' && identity) return identity
    return t.records.carrier[item.carrier]
  }, [platform, item, t])
  // 视频平台把频道/UP 主带进元信息行（§顺手检查 2）。
  const metaAuthor =
    (platform.platform === 'youtube' || platform.platform === 'bilibili') && item.authorName
      ? item.authorName
      : null

  return (
    <button
      className="record-tile"
      data-active={props.active}
      data-platform={platform.platform}
      onClick={props.onClick}
      aria-label={previewTitle || t.records.carrier[item.carrier]}
    >
      {/* 媒体区统一 16:9（本地图片 cover 裁切）；文字内容型预览随内容自然生长 */}
      <span
        className={`record-tile__media${
          item.carrier === 'text'
            ? ' record-tile__media--text'
            : item.carrier === 'image'
              ? ''
              : ' record-tile__media--platform'
        }`}
      >
        <RecordTilePreview item={item} mediaUrl={props.mediaUrl} />
      </span>
      <span className="record-tile__body">
        <span className="record-tile__title">{previewTitle || t.records.carrier[item.carrier]}</span>
        <span className="record-tile__meta">
          <span data-platform-label={platform.platform}>{metaLabel}</span>
          {metaAuthor && <span>{metaAuthor}</span>}
          <span>{formatDate(item.createdAt)}</span>
          {props.tagNames.map((name) => (
            <span key={name} className="tag">
              {name}
            </span>
          ))}
        </span>
      </span>
    </button>
  )
}

/** 表单里的本地识别状态行：已识别什么平台、内容 ID 是否取到。 */
function ParsedLinkStatus(props: { parsed: ReturnType<typeof parseLink> | null }) {
  const { t } = useI18n()
  const { parsed } = props
  if (!parsed) return null
  if (!parsed.valid) {
    return <span className="field-hint field-hint--error">{t.records.link.invalid}</span>
  }
  const detail = parsed.shortLink
    ? t.records.link.short
    : parsed.contentId
      ? t.records.link.contentId
      : t.records.link.tryPreview
  return (
    <span className="field-hint">
      <span className="field-hint__ok">{t.records.link.recognized(t.records.provider[parsed.provider])}</span>
      <span> · {detail}</span>
    </span>
  )
}

function NewRecordForm(props: {
  carrier: 'text' | 'link'
  /** 放进浮窗时标题由浮窗提供。 */
  hideTitle?: boolean
  tags: RecordTag[]
  onCancel: () => void
  onSubmit: (draft: RecordDraft) => Promise<void>
}) {
  const { t } = useI18n()
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [url, setUrl] = useState('')
  const [tagIds, setTagIds] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 纯本地解析（不发网络请求）：输入过程中实时显示平台识别结果。
  const parsed = useMemo(
    () => (props.carrier === 'link' && url.trim() ? parseLink(url) : null),
    [props.carrier, url]
  )

  return (
    <form
      className="stack"
      onSubmit={async (event) => {
        event.preventDefault()
        setBusy(true)
        setError(null)
        try {
          if (props.carrier === 'link' && url.trim() && parsed && !parsed.valid) {
            setError(t.records.form.invalidUrlNotSaved)
            setBusy(false)
            return
          }
          await props.onSubmit({
            carrier: props.carrier,
            title: title.trim(),
            note: props.carrier === 'text' ? body : '',
            urlString: url.trim(),
            canonicalURL: parsed?.canonicalUrl || null,
            platformContentID: parsed?.contentId ?? null,
            provider: parsed?.provider ?? 'generic',
            sourceName: '',
            authorName: '',
            summary: '',
            mediaPath: null,
            previewPath: null,
            tagIds
          })
        } catch (cause) {
          setError((cause as Error).message)
          setBusy(false)
        }
      }}
    >
      {!props.hideTitle && (
        <span className="overline" style={{ margin: 0 }}>
          {props.carrier === 'text' ? t.records.newText : t.records.newLink}
        </span>
      )}
      <div className="field">
        <label>{t.records.form.title}</label>
        <input value={title} onChange={(event) => setTitle(event.target.value)} />
      </div>
      {props.carrier === 'link' ? (
        <div className="field">
          <label>{t.records.form.url}</label>
          <input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://" />
          <ParsedLinkStatus parsed={parsed} />
        </div>
      ) : (
        <div className="field">
          <label>{t.records.form.body}</label>
          <textarea value={body} onChange={(event) => setBody(event.target.value)} />
        </div>
      )}
      <div className="chips">
        {props.tags.map((tag) => (
          <button
            key={tag.id}
            type="button"
            className="chip"
            data-active={tagIds.includes(tag.id)}
            onClick={() =>
              setTagIds((current) =>
                current.includes(tag.id) ? current.filter((id) => id !== tag.id) : [...current, tag.id]
              )
            }
          >
            {tag.name}
          </button>
        ))}
      </div>
      {error && <div className="error">{error}</div>}
      <div className="dialog-actions">
        <button className="button" type="button" onClick={props.onCancel}>
          {t.common.cancel}
        </button>
        <button
          className="button button--primary"
          type="submit"
          disabled={busy || (props.carrier === 'link' && url.trim() !== '' && parsed != null && !parsed.valid)}
        >
          {busy ? t.common.saving : t.common.save}
        </button>
      </div>
    </form>
  )
}

/** 详情侧栏的「预览信息」：与卡片共用 buildPreview 的结果，不另造一套取值。 */
function PreviewInfo(props: { preview: RecordPreview }) {
  const { t } = useI18n()
  const { preview } = props
  // 缩略图加载失败（http 升级后站点不支持 https 等）时隐藏，不显示破图。
  const [thumbFailed, setThumbFailed] = useState(false)
  const stats: string[] = []
  if (preview.language) stats.push(preview.language)
  if (preview.stars != null) stats.push(`★ ${formatCount(preview.stars)}`)
  if (preview.forks != null) stats.push(`⑂ ${formatCount(preview.forks)}`)
  const identity =
    preview.platform.platform === 'github' ? preview.repositoryName : preview.videoId
  const hasContent = Boolean(
    identity || stats.length > 0 || preview.description || preview.remoteImage
  )
  if (!hasContent) return null

  return (
    <div className="preview-info">
      <div className="row row--between">
        <span className="overline" style={{ margin: 0 }}>
          {t.records.preview.title}
        </span>
        <span className="preview-info__chip" data-platform={preview.platform.platform}>
          {preview.platform.label}
        </span>
      </div>
      {identity && (
        <InfoRow
          label={preview.platform.platform === 'github' ? t.records.preview.repository : t.records.preview.content}
          value={identity}
          mono
        />
      )}
      {stats.length > 0 && <InfoRow label={t.records.preview.stats} value={stats.join(' · ')} />}
      {preview.description && <p className="preview-info__desc">{preview.description}</p>}
      {preview.remoteImage && !thumbFailed && (
        <img
          className="preview-info__thumb"
          src={preview.remoteImage}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setThumbFailed(true)}
        />
      )}
    </div>
  )
}

function InfoRow(props: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="preview-info__row">
      <span className="preview-info__label">{props.label}</span>
      <span className={props.mono ? 'preview-info__value mono' : 'preview-info__value'}>{props.value}</span>
    </div>
  )
}

function RecordInspector(props: {
  item: RecordItem
  tags: RecordTag[]
  onChanged: () => Promise<void>
  onDeleted: () => void
}) {
  const { t, formatDate } = useI18n()
  const { item } = props
  // 编辑态带 dirty 标记：异步元数据补全后列表会重载，只有**用户没改过**的
  // 字段才跟随 item 同步（见 inspector-state.ts）。
  const [form, setForm] = useState<InspectorForm>(() => createInspectorForm(item))
  const [newTag, setNewTag] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setForm((current) => mergeInspectorItem(current, item))
  }, [item])

  const { title, note, urlString, tagIds } = form
  const setTitle = (value: string) => setForm((current) => editField(current, 'title', value))
  const setNote = (value: string) => setForm((current) => editField(current, 'note', value))
  const setUrlString = (value: string) => setForm((current) => editField(current, 'urlString', value))
  const setTagIds = (updater: string[] | ((current: string[]) => string[])) =>
    setForm((current) => editTags(current, typeof updater === 'function' ? updater(current.tagIds) : updater))

  const urlChanged = urlString.trim() !== item.urlString.trim()
  const parsedUrl = useMemo(() => (urlChanged && urlString.trim() ? parseLink(urlString) : null), [urlChanged, urlString])
  // 与卡片用同一个组装结果，保证「列表看到的」和「详情看到的」永远一致
  const preview = useMemo(
    () =>
      buildPreview(item, api.records.mediaUrl, {
        webPlatform: t.records.platform.web,
        socialPost: t.records.preview.socialPost
      }),
    [item, t]
  )

  async function refreshPreview(force: boolean): Promise<void> {
    setRefreshing(true)
    try {
      await api.records.resolveMetadata(item.id, force)
      await props.onChanged()
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <div className="stack">
      <span className="overline" style={{ margin: 0 }}>
        {t.records.inspector.title}
      </span>
      {item.carrier === 'link' && (
        <div className="field">
          <label>{t.records.form.url}</label>
          <input value={urlString} onChange={(event) => setUrlString(event.target.value)} placeholder="https://" />
          {urlChanged && <ParsedLinkStatus parsed={parsedUrl} />}
        </div>
      )}
      {item.carrier === 'link' && (
        <div className="row row--between">
          <span className="note" style={{ margin: 0 }}>
            {item.metadataStatus === 'pending'
              ? t.records.metadata.pending
              : item.metadataStatus === 'ok' || item.metadataStatus === 'resolved'
                ? t.records.metadata.ok
                : item.metadataStatus === 'partial'
                  ? t.records.metadata.partial
                  : t.records.metadata.unavailable}
          </span>
          <button
            className="button button--ghost"
            type="button"
            disabled={refreshing}
            onClick={() => void refreshPreview(true)}
          >
            {refreshing
              ? t.records.metadata.fetching
              : item.metadataStatus === 'failed' || item.metadataStatus === 'idle'
                ? t.records.metadata.fetch
                : t.records.metadata.refresh}
          </button>
        </div>
      )}
      {item.carrier === 'link' && <PreviewInfo preview={preview} />}
      <div className="field">
        <label>{t.records.form.title}</label>
        <input
          value={title}
          placeholder={item.metadata?.title ?? ''}
          onChange={(event) => setTitle(event.target.value)}
        />
        {!title.trim() && item.metadata?.title && (
          <span className="field-hint">{t.records.inspector.titleHint}</span>
        )}
      </div>
      <div className="field">
        <label>{t.records.inspector.note}</label>
        <textarea
        className="detail-note-input"
        value={note}
        onChange={(event) => setNote(event.target.value)}
      />
      </div>
      <div className="field">
        <label>{t.records.inspector.tags}</label>
        <div className="chips">
          {props.tags.map((tag) => (
            <button
              key={tag.id}
              type="button"
              className="chip"
              data-active={tagIds.includes(tag.id)}
              onClick={() =>
                setTagIds((current) =>
                  current.includes(tag.id) ? current.filter((id) => id !== tag.id) : [...current, tag.id]
                )
              }
            >
              {tag.name}
            </button>
          ))}
        </div>
      </div>
      <div className="row">
        <input placeholder={t.records.inspector.newTag} value={newTag} onChange={(event) => setNewTag(event.target.value)} />
        <button
          className="button"
          type="button"
          onClick={async () => {
            if (!newTag.trim()) return
            const created = await api.records.createTag(newTag.trim())
            setTagIds((current) => [...new Set([...current, created.id])])
            setNewTag('')
            await props.onChanged()
          }}
        >
          {t.records.inspector.addTag}
        </button>
      </div>

      {error && <div className="error">{error}</div>}

      <div className="row">
        <button
          className="button button--primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            setError(null)
            try {
              const nextProvider = parsedUrl?.provider ?? item.provider
              // 提交快照：保存成功后只清除「这次提交且之后没再改」的字段 dirty，
              // 请求期间用户又敲进去的内容不会被当成已保存（第五轮 §一）。
              const submitted = snapshotInspector(form)
              await api.records.update(item.id, {
                carrier: item.carrier,
                // 没改过的字段回传记录原值：自动抓到的标题/摘要绝不能被
                // 「随手保存一下」升级成用户数据，否则同步指纹会被污染
                // （Phase 3.1）。
                title: form.titleDirty ? title.trim() : item.title,
                note: form.noteDirty ? note : item.note,
                urlString: urlChanged ? urlString.trim() : item.urlString,
                canonicalURL: urlChanged ? parsedUrl?.canonicalUrl ?? null : item.canonicalURL,
                platformContentID: urlChanged ? parsedUrl?.contentId ?? null : item.platformContentID,
                provider: nextProvider,
                sourceName: item.sourceName,
                authorName: item.authorName,
                summary: item.summary,
                mediaPath: item.mediaPath,
                previewPath: item.previewPath,
                tagIds
              })
              setForm((current) => markInspectorFieldsSaved(current, submitted))
              await props.onChanged()
              // URL 变了：旧元数据已在保存时清空，后台重新识别并补全。
              if (urlChanged && urlString.trim()) {
                void api.records.resolveMetadata(item.id, true).then(() => props.onChanged()).catch(() => undefined)
              }
            } catch (cause) {
              setError((cause as Error).message)
            } finally {
              setBusy(false)
            }
          }}
        >
          {busy ? t.common.saving : t.records.inspector.saveChanges}
        </button>
        <button
          className="button button--danger"
          onClick={async () => {
            const confirmed = await confirmAction({
              title: t.records.inspector.deleteTitle,
              description: t.records.inspector.deleteBody,
              confirmLabel: t.common.delete,
              cancelLabel: t.common.cancel,
              tone: 'danger'
            })
            if (!confirmed) return
            await api.records.remove(item.id)
            props.onDeleted()
          }}
        >
          {t.common.delete}
        </button>
      </div>

      <div className="hairline" />
      <span className="overline">{t.records.inspector.info}</span>
      <div className="note">
        {t.records.inspector.carrierLine(t.records.carrier[item.carrier])}
        <br />
        {t.records.inspector.createdLine(formatDate(item.createdAt))}
        <br />
        {t.records.inspector.updatedLine(formatDate(item.updatedAt))}
        {item.mediaPath && (
          <>
            <br />
            {t.records.inspector.fileLine(item.mediaPath)}
          </>
        )}
      </div>
    </div>
  )
}
