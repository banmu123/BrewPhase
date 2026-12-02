import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  Bean,
  BeanDraft,
  Brew,
  BrewDraft,
  CoffeeLog,
  CoffeeLogDraft,
  PhaseRule,
  Tasting
} from '@shared/contracts'
import { COFFEE_DRINK_TYPES } from '@shared/contracts'
import { dayAfterRoast, defaultRuleFor, phaseFor } from '@shared/domain/phase'
import { api, ratioText, toDateInput, toEpoch } from '../../shared/api'
import { Modal } from '../../shared/Modal'
import { confirmAction } from '../../shared/ConfirmDialog'
import { useAppStore } from '../../app/store'
import { useI18n } from '../../i18n'

type CoffeeTab = 'all' | 'beans' | 'logs'

type CoffeeEntry =
  | { kind: 'bean'; bean: Bean; at: number }
  | { kind: 'log'; log: CoffeeLog; at: number }

/**
 * Coffee：豆子 → 冲煮 → 品鉴，三段同屏。
 *
 * 库存与阶段都不是界面自己算的：扣减/回补在主进程的 repository（复用
 * `inventory.ts` 的纯函数），阶段由 `phase.ts` 从烘焙日派生。界面只负责显示
 * 与提交，避免出现「界面算一套、落库算另一套」。
 */
export function CoffeePage() {
  const { t, formatDate, formatNumber } = useI18n()
  const [beans, setBeans] = useState<Bean[]>([])
  const [logs, setLogs] = useState<CoffeeLog[]>([])
  const [rules, setRules] = useState<PhaseRule[]>([])
  const [tab, setTab] = useState<CoffeeTab>('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedLogId, setSelectedLogId] = useState<string | null>(null)
  const [brews, setBrews] = useState<Brew[]>([])
  const [tastings, setTastings] = useState<Tasting[]>([])
  const [error, setError] = useState<string | null>(null)
  const [creatingBean, setCreatingBean] = useState(false)
  const [loggingBrew, setLoggingBrew] = useState(false)
  const [editingBean, setEditingBean] = useState(false)
  const [creatingLog, setCreatingLog] = useState(false)
  const [editingLog, setEditingLog] = useState(false)

  /** 详情浮层按需出现：豆子与品饮记录共用同一个位置，互斥。 */
  const [panelOpen, setPanelOpen] = useState(false)
  const [logPanelOpen, setLogPanelOpen] = useState(false)
  const selected = beans.find((bean) => bean.id === selectedId) ?? null
  const selectedLog = logs.find((log) => log.id === selectedLogId) ?? null

  // 顶栏「快速添加 → 新增一包豆」：只消费待办，表单仍是本页那一个 Modal。
  const setModule = useAppStore((state) => state.setModule)
  const pendingCreate = useAppStore((state) => state.pendingCreate)
  const consumeCreate = useAppStore((state) => state.consumeCreate)
  useEffect(() => {
    if (!pendingCreate) return
    if (consumeCreate() === 'bean') {
      setCreatingBean(true)
      setPanelOpen(false)
    }
  }, [pendingCreate, consumeCreate])

  const loadCoffee = useCallback(async () => {
    try {
      const [nextBeans, nextRules, nextLogs] = await Promise.all([
        api.coffee.listBeans(),
        api.coffee.listPhaseRules(),
        api.coffee.listCoffeeLogs()
      ])
      setBeans(nextBeans)
      setRules(nextRules)
      setLogs(nextLogs)
      setSelectedId((current) => (nextBeans.some((bean) => bean.id === current) ? current : null))
      setSelectedLogId((current) => (nextLogs.some((log) => log.id === current) ? current : null))
    } catch (cause) {
      setError((cause as Error).message)
    }
  }, [])

  useEffect(() => {
    void loadCoffee()
  }, [loadCoffee])

  // 撤销配对并清空（含咖啡数据）后，主进程会广播 sync:changed：
  // 打开着的咖啡页必须自己重读，不然用户会以为清空失败了。
  useEffect(() => api.sync.onChanged(() => void loadCoffee()), [loadCoffee])

  // Esc 关闭详情：与 ✕ 同一语义；有 Modal 打开时让 Modal 自己处理。
  useEffect(() => {
    if (
      (!panelOpen && !logPanelOpen) ||
      creatingBean ||
      loggingBrew ||
      editingBean ||
      creatingLog ||
      editingLog
    ) {
      return
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      setPanelOpen(false)
      setLogPanelOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [panelOpen, logPanelOpen, creatingBean, loggingBrew, editingBean, creatingLog, editingLog])

  const loadBeanDetails = useCallback(async (beanId: string) => {
    try {
      const [nextBrews, nextTastings] = await Promise.all([
        api.coffee.listBrews(beanId),
        api.coffee.listTastings(beanId)
      ])
      setBrews(nextBrews)
      setTastings(nextTastings)
    } catch (cause) {
      setError((cause as Error).message)
    }
  }, [])

  useEffect(() => {
    if (!selected) {
      setBrews([])
      setTastings([])
      return
    }
    void loadBeanDetails(selected.id)
  }, [selected?.id, loadBeanDetails])

  const rule = useMemo(() => {
    if (!selected) return null
    return rules.find((item) => item.roastLevel === selected.roastLevel) ?? defaultRuleFor(selected.roastLevel)
  }, [rules, selected])

  const day = selected ? dayAfterRoast(selected.roastDate) : null
  const phase = rule ? phaseFor(day, rule) : null

  /** 混合列表的排序键：豆子看创建时间，品饮看实际品饮时间。 */
  const entries = useMemo<CoffeeEntry[]>(() => {
    if (tab === 'beans') {
      return beans.map((bean) => ({ kind: 'bean', bean, at: bean.createdAt }))
    }
    if (tab === 'logs') {
      return logs.map((log) => ({ kind: 'log', log, at: log.tastedAt }))
    }
    return [
      ...beans.map((bean) => ({ kind: 'bean' as const, bean, at: bean.createdAt })),
      ...logs.map((log) => ({ kind: 'log' as const, log, at: log.tastedAt }))
    ].sort((a, b) => b.at - a.at)
  }, [beans, logs, tab])

  async function refreshAll(): Promise<void> {
    await loadCoffee()
    if (selected) await loadBeanDetails(selected.id)
  }

  return (
    <div className="page">
      <header className="page-header">
        <div className="page-header__titles">
          <button type="button" className="back-link" onClick={() => setModule('studio')}>
            <span aria-hidden="true">←</span> {t.studio.back}
          </button>
          <h1 className="page-title">{t.coffee.title}</h1>
          <p className="page-sub">
            {tab === 'logs' ? t.coffee.logs.summary(logs.length) : t.coffee.shelfSummary(beans.length)}
          </p>
        </div>
        <div className="page-header__actions">
          {tab === 'beans' ? (
            <button
              className="button button--primary"
              onClick={() => {
                setCreatingBean(true)
                setPanelOpen(false)
                setLogPanelOpen(false)
              }}
            >
              {t.coffee.addBean}
            </button>
          ) : (
            <button
              className="button button--primary"
              onClick={() => {
                setCreatingLog(true)
                setPanelOpen(false)
                setLogPanelOpen(false)
              }}
            >
              {t.coffee.logCup}
            </button>
          )}
        </div>
      </header>

      <div className="page-body">
        <div className="coffee-flow">
          {error && <div className="error">{error}</div>}

          <div className="chips coffee-tabs" role="tablist" aria-label={t.coffee.title}>
            {(['all', 'beans', 'logs'] as const).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                className="chip"
                data-active={tab === key}
                onClick={() => {
                  setTab(key)
                  setPanelOpen(false)
                  setLogPanelOpen(false)
                }}
              >
                {t.coffee.tabs[key]}
              </button>
            ))}
          </div>

          <section className="coffee-section">
            <span className="overline">{t.coffee.tabs[tab]}</span>

            {entries.length === 0 ? (
              <div className="empty">{tab === 'logs' ? t.coffee.logs.empty : t.coffee.empty.noBeans}</div>
            ) : (
              <div className="shelf">
                {entries.map((entry) => {
                  if (entry.kind === 'bean') {
                    const bean = entry.bean
                    const beanRule =
                      rules.find((item) => item.roastLevel === bean.roastLevel) ?? defaultRuleFor(bean.roastLevel)
                    const beanPhase = phaseFor(dayAfterRoast(bean.roastDate), beanRule)
                    return (
                      <button
                        key={`bean-${bean.id}`}
                        className="shelf-card"
                        data-active={panelOpen && bean.id === selected?.id}
                        onClick={() => {
                          setSelectedId(bean.id)
                          setSelectedLogId(null)
                          setPanelOpen(true)
                          setLogPanelOpen(false)
                          setCreatingBean(false)
                        }}
                      >
                        {tab === 'all' && <span className="coffee-card-kind">{t.coffee.logs.kindBean}</span>}
                        <span className="shelf-card__name" title={bean.name || t.coffee.unnamedBean}>
                          {bean.name || t.coffee.unnamedBean}
                        </span>
                        <span className="shelf-card__meta">{bean.roaster || t.coffee.noRoaster}</span>
                        <span className="shelf-card__stock mono">
                          {bean.remainingG.toFixed(0)} / {bean.weightG.toFixed(0)}g
                        </span>
                        <div className="stock-bar">
                          <span
                            style={{
                              width: `${Math.min(100, Math.max(0, (bean.remainingG / Math.max(1, bean.weightG)) * 100))}%`
                            }}
                          />
                        </div>
                        {beanPhase && (
                          <span className={`badge badge--${beanPhase}`}>{t.coffee.phase[beanPhase].title}</span>
                        )}
                      </button>
                    )
                  }

                  const log = entry.log
                  const drinkLabel = log.drinkType ? t.coffee.logs.drinkType[log.drinkType] : ''
                  return (
                    <button
                      key={`log-${log.id}`}
                      className="shelf-card coffee-log-card"
                      data-active={logPanelOpen && log.id === selectedLog?.id}
                      onClick={() => {
                        setSelectedLogId(log.id)
                        setSelectedId(null)
                        setLogPanelOpen(true)
                        setPanelOpen(false)
                        setCreatingLog(false)
                      }}
                    >
                      <span className="coffee-log-card__media">
                        {log.imagePath ? (
                          <img src={api.records.mediaUrl(log.imagePath)} alt="" loading="lazy" />
                        ) : (
                          <span className="coffee-log-card__placeholder">{t.coffee.logs.noPhoto}</span>
                        )}
                      </span>
                      {tab === 'all' && <span className="coffee-card-kind">{t.coffee.logs.kindLog}</span>}
                      <span className="shelf-card__name" title={log.name || t.coffee.logs.untitled}>
                        {log.name || t.coffee.logs.untitled}
                      </span>
                      <span className="shelf-card__meta">
                        {[drinkLabel, log.placeName].filter(Boolean).join(' · ') || t.coffee.logs.noDetail}
                      </span>
                      <span className="shelf-card__meta">{formatDate(log.tastedAt)}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      {panelOpen && selected && (
        <aside className="float-panel" role="dialog" aria-label={t.coffee.beanDetail}>
          <div className="row row--between float-panel__header" style={{ marginBottom: 14 }}>
            <span className="overline" style={{ margin: 0 }}>{t.coffee.beanProfile}</span>
            <button
              className="button button--ghost"
              aria-label={t.coffee.closeDetail}
              onClick={() => setPanelOpen(false)}
            >
              ✕
            </button>
          </div>

          <div className="hero">
            <h2 className="hero__name">{selected.name || t.coffee.unnamedBean}</h2>
            <div className="hero__meta">
              <span>{selected.roaster || t.coffee.noRoaster}</span>
              <span>{t.coffee.roastLevel[selected.roastLevel]}</span>
              <span>{t.coffee.roastedOn(selected.roastDate != null ? formatDate(selected.roastDate) : '—')}</span>
              {day != null && <span>{t.coffee.dayCount(day)}</span>}
              {phase && (
                <span className={`badge badge--${phase}`}>
                  {t.coffee.phase[phase].title} · {t.coffee.phase[phase].hint}
                </span>
              )}
            </div>

            <div className="hero__stock">
              <div className="row row--between">
                <span className="mono">
                  {selected.remainingG.toFixed(1)}g / {selected.weightG.toFixed(0)}g
                </span>
                <span style={{ fontSize: 10, color: 'var(--ink-faint)' }}>
                  {selected.status === 'finished' ? t.coffee.status.finished : t.coffee.status.active}
                </span>
              </div>
              <div className="stock-bar">
                <span
                  style={{
                    width: `${Math.min(100, Math.max(0, (selected.remainingG / Math.max(1, selected.weightG)) * 100))}%`
                  }}
                />
              </div>
              {rule && phase && (
                <div className="phase-track">
                  {(['resting', 'opening', 'peak', 'declining'] as const).map((item) => (
                    <div key={item} data-on={item === phase} data-phase={item} />
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="float-panel__section">
            <div className="row row--between" style={{ marginBottom: 10 }}>
              <span className="overline" style={{ margin: 0 }}>
                {t.coffee.brews(brews.length)}
              </span>
              <button className="button button--primary" onClick={() => setLoggingBrew(true)}>
                {t.coffee.logBrew}
              </button>
            </div>

            {brews.length === 0 ? (
              <div className="empty">{t.coffee.empty.noBrews}</div>
            ) : (
              brews.map((brew) => (
                <div key={brew.id} className="brew-row">
                  <span className="brew-row__date">{formatDate(brew.date)}</span>
                  <span className="mono">
                    {brew.coffeeG}g → {brew.waterG}g
                  </span>
                  <span style={{ color: 'var(--ink-soft)' }}>
                    {brew.method || t.coffee.noMethod} · {ratioText(brew.coffeeG, brew.waterG)}
                  </span>
                  <span className="mono" style={{ color: 'var(--ink-faint)' }}>
                    {formatSeconds(brew.timeSeconds)}
                  </span>
                  <button
                    className="button button--ghost"
                    title={t.coffee.deleteBrewTitle}
                    onClick={async () => {
                      await api.coffee.deleteBrew(brew.id)
                      await refreshAll()
                    }}
                  >
                    ✕
                  </button>
                </div>
              ))
            )}

            <div className="hairline" />
            <span className="overline">{t.coffee.tastings(tastings.length)}</span>
            {tastings.length === 0 ? (
              <div className="empty">{t.coffee.empty.noTastings}</div>
            ) : (
              tastings.map((tasting) => (
                <div key={tasting.id} className="brew-row" style={{ gridTemplateColumns: '76px 1fr 1fr 60px' }}>
                  <span className="brew-row__date">{formatDate(tasting.date)}</span>
                  <span>{t.coffee.dayCount(tasting.dayAfterRoast)}</span>
                  <span style={{ color: 'var(--ink-soft)' }}>
                    {tasting.flavorTags.join(' · ') || t.coffee.noFlavor}
                  </span>
                  <span className="mono">{tasting.score ? formatNumber(tasting.score) : '—'}</span>
                </div>
              ))
            )}
          </div>

          <div className="hairline" />
          <div className="row row--between">
            <span className="overline" style={{ margin: 0 }}>{t.coffee.editProfile}</span>
            <button className="button button--ghost" onClick={() => setEditingBean(true)}>
              {t.common.edit}
            </button>
          </div>

          <div className="hairline" />
          <span className="overline">{t.coffee.phaseWindow}</span>
          {rule ? (
            <>
              <div className="note">
                {t.coffee.windowNote(
                  rule.restMinDays,
                  rule.restMaxDays,
                  rule.peakStartDay,
                  rule.peakEndDay,
                  rule.declineStartDay
                )}
              </div>
              <div className="note" style={{ marginTop: 8 }}>
                {t.coffee.windowNoteHint}
              </div>
            </>
          ) : (
            <div className="empty">{t.coffee.empty.noRule}</div>
          )}

          <div className="hairline" />
          <button
            className="button button--danger"
            onClick={async () => {
              const confirmed = await confirmAction({
                title: t.coffee.confirmDeleteTitle(selected.name),
                description: t.coffee.confirmDeleteBody,
                confirmLabel: t.coffee.deleteBean,
                cancelLabel: t.common.cancel,
                tone: 'danger'
              })
              if (!confirmed) return
              await api.coffee.deleteBean(selected.id)
              setPanelOpen(false)
              setSelectedId(null)
              await loadCoffee()
            }}
          >
            {t.coffee.deleteBean}
          </button>
        </aside>
      )}

      {logPanelOpen && selectedLog && (
        <aside className="float-panel" role="dialog" aria-label={t.coffee.logs.detail}>
          <div className="row row--between" style={{ marginBottom: 14 }}>
            <span className="overline" style={{ margin: 0 }}>{t.coffee.logs.detail}</span>
            <button
              className="button button--ghost"
              aria-label={t.coffee.closeDetail}
              onClick={() => setLogPanelOpen(false)}
            >
              ✕
            </button>
          </div>

          {selectedLog.imagePath && (
            <img
              className="coffee-log-detail__image"
              src={api.records.mediaUrl(selectedLog.imagePath)}
              alt=""
            />
          )}

          <h2 className="detail-title">{selectedLog.name || t.coffee.logs.untitled}</h2>
          <div className="detail-meta">
            {selectedLog.drinkType && <span>{t.coffee.logs.drinkType[selectedLog.drinkType]}</span>}
            {selectedLog.placeName && <span>{selectedLog.placeName}</span>}
            <span>{formatDateTime(selectedLog.tastedAt)}</span>
          </div>

          {selectedLog.flavorNotes && (
            <div className="float-panel__section">
              <span className="overline">{t.coffee.logs.flavorNotes}</span>
              <p className="detail-note">{selectedLog.flavorNotes}</p>
            </div>
          )}
          {selectedLog.notes && (
            <div className="float-panel__section">
              <span className="overline">{t.coffee.logs.notes}</span>
              <p className="detail-note">{selectedLog.notes}</p>
            </div>
          )}

          <div className="hairline" />
          <div className="row row--between">
            <button className="button" onClick={() => setEditingLog(true)}>
              {t.coffee.logs.edit}
            </button>
            <button
              className="button button--danger"
              onClick={async () => {
                const confirmed = await confirmAction({
                  title: t.coffee.logs.confirmDeleteTitle(selectedLog.name || t.coffee.logs.untitled),
                  description: t.coffee.logs.confirmDeleteBody,
                  confirmLabel: t.coffee.logs.delete,
                  cancelLabel: t.common.cancel,
                  tone: 'danger'
                })
                if (!confirmed) return
                await api.coffee.deleteCoffeeLog(selectedLog.id)
                setLogPanelOpen(false)
                setSelectedLogId(null)
                await loadCoffee()
              }}
            >
              {t.coffee.logs.delete}
            </button>
          </div>
        </aside>
      )}

      {creatingBean && (
        <Modal title={t.coffee.newBean} onClose={() => setCreatingBean(false)} width="lg">
          <BeanForm
            title={t.coffee.newBean}
            hideTitle
            onCancel={() => setCreatingBean(false)}
            onSubmit={async (draft) => {
              await api.coffee.createBean(draft)
              setCreatingBean(false)
              await loadCoffee()
            }}
          />
        </Modal>
      )}

      {loggingBrew && selected && (
        <Modal title={t.coffee.logBrew} onClose={() => setLoggingBrew(false)} width="lg">
          <BrewForm
            beanId={selected.id}
            onCancel={() => setLoggingBrew(false)}
            onSubmit={async (draft) => {
              await api.coffee.createBrew(draft)
              setLoggingBrew(false)
              await refreshAll()
            }}
          />
        </Modal>
      )}

      {editingBean && selected && (
        <Modal title={t.coffee.editProfile} onClose={() => setEditingBean(false)} width="lg">
          <BeanForm
            title={t.common.edit}
            hideTitle
            bean={selected}
            onCancel={() => setEditingBean(false)}
            onSubmit={async (draft) => {
              await api.coffee.updateBean(selected.id, draft)
              setEditingBean(false)
              await loadCoffee()
            }}
          />
        </Modal>
      )}

      {creatingLog && (
        <Modal title={t.coffee.logs.form.title} onClose={() => setCreatingLog(false)} width="lg">
          <CoffeeLogForm
            onCancel={() => setCreatingLog(false)}
            onSubmit={async (draft) => {
              await api.coffee.createCoffeeLog(draft)
              setCreatingLog(false)
              await loadCoffee()
            }}
          />
        </Modal>
      )}

      {editingLog && selectedLog && (
        <Modal title={t.coffee.logs.form.editTitle} onClose={() => setEditingLog(false)} width="lg">
          <CoffeeLogForm
            log={selectedLog}
            onCancel={() => setEditingLog(false)}
            onSubmit={async (draft) => {
              await api.coffee.updateCoffeeLog(selectedLog.id, draft)
              setEditingLog(false)
              await loadCoffee()
            }}
          />
        </Modal>
      )}
    </div>
  )
}

// MARK: - 表单

function BeanForm(props: {
  title: string
  /** 放进浮窗时由浮窗提供标题，避免同一行文字出现两次。 */
  hideTitle?: boolean
  bean?: Bean
  cancelLabel?: string
  onCancel: () => void
  onSubmit: (draft: BeanDraft) => Promise<void>
}) {
  const { t } = useI18n()
  const { bean } = props
  const [name, setName] = useState(bean?.name ?? '')
  const [roaster, setRoaster] = useState(bean?.roaster ?? '')
  const [roastLevel, setRoastLevel] = useState<Bean['roastLevel']>(bean?.roastLevel ?? 'medium')
  const [roastDate, setRoastDate] = useState(toDateInput(bean?.roastDate ?? null))
  const [openDate, setOpenDate] = useState(toDateInput(bean?.openDate ?? null))
  const [weightG, setWeightG] = useState(String(bean?.weightG ?? 200))
  const [remainingG, setRemainingG] = useState(String(bean?.remainingG ?? 200))
  const [price, setPrice] = useState(String(bean?.price ?? 0))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  return (
    <form
      className="stack"
      onSubmit={async (event) => {
        event.preventDefault()
        setBusy(true)
        setError(null)
        try {
          await props.onSubmit({
            // 落库默认值不随界面语言变化：数据语义应稳定（展示层再翻译空名称）。
            name: name.trim() || '未命名豆子',
            roaster,
            roastLevel,
            roastDate: toEpoch(roastDate),
            openDate: toEpoch(openDate),
            weightG: Number(weightG) || 0,
            remainingG: Number(remainingG) || 0,
            price: Number(price) || 0
          })
        } catch (cause) {
          setError((cause as Error).message)
        } finally {
          setBusy(false)
        }
      }}
    >
      {!props.hideTitle && (
        <span className="overline" style={{ margin: 0 }}>
          {props.title}
        </span>
      )}
      <div className="field">
        <label>{t.coffee.form.name}</label>
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={t.coffee.placeholder.name}
        />
      </div>
      <div className="field">
        <label>{t.coffee.form.roaster}</label>
        <input
          value={roaster}
          onChange={(event) => setRoaster(event.target.value)}
          placeholder={t.coffee.placeholder.roaster}
        />
      </div>
      <div className="field">
        <label>{t.coffee.form.roastLevel}</label>
        <select value={roastLevel} onChange={(event) => setRoastLevel(event.target.value as Bean['roastLevel'])}>
          <option value="light">{t.coffee.roastLevel.light}</option>
          <option value="medium">{t.coffee.roastLevel.medium}</option>
          <option value="mediumDark">{t.coffee.roastLevel.mediumDark}</option>
          <option value="dark">{t.coffee.roastLevel.dark}</option>
          <option value="espressoBlend">{t.coffee.roastLevel.espressoBlend}</option>
        </select>
      </div>
      <div className="field-row">
        <div className="field">
          <label>{t.coffee.form.roastDate}</label>
          <input type="date" value={roastDate} onChange={(event) => setRoastDate(event.target.value)} />
        </div>
        <div className="field">
          <label>{t.coffee.form.openDate}</label>
          <input type="date" value={openDate} onChange={(event) => setOpenDate(event.target.value)} />
        </div>
      </div>
      <div className="field-row">
        <div className="field">
          <label>{t.coffee.form.weightG}</label>
          <input type="number" value={weightG} onChange={(event) => setWeightG(event.target.value)} />
        </div>
        <div className="field">
          <label>{t.coffee.form.remainingG}</label>
          <input type="number" value={remainingG} onChange={(event) => setRemainingG(event.target.value)} />
        </div>
      </div>
      <div className="field">
        <label>{t.coffee.form.price}</label>
        <input type="number" value={price} onChange={(event) => setPrice(event.target.value)} />
      </div>
      {error && <div className="error">{error}</div>}
      {bean && <div className="note">{t.coffee.stockNote}</div>}
      <div className="dialog-actions">
        {props.cancelLabel !== '' && (
          <button className="button" type="button" onClick={props.onCancel}>
            {props.cancelLabel ?? t.common.cancel}
          </button>
        )}
        <button className="button button--primary" type="submit" disabled={busy}>
          {busy ? t.common.saving : t.common.save}
        </button>
      </div>
    </form>
  )
}

function CoffeeLogForm(props: {
  log?: CoffeeLog
  onCancel: () => void
  onSubmit: (draft: CoffeeLogDraft) => Promise<void>
}) {
  const { t } = useI18n()
  const { log } = props
  const [name, setName] = useState(log?.name ?? '')
  const [drinkType, setDrinkType] = useState<CoffeeLog['drinkType']>(log?.drinkType ?? '')
  const [placeName, setPlaceName] = useState(log?.placeName ?? '')
  const [tastedAt, setTastedAt] = useState(toDateTimeInput(log?.tastedAt ?? Date.now()))
  const [flavorNotes, setFlavorNotes] = useState(log?.flavorNotes ?? '')
  const [notes, setNotes] = useState(log?.notes ?? '')
  const [imagePath, setImagePath] = useState<string | null>(log?.imagePath ?? null)
  const [importing, setImporting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function chooseImage(): Promise<void> {
    setImporting(true)
    setError(null)
    try {
      const imported = await api.records.importImage()
      if (imported) setImagePath(imported.fileName)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setImporting(false)
    }
  }

  return (
    <form
      className="stack"
      onSubmit={async (event) => {
        event.preventDefault()
        const trimmed = name.trim()
        if (!trimmed) {
          setError(t.coffee.logs.form.nameRequired)
          return
        }
        setBusy(true)
        setError(null)
        try {
          const at = new Date(tastedAt).getTime()
          await props.onSubmit({
            name: trimmed,
            drinkType,
            placeName: placeName.trim(),
            tastedAt: Number.isFinite(at) ? at : Date.now(),
            flavorNotes,
            notes,
            imagePath
          })
        } catch (cause) {
          setError((cause as Error).message)
          setBusy(false)
        }
      }}
    >
      <div className="field">
        <label>{t.coffee.logs.form.name}</label>
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={t.coffee.logs.form.namePlaceholder}
          autoFocus
        />
      </div>

      <div className="field-row">
        <div className="field">
          <label>{t.coffee.logs.form.drinkType}</label>
          <select
            value={drinkType}
            onChange={(event) => setDrinkType(event.target.value as CoffeeLog['drinkType'])}
          >
            <option value="">{t.coffee.logs.form.drinkTypeNone}</option>
            {COFFEE_DRINK_TYPES.map((type) => (
              <option key={type} value={type}>
                {t.coffee.logs.drinkType[type]}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>{t.coffee.logs.form.placeName}</label>
          <input
            value={placeName}
            onChange={(event) => setPlaceName(event.target.value)}
            placeholder={t.coffee.logs.form.placePlaceholder}
          />
        </div>
      </div>

      <div className="field">
        <label>{t.coffee.logs.form.tastedAt}</label>
        <input
          type="datetime-local"
          value={tastedAt}
          onChange={(event) => setTastedAt(event.target.value)}
        />
      </div>

      <div className="field">
        <label>{t.coffee.logs.form.flavorNotes}</label>
        <textarea
          value={flavorNotes}
          onChange={(event) => setFlavorNotes(event.target.value)}
          placeholder={t.coffee.logs.form.flavorPlaceholder}
        />
      </div>

      <div className="field">
        <label>{t.coffee.logs.form.notes}</label>
        <textarea
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          placeholder={t.coffee.logs.form.notesPlaceholder}
        />
      </div>

      <div className="field">
        <label>{t.coffee.logs.form.image}</label>
        {imagePath ? (
          <div className="coffee-log-form__image">
            <img src={api.records.mediaUrl(imagePath)} alt="" />
            <div className="row">
              <button type="button" className="button" onClick={() => void chooseImage()} disabled={importing}>
                {t.coffee.logs.form.changeImage}
              </button>
              <button type="button" className="button button--ghost" onClick={() => setImagePath(null)}>
                {t.coffee.logs.form.removeImage}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="button"
            onClick={() => void chooseImage()}
            disabled={importing}
          >
            {t.coffee.logs.form.chooseImage}
          </button>
        )}
      </div>

      {error && <div className="error">{error}</div>}
      <div className="dialog-actions">
        <button className="button" type="button" onClick={props.onCancel}>
          {t.common.cancel}
        </button>
        <button className="button button--primary" type="submit" disabled={busy || importing}>
          {busy ? t.common.saving : t.coffee.logs.form.save}
        </button>
      </div>
    </form>
  )
}

function BrewForm(props: {
  beanId: string
  onCancel: () => void
  onSubmit: (draft: BrewDraft) => Promise<void>
}) {
  const { t } = useI18n()
  const [method, setMethod] = useState('V60')
  const [coffeeG, setCoffeeG] = useState('15')
  const [waterG, setWaterG] = useState('250')
  const [waterTemp, setWaterTemp] = useState('92')
  const [timeSeconds, setTimeSeconds] = useState('150')
  // 研磨度是自由文本数据（会被保存并同步），默认值不跟随界面语言。
  const [grindSize, setGrindSize] = useState('中细')
  const [score, setScore] = useState('80')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  return (
    <form
      className="stack"
      onSubmit={async (event) => {
        event.preventDefault()
        setBusy(true)
        setError(null)
        try {
          await props.onSubmit({
            beanId: props.beanId,
            date: Date.now(),
            method,
            grinder: '',
            grindSize,
            waterTemp: Number(waterTemp) || 0,
            coffeeG: Number(coffeeG) || 0,
            waterG: Number(waterG) || 0,
            timeSeconds: Number(timeSeconds) || 0,
            score: Number(score) || 0,
            acidity: 0,
            sweetness: 0,
            bitterness: 0,
            body: 0,
            aftertaste: 0,
            flavorTags: [],
            notes
          })
        } catch (cause) {
          setError((cause as Error).message)
          setBusy(false)
        }
      }}
    >
      <div className="field-row">
        <div className="field">
          <label>{t.coffee.brew.method}</label>
          <input value={method} onChange={(event) => setMethod(event.target.value)} />
        </div>
        <div className="field">
          <label>{t.coffee.brew.grind}</label>
          <input value={grindSize} onChange={(event) => setGrindSize(event.target.value)} />
        </div>
      </div>
      <div className="field-row">
        <div className="field">
          <label>{t.coffee.brew.coffeeG}</label>
          <input type="number" value={coffeeG} onChange={(event) => setCoffeeG(event.target.value)} />
        </div>
        <div className="field">
          <label>{t.coffee.brew.waterG}</label>
          <input type="number" value={waterG} onChange={(event) => setWaterG(event.target.value)} />
        </div>
      </div>
      <div className="field-row">
        <div className="field">
          <label>{t.coffee.brew.waterTemp}</label>
          <input type="number" value={waterTemp} onChange={(event) => setWaterTemp(event.target.value)} />
        </div>
        <div className="field">
          <label>{t.coffee.brew.time}</label>
          <input type="number" value={timeSeconds} onChange={(event) => setTimeSeconds(event.target.value)} />
        </div>
      </div>
      <div className="field">
        <label>{t.coffee.brew.score}</label>
        <input type="number" value={score} onChange={(event) => setScore(event.target.value)} />
      </div>
      <div className="field">
        <label>{t.coffee.brew.notes}</label>
        <textarea value={notes} onChange={(event) => setNotes(event.target.value)} />
      </div>
      {error && <div className="error">{error}</div>}
      <div className="dialog-actions">
        <button className="button" type="button" onClick={props.onCancel}>
          {t.common.cancel}
        </button>
        <button className="button button--primary" type="submit" disabled={busy}>
          {busy ? t.common.saving : t.coffee.brew.save}
        </button>
      </div>
    </form>
  )
}

/** `datetime-local` 需要本地时间字符串，不能用 UTC 的 toISOString。 */
function toDateTimeInput(value: number): string {
  const date = new Date(value)
  const pad = (n: number): string => `${n}`.padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatDateTime(value: number): string {
  return new Date(value).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function formatSeconds(seconds: number): string {
  if (!seconds) return '—'
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return `${minutes}:${`${rest}`.padStart(2, '0')}`
}
