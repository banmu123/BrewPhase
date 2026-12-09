import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import type {
  AccountProvider,
  AccountSnapshot,
  AppInfo,
  BookmarkImportResult,
  BookmarkPreview,
  BookmarkPreviewFailure,
  BookmarkRootKind,
  ChromeCompanionStatus,
  ChromeDetection,
  ChromeSelfTestResult,
  DataLocationStatus,
  LocalWorkspace,
  McpBridgeStatus,
  McpClientCreated,
  McpClientInfo,
  McpScope,
  SyncConflictItem,
  SyncStatus
} from '@shared/contracts'
import { MCP_SCOPE_GROUPS, MCP_SCOPE_PRESETS } from '@shared/contracts'
import { api } from '../../shared/api'
import { DownloadIcon, ExternalIcon, ReloadIcon } from '../../shared/icons'
import { UpdateProgress } from '../update/UpdateProgress'
import { useUpdateStore } from '../update/update-store'
import { SUPPORTED_LOCALES, useI18n } from '../../i18n'
import { THEMES } from '../../shared/theme'
import { useTheme } from '../../shared/useTheme'
import { useAppStore, type SettingsCategory } from '../../app/store'
import { confirmAction } from '../../shared/ConfirmDialog'
import { codexConfig, configTargetFrom, workbuddyConfig } from './mcp-config'
import { RemoteAccessEntry } from './RemoteAccessPanel'
import { CLOUD_ACCOUNT_VISIBLE } from '../../shared/feature-visibility'

/**
 * 更多 / Settings。
 *
 * 二级导航 + 内容页（常规 / 设备同步 / 浏览器 / Chrome 扩展 / AI 连接）：导航只切分类，每个分类
 * 独立滚动；内容仍在同一个 SettingsPage 里，页面切换不重建连接状态——
 * 同步的轮询与 MCP 的客户端列表都各自在组件内维护，切走再回来会自己刷新。
 *
 * 全部文案走 i18n 字典（`t.settings.*` / `t.sync.*` / `t.mcp.*`）；
 * 用户数据（设备名、客户端名、token、路径）不翻译。
 */

export function SettingsPage({ info }: { info: AppInfo | null }) {
  const { t } = useI18n()
  // 导航圆点订阅最小切片（布尔），下载进度不会带着整个设置页重渲染。
  const hasUpdate = useUpdateStore((state) => state.state?.phase === 'available')
  // 跨页直达（引导页「打开设备同步设置」）：mount 时消费一次挂起的请求，
  // 之后每次新请求跟随切换。用户手动点子导航不经过 store，不受影响。
  const requested = useAppStore((state) => state.openSettingsCategory)
  const consumeRequested = useAppStore((state) => state.consumeOpenSettings)
  const [category, setCategory] = useState<SettingsCategory>('general')

  useEffect(() => {
    // 必须**无条件**消费：写成 `requested ?? consumeRequested()` 时，只要
    // `requested` 有值就永远不消费，全局 store 会一直留着这个分类，
    // 下次正常打开设置又会跳到它。消费后 store 归 null，导航只发生一次。
    const target = consumeRequested()
    if (target) setCategory(target)
  }, [requested, consumeRequested])

  const categories: Array<{ key: SettingsCategory; label: string }> = [
    { key: 'general', label: t.settings.nav.general },
    // 云账户暂不对外开放：入口从导航里收掉（见 feature-visibility.ts 的说明）。
    ...(CLOUD_ACCOUNT_VISIBLE ? [{ key: 'account' as const, label: t.settings.nav.account }] : []),
    { key: 'sync', label: t.settings.nav.sync },
    { key: 'browser', label: t.settings.nav.browser },
    { key: 'chrome', label: t.settings.nav.chrome },
    { key: 'mcp', label: t.settings.nav.mcp },
    { key: 'workspace', label: t.settings.nav.workspace }
  ]

  return (
    <div className="page">
      <header className="page-header">
        <div className="page-header__titles">
          <h1 className="page-title">{t.settings.title}</h1>
          <p className="page-sub">{t.settings.subtitle}</p>
        </div>
      </header>

      <div className="page-body">
        <div className="settings-shell">
          <nav className="settings-nav" aria-label={t.settings.title}>
            {categories.map((item) => (
              <button
                key={item.key}
                className="settings-nav__item"
                data-active={category === item.key}
                onClick={() => setCategory(item.key)}
              >
                {item.label}
                {item.key === 'general' && hasUpdate && (
                  <span
                    className="settings-nav__dot"
                    title={t.settings.general.update.badge}
                    aria-hidden="true"
                  />
                )}
              </button>
            ))}
          </nav>

          <div className="settings-pane">
            {category === 'general' && <GeneralSection info={info} />}
            {CLOUD_ACCOUNT_VISIBLE && category === 'account' && <AccountSection />}
            {category === 'sync' && <SyncSection />}
            {category === 'browser' && <BrowserSection />}
            {category === 'chrome' && <ChromeSection />}
            {category === 'mcp' && <McpSection />}
            {category === 'workspace' && <WorkspaceSection />}
          </div>
        </div>
      </div>
    </div>
  )
}

/** 常规：语言、应用信息、本地数据、关于。 */
function GeneralSection({ info }: { info: AppInfo | null }) {
  const { t, locale, setLocale, formatDateTime } = useI18n()
  const { preference, setPreference } = useTheme()
  const [location, setLocation] = useState<DataLocationStatus | null>(null)
  const [moving, setMoving] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [moveError, setMoveError] = useState<string | null>(null)
  // 更新状态来自主进程广播（经 update-store），设置页不另存一份。
  const update = useUpdateStore((state) => state.state)
  const checkUpdate = useUpdateStore((state) => state.check)
  const downloadUpdate = useUpdateStore((state) => state.download)

  const checkingUpdate = update?.phase === 'checking'
  const updateFailed = update?.phase === 'error'
  const updateInProgress =
    update?.phase === 'downloading' || update?.phase === 'downloaded' || update?.phase === 'installing'

  const updateStatus =
    update == null || update.phase === 'idle'
      ? t.settings.general.update.idle
      : update.phase === 'checking'
        ? t.settings.general.update.checking
        : update.phase === 'available' && update.latestVersion
          ? t.settings.general.update.available(update.latestVersion)
          : update.phase === 'up-to-date'
            ? t.settings.general.update.upToDate(update.currentVersion)
            : update.phase === 'downloading'
              ? t.settings.general.update.downloading(update.percent ?? 0)
              : update.phase === 'downloaded'
                ? t.settings.general.update.downloaded
                : update.phase === 'installing'
                  ? t.settings.general.update.installing
                  : update.phase === 'unsupported'
                    ? t.settings.general.update.unsupported
                    : update.failedAt === 'download'
                      ? t.settings.general.update.downloadFailed
                      : t.settings.general.update.checkFailed

  /**
   * 有更新时，主按钮让给「立即更新 / 前往下载」——同一屏里两个实心主按钮
   * 会互相抵消；不能自动更新（开发态、元数据缺失）时只给手动下载。
   */
  const showManualDownload =
    update?.phase === 'available' && !update.autoUpdate && Boolean(update.downloadUrl)
  const showAutoUpdate = update?.phase === 'available' && update.autoUpdate
  const primaryIsDownload = showManualDownload || showAutoUpdate

  useEffect(() => {
    void api.dataLocation
      .status()
      .then(setLocation)
      .catch((cause) => console.error('[data-location] status failed', cause))
  }, [])

  async function changeDataLocation(): Promise<void> {
    const confirmed = await confirmAction({
      title: t.settings.general.dataDirChangeTitle,
      description: t.settings.general.dataDirChangeBody,
      confirmLabel: t.settings.general.dataDirChange,
      cancelLabel: t.common.cancel
    })
    if (!confirmed) return

    setMoving(true)
    setMoveError(null)
    try {
      const result = await api.dataLocation.choose()
      if (result.canceled) return
      setLocation(result.status)
      if (result.requiresRestart) setRestarting(true)
      if (!result.ok) {
        setMoveError(`${t.settings.general.dataDirFailed}: ${result.message ?? ''}`.trim())
        return
      }
    } catch (cause) {
      setMoveError(String(cause))
    } finally {
      setMoving(false)
    }
  }

  async function resetDataLocation(): Promise<void> {
    const confirmed = await confirmAction({
      title: t.settings.general.dataDirResetTitle,
      description: t.settings.general.dataDirResetBody,
      confirmLabel: t.settings.general.dataDirReset,
      cancelLabel: t.common.cancel
    })
    if (!confirmed) return

    setMoving(true)
    setMoveError(null)
    try {
      const result = await api.dataLocation.reset()
      setLocation(result.status)
      if (!result.ok) {
        setMoveError(`${t.settings.general.dataDirFailed}: ${result.message ?? ''}`.trim())
        return
      }
      setRestarting(true)
    } catch (cause) {
      setMoveError(String(cause))
    } finally {
      setMoving(false)
    }
  }

  return (
    <div className="settings-section">
      <h2 className="settings-section__title">{t.settings.general.title}</h2>

      {/* 外观：三档，与语言同一套控件——两者都是「整个应用立即生效并记住」
          的偏好，长成一样才不会让人以为是两种东西。 */}
      <section className="settings-subsection">
        <h2 className="settings-subsection__title">{t.settings.general.appearance}</h2>
        <p className="note" style={{ marginBottom: 10 }}>
          {t.settings.general.appearanceHint}
        </p>
        <div className="segmented" role="group" aria-label={t.settings.general.appearance}>
          {THEMES.map((item) => (
            <button
              key={item}
              className="segmented__item"
              data-active={preference === item}
              aria-pressed={preference === item}
              onClick={() => setPreference(item)}
            >
              {t.settings.general.appearanceName[item]}
            </button>
          ))}
        </div>
      </section>

      <section className="settings-subsection">
        <h2 className="settings-subsection__title">{t.settings.general.language}</h2>
        <p className="note" style={{ marginBottom: 10 }}>
          {t.settings.general.languageHint}
        </p>
        <div className="segmented" role="group" aria-label={t.settings.general.language}>
          {SUPPORTED_LOCALES.map((item) => (
            <button
              key={item}
              className="segmented__item"
              data-active={locale === item}
              onClick={() => setLocale(item)}
            >
              {t.settings.general.languageName[item]}
            </button>
          ))}
        </div>
      </section>

      <section className="settings-subsection">
        <h2 className="settings-subsection__title">{t.settings.general.appInfo}</h2>
        <dl className="info-list">
          <dt>{t.settings.general.version}</dt>
          <dd>{info?.appVersion ?? '—'}</dd>
          <dt>{t.settings.general.schemaVersion}</dt>
          <dd>v{info?.dbSchemaVersion ?? '—'}</dd>
          <dt>{t.settings.general.syncProtocol}</dt>
          <dd>v{info?.syncProtocolVersion ?? '—'}</dd>
          <dt>{t.settings.general.platform}</dt>
          <dd>{info?.platform ?? '—'}</dd>
        </dl>
      </section>

      <section className="settings-subsection">
        <h2 className="settings-subsection__title">{t.settings.general.update.title}</h2>
        <p className="note">{t.settings.general.update.hint}</p>
        {/*
          独立信息区块：只把「状态 + 操作 + 进度」收进一块面板，不动二级导航与页面结构。
          有更新时把主按钮让给「立即更新 / 前往下载」——同一屏里两个实心主按钮
          会互相抵消；检查按钮退回次要样式依然一眼可见，而升级才是此刻该做的事。
        */}
        <div className="settings-update" data-tone={update?.phase ?? 'idle'}>
          <div className="settings-update__status">
            <span
              className="settings-update__state"
              data-update-status={update?.phase ?? 'idle'}
              aria-live="polite"
            >
              {updateStatus}
            </span>
            {update?.checkedAt != null && (
              <span className="settings-update__meta">
                {t.settings.general.update.lastChecked(formatDateTime(update.checkedAt))}
              </span>
            )}
            {updateFailed && update?.error && (
              <span className="settings-update__error">{update.error}</span>
            )}
            {update?.phase === 'available' && update.autoUpdate && (
              <span className="settings-update__hint">{t.settings.general.update.autoRestart}</span>
            )}
          </div>

          {updateInProgress ? (
            <div className="settings-update__actions">
              <UpdateProgress
                percent={update?.percent ?? null}
                transferred={update?.transferred ?? null}
                total={update?.total ?? null}
                label={updateStatus}
              />
            </div>
          ) : (
            <div className="settings-update__actions">
              {/* 兜底入口只在「确实知道有新版本、但本机装不了/下载失败」时给；
                  单纯检查失败不该把人推到浏览器（版本号都还不知道）。 */}
              {updateFailed && update?.downloadUrl && (
                <button
                  type="button"
                  className="button button--ghost"
                  onClick={() => void api.update.openRelease()}
                >
                  <ExternalIcon size={14} />
                  {t.settings.general.update.open}
                </button>
              )}
              <button
                type="button"
                className={`button ${primaryIsDownload ? '' : 'button--primary'}`}
                onClick={() => void checkUpdate(true)}
                disabled={checkingUpdate}
                aria-busy={checkingUpdate}
                data-testid="update-check"
              >
                <span className={checkingUpdate ? 'update-spin' : undefined} aria-hidden="true">
                  <ReloadIcon size={14} />
                </span>
                {checkingUpdate
                  ? t.settings.general.update.checking
                  : updateFailed
                    ? t.settings.general.update.retry
                    : t.settings.general.update.check}
              </button>
              {showAutoUpdate && (
                <button
                  type="button"
                  className="button button--primary"
                  onClick={() => void downloadUpdate()}
                  data-testid="update-download"
                >
                  <DownloadIcon size={14} />
                  {t.settings.general.update.download}
                </button>
              )}
              {showManualDownload && (
                <button
                  type="button"
                  className="button button--primary"
                  onClick={() => void api.update.openRelease()}
                  data-testid="update-manual"
                >
                  <ExternalIcon size={14} />
                  {t.settings.general.update.open}
                </button>
              )}
            </div>
          )}
        </div>
      </section>

      <section className="settings-subsection">
        <h2 className="settings-subsection__title">{t.settings.general.localData}</h2>
        <p className="note">{t.settings.general.localDataNote}</p>
        <dl className="info-list">
          <dt>{t.settings.general.dataDir}</dt>
          <dd className="mono" style={{ fontSize: 11 }}>
            {location?.dataDir ?? info?.dataDir ?? '—'}
          </dd>
        </dl>
        <div className="row" style={{ marginTop: 10 }}>
          <button
            className="button"
            onClick={() => void changeDataLocation()}
            disabled={moving || restarting}
          >
            {moving ? t.settings.general.dataDirMoving : t.settings.general.dataDirChange}
          </button>
          {location?.isCustom && (
            <button
              className="button button--ghost"
              onClick={() => void resetDataLocation()}
              disabled={moving || restarting}
            >
              {t.settings.general.dataDirReset}
            </button>
          )}
          {restarting && (
            <button className="button" onClick={() => void api.dataLocation.relaunch()}>
              {t.settings.general.dataDirRestartNow}
            </button>
          )}
        </div>
        <p className="note">{t.settings.general.dataDirHint}</p>
        {restarting && (
          <p className="note" style={{ color: '#5f7256' }}>
            {t.settings.general.dataDirRestarting}
          </p>
        )}
        {moveError && (
          <p className="note" style={{ color: 'var(--priority)' }}>
            {moveError}
          </p>
        )}
      </section>

      <section className="settings-subsection">
        <h2 className="settings-subsection__title">{t.settings.general.about}</h2>
        <p className="note">{t.settings.general.aboutText}</p>
        <div className="overline" style={{ marginTop: 14 }}>
          {t.settings.general.notDone}
        </div>
        <ul className="note" style={{ paddingLeft: 18, lineHeight: 2, marginTop: 6 }}>
          {t.settings.general.notDoneItems.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </section>
    </div>
  )
}

/**
 * Cloud Account：未登录 → 登录中 → 已登录 → 退出。
 *
 * 这一块只与云端身份有关：
 * - 不登录时这里只有两个登录按钮，别的设置项与本地功能一概不变；
 * - Renderer 拿到的永远是无凭据快照（没有 access / refresh token）；
 * - 状态的真身在主进程，这里通过 `onChanged` 订阅同一份，切走再回来不会丢；
 * - 退出登录只清凭据，界面会明确告诉用户本地数据不受影响。
 */
function AccountSection() {
  const { t, formatDateTime } = useI18n()
  const [snapshot, setSnapshot] = useState<AccountSnapshot | null>(null)
  const [busy, setBusy] = useState<'login' | 'cancel' | 'signOut' | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    void api.account
      .status()
      .then((next) => {
        if (alive) setSnapshot(next)
      })
      .catch((cause) => {
        console.error('[account] status failed', cause)
        if (alive) setError(errorMessage(cause))
      })
    const off = api.account.onChanged((next) => setSnapshot(next))
    return () => {
      alive = false
      off()
    }
  }, [])

  const login = async (provider: AccountProvider): Promise<void> => {
    setBusy('login')
    setError(null)
    try {
      setSnapshot(await api.account.login(provider))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  const cancel = async (): Promise<void> => {
    setBusy('cancel')
    try {
      setSnapshot(await api.account.cancelLogin())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  const signOut = async (): Promise<void> => {
    const confirmed = await confirmAction({
      title: t.settings.account.signOutTitle,
      description: t.settings.account.signOutBody,
      confirmLabel: t.settings.account.signOut,
      cancelLabel: t.common.cancel,
      tone: 'danger'
    })
    if (!confirmed) return
    setBusy('signOut')
    try {
      setSnapshot(await api.account.signOut())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  const state = snapshot?.state ?? null
  const providerName = snapshot?.provider ? t.settings.account.providerName[snapshot.provider] : null

  return (
    <div className="settings-section">
      <h2 className="settings-section__title">{t.settings.account.title}</h2>
      <p className="settings-lead">{t.settings.account.lead}</p>

      {error && <p className="error">{error}</p>}

      {snapshot === null ? (
        <p className="note">{t.common.loading}</p>
      ) : (
        <section className="settings-subsection">
          <div className="row row--between">
            <h2 className="settings-subsection__title">
              {state === 'signed-in'
                ? t.settings.account.signedIn
                : state === 'pending'
                  ? t.settings.account.pending
                  : t.settings.account.signedOut}
            </h2>
            <button
              className="button button--ghost"
              disabled={busy !== null || state === 'pending'}
              onClick={() => {
                void api.account
                  .refresh()
                  .then(setSnapshot)
                  .catch((cause) => setError(errorMessage(cause)))
              }}
            >
              {snapshot.checking ? t.settings.account.checking : t.settings.account.refresh}
            </button>
          </div>

          {state === 'signed-out' && (
            <>
              <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
                {(['google', 'github'] as const).map((provider) => (
                  <button
                    key={provider}
                    className="button button--primary"
                    disabled={busy !== null}
                    onClick={() => void login(provider)}
                  >
                    {t.settings.account.loginWith(t.settings.account.providerName[provider])}
                  </button>
                ))}
              </div>
              <p className="note" style={{ marginTop: 10 }}>
                {t.settings.account.signedOutHint}
              </p>
            </>
          )}

          {state === 'pending' && snapshot.pending && (
            <div className="panel">
              <p className="note" style={{ marginTop: 0 }}>
                {t.settings.account.pendingHint}
              </p>
              <p className="note mono" style={{ fontSize: 11 }}>
                {t.settings.account.pendingExpires(formatDateTime(snapshot.pending.expiresAt))}
              </p>
              <button
                className="button button--ghost"
                style={{ marginTop: 10 }}
                disabled={busy !== null}
                onClick={() => void cancel()}
              >
                {busy === 'cancel' ? t.settings.account.cancelling : t.settings.account.cancel}
              </button>
            </div>
          )}

          {state === 'signed-in' && (
            <>
              <dl className="info-list">
                <dt>{t.settings.account.displayName}</dt>
                <dd>{snapshot.user?.displayName ?? t.settings.account.displayNameFallback}</dd>
                <dt>{t.settings.account.provider}</dt>
                <dd>{providerName ?? '—'}</dd>
                <dt>{t.settings.account.accountId}</dt>
                <dd className="mono" style={{ fontSize: 11 }}>
                  {snapshot.user?.id ?? '—'}
                </dd>
                <dt>{t.settings.account.memberSince}</dt>
                <dd>{snapshot.user?.createdAt ? formatDateTime(Date.parse(snapshot.user.createdAt)) : '—'}</dd>
              </dl>
              <p className="note">
                {snapshot.checking
                  ? t.settings.account.checking
                  : snapshot.verifiedAt
                    ? t.settings.account.verifiedAt(formatDateTime(snapshot.verifiedAt))
                    : t.settings.account.notVerified}
              </p>
              <p className="note">
                {snapshot.storage === 'encrypted'
                  ? t.settings.account.storageEncrypted
                  : t.settings.account.storageUnavailable}
              </p>
              <button
                className="button button--danger"
                style={{ marginTop: 10 }}
                disabled={busy !== null}
                onClick={() => void signOut()}
              >
                {t.settings.account.signOut}
              </button>
            </>
          )}

          {snapshot.notice && state !== 'pending' && (
            <div className="note" style={{ marginTop: 14, color: 'var(--priority)' }} role="status">
              <strong>{t.settings.account.noticeTitle}</strong> {t.settings.account.notice[snapshot.notice.code]}
            </div>
          )}
        </section>
      )}

      <div className="hairline" />
      <p className="note">{t.settings.account.localDataNote}</p>
      {snapshot && (
        <p className="note mono" style={{ fontSize: 10 }}>
          {t.settings.account.cloudBase}: {snapshot.cloudBaseUrl}
        </p>
      )}

      <h3 className="settings-block__title">{t.settings.remote.deviceSection}</h3>
      {/* R2K5：账户态取自本组件订阅的同一份 AccountSnapshot，Renderer 不另造身份状态。 */}
      <RemoteAccessEntry
        accountState={
          snapshot?.user
            ? 'signed-in'
            : busy === 'login' || snapshot?.pending
              ? 'pending'
              : 'signed-out'
        }
      />
    </div>
  )
}

/**
 * 浏览器：Chrome 书签导入向导。
 *
 * 四步都要求用户显式操作：检测 → 选配置 → 预览 → 确认导入。预览只解析、不写库；
 * 只有点「导入这些书签」才会合并进本地书签库。文件读取全在主进程，这里只拿
 * 名称与数量，既看不到也传不了路径。
 */
function BrowserSection() {
  const { t } = useI18n()
  const [detection, setDetection] = useState<ChromeDetection | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [preview, setPreview] = useState<BookmarkPreview | null>(null)
  const [result, setResult] = useState<BookmarkImportResult | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [busy, setBusy] = useState(false)

  const scan = useCallback(async () => {
    setDetecting(true)
    try {
      const found = await api.browser.detectChrome()
      setDetection(found)
      setSelected((current) => {
        if (current && found.profiles.some((profile) => profile.id === current && profile.bookmarksAvailable)) {
          return current
        }
        return found.profiles.find((profile) => profile.bookmarksAvailable)?.id ?? null
      })
    } catch (cause) {
      console.error('[browser] detect failed', cause)
      setDetection({ found: false, profiles: [], reason: 'not-installed' })
    } finally {
      setDetecting(false)
    }
  }, [])

  useEffect(() => {
    void scan()
  }, [scan])

  async function runPreview(profileId: string): Promise<void> {
    setBusy(true)
    setResult(null)
    try {
      setPreview(await api.browser.previewChromeBookmarks(profileId))
    } catch (cause) {
      console.error('[browser] preview failed', cause)
      setPreview({ ok: false, reason: 'unreadable' })
    } finally {
      setBusy(false)
    }
  }

  async function runImport(profileId: string): Promise<void> {
    setBusy(true)
    try {
      setResult(await api.browser.importChromeBookmarks(profileId))
      setPreview(null)
    } catch (cause) {
      console.error('[browser] import failed', cause)
      setResult({ ok: false, reason: 'unreadable' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="settings-section">
      <h2 className="settings-section__title">{t.settings.browser.title}</h2>
      <p className="settings-lead">{t.settings.browser.lead}</p>

      <section className="settings-subsection">
        <div className="row row--between">
          <h2 className="settings-subsection__title">{t.settings.browser.detect.title}</h2>
          <button className="button button--ghost" disabled={detecting || busy} onClick={() => void scan()}>
            {t.settings.browser.detect.rescan}
          </button>
        </div>

        {detecting && <p className="note">{t.settings.browser.detect.checking}</p>}

        {!detecting && detection && !detection.found && (
          <p className="browser-import__notice">
            {detection.reason === 'no-profiles'
              ? t.settings.browser.detect.noProfiles
              : t.settings.browser.detect.notInstalled}
          </p>
        )}

        {!detecting && detection?.found && (
          <>
            <p className="note">{t.settings.browser.detect.found(detection.profiles.length)}</p>
            <ul className="browser-profiles">
              {detection.profiles.map((profile) => (
                <li key={profile.id}>
                  <button
                    type="button"
                    className="browser-profile"
                    data-active={selected === profile.id}
                    disabled={!profile.bookmarksAvailable || busy}
                    onClick={() => {
                      setSelected(profile.id)
                      setPreview(null)
                      setResult(null)
                    }}
                  >
                    <span className="browser-profile__name">{profile.name}</span>
                    <span className="browser-profile__meta mono">{profile.id}</span>
                    <span className="browser-profile__state" data-ok={profile.bookmarksAvailable}>
                      {profile.bookmarksAvailable
                        ? t.settings.browser.detect.bookmarksPresent
                        : t.settings.browser.detect.bookmarksMissing}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="row" style={{ marginTop: 14 }}>
              <button
                className="button button--primary"
                disabled={!selected || busy}
                onClick={() => selected && void runPreview(selected)}
              >
                {t.settings.browser.preview.action}
              </button>
            </div>
          </>
        )}
      </section>

      {preview && (
        <section className="settings-subsection">
          <h2 className="settings-subsection__title">{t.settings.browser.preview.title}</h2>
          {preview.ok ? (
            <>
              <p className="note">{t.settings.browser.preview.description(preview.profileName)}</p>
              <dl className="info-list">
                {preview.roots
                  .filter((root) => root.bookmarks > 0 || root.folders > 0)
                  .map((root) => (
                    <Fragment key={root.kind}>
                      <dt>{bookmarkRootLabel(root.kind, t)}</dt>
                      <dd>{t.settings.browser.preview.rootCount(root.bookmarks, root.folders)}</dd>
                    </Fragment>
                  ))}
                <dt>{t.settings.browser.preview.skipped}</dt>
                <dd>{t.settings.browser.preview.skippedCount(preview.skipped)}</dd>
              </dl>
              <p className="note">{t.settings.browser.preview.skippedHint}</p>
              {preview.bookmarks === 0 && (
                <p className="browser-import__notice">{t.settings.browser.preview.empty}</p>
              )}
              <div className="row" style={{ marginTop: 14 }}>
                <button
                  className="button button--primary"
                  disabled={busy || preview.bookmarks === 0}
                  onClick={() => void runImport(preview.profileId)}
                >
                  {t.settings.browser.preview.confirm}
                </button>
                <button className="button button--ghost" disabled={busy} onClick={() => setPreview(null)}>
                  {t.settings.browser.preview.cancel}
                </button>
              </div>
            </>
          ) : (
            <ImportFailure reason={preview.reason} />
          )}
        </section>
      )}

      {result && (
        <section className="settings-subsection">
          <h2 className="settings-subsection__title">{t.settings.browser.result.title}</h2>
          {result.ok ? (
            <>
              <ul className="browser-import__stats">
                <li>{t.settings.browser.result.added(result.added)}</li>
                <li>{t.settings.browser.result.updated(result.updated)}</li>
                <li>{t.settings.browser.result.skipped(result.skipped)}</li>
              </ul>
              <p className="note">{t.settings.browser.result.total(result.total)}</p>
              <div className="row" style={{ marginTop: 14 }}>
                <button
                  className="button"
                  onClick={() => {
                    setResult(null)
                    void scan()
                  }}
                >
                  {t.settings.browser.result.again}
                </button>
                <button className="button button--ghost" onClick={() => void api.browser.open()}>
                  {t.settings.browser.result.open}
                </button>
              </div>
            </>
          ) : (
            <ImportFailure reason={result.reason} />
          )}
        </section>
      )}

      <p className="note" style={{ marginTop: 26 }}>
        {t.settings.browser.privacy}
      </p>
    </div>
  )
}

/**
 * Chrome Companion：本机服务与 Native Host 的安装状态。
 *
 * 这里只有「管理」动作。网页内容从 Native Messaging 直接进主进程，Renderer
 * 既拿不到，也没有「代扩展写记录」的通道。
 */
function ChromeSection() {
  const { t } = useI18n()
  const [status, setStatus] = useState<ChromeCompanionStatus | null>(null)
  const [busy, setBusy] = useState<'install' | 'uninstall' | null>(null)
  const [testing, setTesting] = useState(false)
  const [selfTest, setSelfTest] = useState<ChromeSelfTestResult | null>(null)
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setStatus(await api.chrome.status())
    } catch (cause) {
      console.error('[chrome] status failed', cause)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  async function install(): Promise<void> {
    setBusy('install')
    setFeedback(null)
    try {
      const outcome = await api.chrome.install()
      setStatus(outcome.status)
      setFeedback(
        outcome.ok
          ? { tone: 'ok', text: t.settings.chrome.result.installed }
          : outcome.status.installationValid
            ? { tone: 'ok', text: t.settings.chrome.result.installedPartial }
            : { tone: 'error', text: t.settings.chrome.result.failed(outcome.message ?? '') }
      )
    } catch (cause) {
      setFeedback({ tone: 'error', text: t.settings.chrome.result.failed(String(cause)) })
    } finally {
      setBusy(null)
    }
  }

  async function runSelfTest(): Promise<void> {
    setTesting(true)
    setSelfTest(null)
    try {
      setSelfTest(await api.chrome.selfTest())
    } catch (cause) {
      setSelfTest({ ok: false, code: 'INTERNAL_ERROR', message: String(cause) })
    } finally {
      setTesting(false)
      void refresh()
    }
  }

  async function uninstall(): Promise<void> {
    const confirmed = await confirmAction({
      title: t.settings.chrome.actions.uninstall,
      description: t.settings.chrome.result.removed,
      confirmLabel: t.settings.chrome.actions.uninstall,
      cancelLabel: t.common.cancel,
      tone: 'danger'
    })
    if (!confirmed) return

    setBusy('uninstall')
    setFeedback(null)
    try {
      const outcome = await api.chrome.uninstall()
      setStatus(outcome.status)
      setFeedback(
        outcome.ok
          ? { tone: 'ok', text: t.settings.chrome.result.removed }
          : { tone: 'error', text: t.settings.chrome.result.failed(outcome.message ?? '') }
      )
    } catch (cause) {
      setFeedback({ tone: 'error', text: t.settings.chrome.result.failed(String(cause)) })
    } finally {
      setBusy(null)
    }
  }

  const bridgeOk = status?.bridgeRunning ?? false
  const hostOk = status?.installationValid ?? false
  const connection = status?.connectionState ?? 'unknown'
  const connectionOk = connection === 'connected' || connection === 'installed'
  const connectionLabel =
    connection === 'connected'
      ? t.settings.chrome.status.connected
      : connection === 'installed'
        ? t.settings.chrome.status.installedIdle
        : connection === 'invalid'
          ? t.settings.chrome.status.invalid
          : connection === 'not-installed'
            ? t.settings.chrome.status.missing
            : t.settings.chrome.status.unknown
  const lastSeenAt = status?.lastRequestAt ?? status?.lastHandshakeAt ?? null
  const lastSeen = lastSeenAt
    ? t.settings.chrome.status.lastSeen(new Date(lastSeenAt).toLocaleString())
    : t.settings.chrome.status.never

  return (
    <div className="settings-section">
      <h2 className="settings-section__title">{t.settings.chrome.title}</h2>
      <p className="settings-lead">{t.settings.chrome.lead}</p>

      <section className="settings-subsection">
        <h2 className="settings-subsection__title">{t.settings.chrome.status.title}</h2>
        <dl className="chrome-status">
          <div className="chrome-status__row">
            <dt>{t.settings.chrome.status.bridge}</dt>
            <dd data-ok={bridgeOk}>
              <i aria-hidden="true" />
              {bridgeOk ? t.settings.chrome.status.running : t.settings.chrome.status.stopped}
            </dd>
          </div>
          <div className="chrome-status__row">
            <dt>{t.settings.chrome.status.host}</dt>
            <dd data-ok={connectionOk}>
              <i aria-hidden="true" />
              {connectionLabel}
            </dd>
          </div>
          <div className="chrome-status__row">
            <dt>{t.settings.chrome.status.connection}</dt>
            <dd className="chrome-status__last-seen">{lastSeen}</dd>
          </div>
          <div className="chrome-status__row">
            <dt>{t.settings.chrome.status.extensionId}</dt>
            <dd className="mono chrome-status__id">
              {status?.extensionId ?? t.settings.chrome.status.extensionMissing}
            </dd>
          </div>
          <div className="chrome-status__row">
            <dt>{t.settings.chrome.status.appVersion}</dt>
            <dd className="mono">{status?.hostVersion ?? '—'}</dd>
          </div>
        </dl>
        {status?.registered === null && (
          <p className="note">{t.settings.chrome.status.registeredUnknown}</p>
        )}
        <p className="note">{t.settings.chrome.status.extensionHint}</p>

        <div className="row" style={{ marginTop: 14 }}>
          <button
            className="button button--primary"
            onClick={() => void install()}
            disabled={busy !== null}
          >
            {busy === 'install'
              ? t.settings.chrome.actions.installing
              : t.settings.chrome.actions.install}
          </button>
          <button className="button button--ghost" onClick={() => void refresh()} disabled={busy !== null}>
            {t.settings.chrome.actions.recheck}
          </button>
          <button
            className="button button--ghost"
            onClick={() => void runSelfTest()}
            disabled={testing || busy !== null}
          >
            {testing ? t.settings.chrome.status.selfTesting : t.settings.chrome.status.selfTest}
          </button>
          <button
            className="button button--ghost"
            onClick={() => void uninstall()}
            disabled={busy !== null || !hostOk}
          >
            {busy === 'uninstall'
              ? t.settings.chrome.actions.uninstalling
              : t.settings.chrome.actions.uninstall}
          </button>
        </div>
        {selfTest && (
          <p className="note" style={{ color: selfTest.ok ? '#5f7256' : 'var(--priority)' }}>
            {selfTest.ok
              ? t.settings.chrome.status.selfTestOk
              : t.settings.chrome.status.selfTestFailed(selfTest.message ?? selfTest.code)}
          </p>
        )}
        {feedback && (
          <p
            className="note"
            style={{ color: feedback.tone === 'error' ? 'var(--priority)' : '#5f7256' }}
          >
            {feedback.text}
          </p>
        )}
      </section>

      <section className="settings-subsection">
        <h2 className="settings-subsection__title">{t.settings.chrome.steps.title}</h2>
        <ol className="chrome-steps">
          <li>{t.settings.chrome.steps.open}</li>
          <li>{t.settings.chrome.steps.devMode}</li>
          <li>
            <span>{t.settings.chrome.steps.load}</span>
            {status?.extensionDir ? (
              <code className="chrome-path">{status.extensionDir}</code>
            ) : (
              <span className="note"> {t.settings.chrome.steps.notBuilt}</span>
            )}
          </li>
          <li>{t.settings.chrome.steps.pin}</li>
        </ol>
        <p className="note">{t.settings.chrome.steps.reload}</p>
      </section>

      <section className="settings-subsection">
        <h2 className="settings-subsection__title">{t.settings.chrome.security.title}</h2>
        <p className="note">{t.settings.chrome.security.body}</p>
      </section>
    </div>
  )
}

function ImportFailure({ reason }: { reason: BookmarkPreviewFailure }) {
  const { t } = useI18n()
  return (
    <div className="browser-import__error" role="alert">
      <strong>{t.settings.browser.error.title}</strong>
      <p>{t.settings.browser.error[reason]}</p>
    </div>
  )
}

function bookmarkRootLabel(kind: BookmarkRootKind, t: ReturnType<typeof useI18n>['t']): string {
  if (kind === 'bookmark_bar') return t.browser.bookmarks.roots.bookmarkBar
  if (kind === 'synced') return t.browser.bookmarks.roots.synced
  return t.browser.bookmarks.roots.other
}

/** 设备同步：启用 → 扫码配对 → 设备管理 → 冲突。 */
function SyncSection() {
  const { t, formatDateTime } = useI18n()
  const [status, setStatus] = useState<SyncStatus | null>(null)
  const [conflicts, setConflicts] = useState<SyncConflictItem[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 正在确认撤销的设备：撤销与「撤销并清空」是两个不同后果，不能一个按钮带过。 */
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [revokeNote, setRevokeNote] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())

  /**
   * 请求代次：`sync:changed` 可能连续触发多次刷新，`status()` 与
   * `conflicts()` 是两次独立 await。没有代次保护时，先发起的慢请求
   * 后返回，会用旧设备列表覆盖刚撤销后的新状态（表现为「撤销了但还在」）。
   */
  const refreshSeq = useRef(0)

  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current
    try {
      const nextStatus = await api.sync.status()
      const nextConflicts = await api.sync.conflicts()
      if (seq !== refreshSeq.current) return // 已被更新的请求超越，丢弃
      setStatus(nextStatus)
      setConflicts(nextConflicts)
    } catch (cause) {
      if (seq !== refreshSeq.current) return
      setError((cause as Error).message)
    }
  }, [])

  useEffect(() => {
    void refresh()
    const off = api.sync.onChanged(() => void refresh())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => {
      off()
      window.clearInterval(timer)
    }
  }, [refresh])

  /**
   * 撤销配对。`wipe` 为真时先清空同步实体，再撤销授权。
   *
   * 顺序不能反：撤销之后这台设备的 token 立即失效，虽然本机 IPC 不受影响，
   * 但语义上应当「先处置数据、再断开授权」——中途失败时用户还能重试，
   * 而不是面对一台已经断开、内容却还在的机器。
   */
  async function confirmRevoke(id: string, wipe: boolean): Promise<void> {
    setBusy(true)
    setError(null)
    setRevokeNote(null)
    try {
      if (wipe) {
        const result = await api.sync.wipeData()
        setRevokeNote(
          t.sync.devices.wiped(
            result.records,
            result.tags,
            result.canvases,
            result.beans,
            result.brews,
            result.tastings,
            result.coffeeLogs,
            result.mediaFiles
          )
        )
      }
      setStatus(await api.sync.revokeDevice(id))
      setRevokingId(null)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function toggleSync(enabled: boolean): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      setStatus(await api.sync.enable(enabled))
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function startPairing(): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      setStatus(await api.sync.startPairing())
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const pairingActive = status?.pairing != null
  const remainingSeconds = status?.pairing
    ? Math.max(0, Math.ceil((status.pairing.expiresAt - now) / 1000))
    : 0

  return (
    <div className="settings-section">
      <h2 className="settings-section__title">{t.settings.nav.sync}</h2>
      <p className="settings-lead">{t.sync.headline}</p>

      <div className="row" style={{ gap: 12, marginBottom: 14, flexWrap: 'wrap' }}>
        <button
          className={status?.enabled ? 'button' : 'button button--primary'}
          disabled={busy}
          onClick={() => void toggleSync(!status?.enabled)}
        >
          {status?.enabled ? t.sync.disable : t.sync.enable}
        </button>
        {status?.enabled && (
          <button
            className="button button--primary"
            // 服务没起来时不能给用户一个「点得动但一定失败」的配对入口。
            disabled={busy || pairingActive || !status.running}
            onClick={() => void startPairing()}
          >
            {t.sync.pairNew}
          </button>
        )}
        {status?.running && (
          <span className="note mono">
            {t.sync.running(status.port ?? 0, status.addresses[0] ?? '—')}
          </span>
        )}
        {status?.enabled && !status.running && (
          <span className="error">
            {status.startError ? t.sync.startFailedDetail(status.startError) : t.sync.startFailed}
          </span>
        )}
      </div>

      {/* 部分网卡失败不拦服务，但必须让用户看见「少了一个地址」的事实。 */}
      {status?.running && status.failedAddresses.length > 0 && (
        <div className="note" style={{ marginBottom: 12 }}>
          <div>{t.sync.partialBind(status.failedAddresses.length)}</div>
          <div className="mono" style={{ opacity: 0.8 }}>
            {status.failedAddresses.map((item) => `${item.address} — ${item.reason}`).join(' · ')}
          </div>
        </div>
      )}

      {error && (
        <div className="error" style={{ marginBottom: 12 }}>
          {error}
        </div>
      )}

      {/* 宽度要让右侧说明有正常阅读宽度：移动设备文案比旧的「iPhone」长，
          360px 会把中英文都挤成 7～8 行的窄条。 */}
      {status?.pairing && (
        <div className="panel" style={{ maxWidth: 440, marginBottom: 20 }}>
          <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
            <img
              src={status.pairing.qrDataUrl}
              alt={t.sync.pairing.alt}
              width={148}
              height={148}
              style={{ borderRadius: 10, border: '1px solid var(--hairline)' }}
            />
            <div className="stack" style={{ flex: 1 }}>
              <span className="overline" style={{ margin: 0 }}>
                {t.sync.pairing.scanHint}
              </span>
              <div className="note">{t.sync.pairing.instructions}</div>
              <div className="mono" style={{ fontSize: 12, color: 'var(--roast)' }}>
                {t.sync.pairing.expiresIn(
                  `${Math.floor(remainingSeconds / 60)}:${String(remainingSeconds % 60).padStart(2, '0')}`
                )}
              </div>
              <button className="button button--ghost" onClick={() => void startPairing()}>
                {t.sync.pairing.regenerate}
              </button>
            </div>
          </div>
        </div>
      )}

      <span className="overline">{t.sync.devices.title}</span>
      {status?.devices.length === 0 ? (
        <div className="empty">{t.sync.devices.empty}</div>
      ) : (
        <div className="list" style={{ maxWidth: 420 }}>
          {status?.devices.map((device) => (
            <div
              key={device.id}
              className="list-item"
              style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}
            >
              <div className="row row--between">
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span className="list-item__title">{device.name}</span>
                  <span className="list-item__meta">
                    <span className="mono">{device.id}</span>
                    {device.lastSyncAt && (
                      <span>{t.sync.devices.lastSync(formatDateTime(device.lastSyncAt))}</span>
                    )}
                  </span>
                </span>
                {revokingId !== device.id && (
                  <button
                    className="button button--danger"
                    disabled={busy}
                    onClick={() => {
                      setRevokeNote(null)
                      setRevokingId(device.id)
                    }}
                  >
                    {t.sync.devices.revoke}
                  </button>
                )}
              </div>

              {/* 「撤销」与「撤销并清空」后果不同，分两个按钮，不塞进一个确认框。 */}
              {revokingId === device.id && (
                <div className="stack" style={{ gap: 8 }}>
                  <span className="note" style={{ margin: 0 }}>
                    {t.sync.devices.revokeExplain}
                  </span>
                  <div className="row" style={{ flexWrap: 'wrap' }}>
                    <button
                      className="button button--ghost"
                      disabled={busy}
                      onClick={() => setRevokingId(null)}
                    >
                      {t.sync.devices.cancel}
                    </button>
                    <button
                      className="button"
                      disabled={busy}
                      onClick={() => void confirmRevoke(device.id, false)}
                    >
                      {t.sync.devices.revokeOnly}
                    </button>
                    <button
                      className="button button--danger"
                      disabled={busy}
                      onClick={() => void confirmRevoke(device.id, true)}
                    >
                      {t.sync.devices.revokeAndWipe}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {revokeNote && (
        <div className="note" style={{ color: 'var(--sage)' }}>
          {revokeNote}
        </div>
      )}

      <div className="hairline" />
      <span className="overline">
        {conflicts.length > 0 ? t.sync.conflicts.titleWithCount(conflicts.length) : t.sync.conflicts.title}
      </span>
      {conflicts.length === 0 ? (
        <div className="note">{t.sync.conflicts.empty}</div>
      ) : (
        <div className="stack" style={{ maxWidth: 520 }}>
          {conflicts.map((conflict) => (
            <div key={conflict.id} className="panel">
              <div className="row row--between" style={{ marginBottom: 8 }}>
                <span style={{ fontWeight: 500, fontSize: 13 }}>
                  {conflict.entityType} · {conflict.remoteSummary}
                </span>
                <span className="note mono" style={{ fontSize: 10 }}>
                  {formatDateTime(conflict.createdAt)}
                </span>
              </div>
              {conflict.remoteOperation === 'delete' && (
                <div className="note" style={{ marginBottom: 8 }}>
                  {t.sync.conflicts.deleteExplain}
                </div>
              )}
              <div className="row" style={{ flexWrap: 'wrap' }}>
                <button
                  className="button"
                  onClick={async () => {
                    setStatus(await api.sync.resolveConflict(conflict.id, 'local'))
                    setConflicts(await api.sync.conflicts())
                  }}
                >
                  {t.sync.conflicts.keepLocal}
                </button>
                <button
                  className="button button--primary"
                  onClick={async () => {
                    // 接受「手机端删除」是不可逆的：先确认，再落库。
                    if (conflict.remoteOperation === 'delete') {
                      const confirmed = await confirmAction({
                        title: t.sync.conflicts.deleteTitle,
                        description: t.sync.conflicts.deleteBody,
                        confirmLabel: t.sync.conflicts.acceptDelete,
                        cancelLabel: t.common.cancel,
                        tone: 'danger'
                      })
                      if (!confirmed) return
                    }
                    setStatus(await api.sync.resolveConflict(conflict.id, 'remote'))
                    setConflicts(await api.sync.conflicts())
                  }}
                >
                  {conflict.remoteOperation === 'delete'
                    ? t.sync.conflicts.acceptDelete
                    : t.sync.conflicts.acceptRemote}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * AI 连接（MCP）：创建客户端 → 勾选 scope → 一次性展示 token → 复制配置 → 撤销。
 *
 * 诚实性原则：Bridge 是否在跑、socket 在哪、MCP 入口路径是什么，都直接显示
 * 真实值；明文 token 只在创建成功的那一次出现在这个组件里，关闭即不可再取。
 */
function McpSection() {
  const { t, formatDateTime } = useI18n()
  const [clients, setClients] = useState<McpClientInfo[]>([])
  const [status, setStatus] = useState<McpBridgeStatus | null>(null)
  /** 入口路径与数据目录都齐了才谈得上生成配置。 */
  const configTarget = configTargetFrom(status)
  const [name, setName] = useState('')
  // 默认跟随预设第一档（全量）：装 Agent 是为了让它干活，不是让人先勾权限。
  const [scopes, setScopes] = useState<McpScope[]>([...MCP_SCOPE_PRESETS[0].scopes])
  const openAgentOnboarding = useAppStore((state) => state.openAgentOnboarding)
  const [created, setCreated] = useState<McpClientCreated | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copyNote, setCopyNote] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const [nextClients, nextStatus] = await Promise.all([api.mcp.listClients(), api.mcp.bridgeStatus()])
      setClients(nextClients)
      setStatus(nextStatus)
      setError(null)
    } catch (loadError) {
      setError(errorMessage(loadError))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const toggleScope = (scope: McpScope): void => {
    setScopes((previous) =>
      previous.includes(scope) ? previous.filter((item) => item !== scope) : [...previous, scope]
    )
  }

  const create = async (): Promise<void> => {
    if (!name.trim() || scopes.length === 0) return
    setBusy(true)
    try {
      const result = await api.mcp.createClient({ name: name.trim(), scopes })
      setCreated(result)
      setName('')
      setCopyNote(null)
      await load()
    } catch (createError) {
      setError(errorMessage(createError))
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (id: string): Promise<void> => {
    setBusy(true)
    try {
      await api.mcp.revokeClient(id)
      setRevokingId(null)
      await load()
    } catch (revokeError) {
      setError(errorMessage(revokeError))
    } finally {
      setBusy(false)
    }
  }

  const copy = async (text: string, label: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setCopyNote(label)
    } catch {
      setCopyNote(t.common.copyFailed)
    }
  }

  return (
    <div className="settings-section">
      <h2 className="settings-section__title">{t.settings.nav.mcp}</h2>
      <p className="settings-lead">{t.mcp.headline}</p>
      <button className="button" style={{ marginBottom: 10 }} onClick={openAgentOnboarding}>
        {t.mcp.reopenGuide}
      </button>
      <p className="note" style={{ marginBottom: 8 }}>
        {t.mcp.intro}
      </p>
      <div className="settings-code mono" style={{ marginBottom: 14 }}>
        {status?.running
          ? t.mcp.bridge.running(status.socketPath ?? '—')
          : t.mcp.bridge.stopped}
        {status && !status.platformSupported ? t.mcp.bridge.unsupported : ''}
      </div>

      {error && <div className="field-hint field-hint--error">{error}</div>}

      {created ? (
        <div className="panel" style={{ marginBottom: 20 }}>
          <span className="overline" style={{ marginTop: 0 }}>
            {t.mcp.created.title(created.name)}
          </span>
          <div className="note" style={{ margin: '8px 0' }}>
            <span className="mono" style={{ wordBreak: 'break-all', fontSize: 11 }}>
              {created.token}
            </span>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
            <button className="button" onClick={() => void copy(created.token, t.mcp.created.copyToken)}>
              {t.mcp.created.copyToken}
            </button>
            <button
              className="button"
              onClick={() => void copy(configTarget ? codexConfig(configTarget, created.token) : '', t.mcp.created.copyCodex)}
            >
              {t.mcp.created.copyCodex}
            </button>
            <button
              className="button"
              onClick={() => void copy(configTarget ? workbuddyConfig(configTarget, created.token) : '', t.mcp.created.copyWorkBuddy)}
            >
              {t.mcp.created.copyWorkBuddy}
            </button>
            <button className="button button--ghost" onClick={() => setCreated(null)}>
              {t.mcp.created.dismiss}
            </button>
          </div>
          {copyNote && <div className="field-hint field-hint__ok">{copyNote}</div>}
          <pre
            className="note mono"
            style={{ fontSize: 10, whiteSpace: 'pre-wrap', background: 'rgba(0,0,0,0.03)', padding: 10 }}
          >
            {configTarget ? codexConfig(configTarget, created.token) : ''}
          </pre>
        </div>
      ) : (
        <div className="panel" style={{ marginBottom: 20 }}>
          <span className="overline" style={{ marginTop: 0 }}>
            {t.mcp.create.title}
          </span>
          <div className="settings-form-row">
            <div className="field">
              <label htmlFor="mcp-client-name">{t.mcp.create.name}</label>
              <input
                id="mcp-client-name"
                value={name}
                placeholder={t.mcp.create.namePlaceholder}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <button
              className="button button--primary"
              disabled={busy || !name.trim() || scopes.length === 0}
              onClick={() => void create()}
            >
              {t.mcp.create.submit}
            </button>
          </div>
          <div className="note" style={{ marginTop: 10 }}>
            {MCP_SCOPE_GROUPS.map((group) => (
              <div key={group.group} className="scope-group">
                <span className="scope-group__label">{t.mcp.create.scopeGroup[group.group]}</span>
                {group.scopes.map((scope) => (
                  <label key={scope} className="scope-option">
                    <input
                      type="checkbox"
                      checked={scopes.includes(scope)}
                      onChange={() => toggleScope(scope)}
                    />
                    <span className="mono" style={{ fontSize: 10 }}>
                      {scope}
                    </span>
                  </label>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      <span className="overline">{t.mcp.clients.title}</span>
      {clients.length === 0 ? (
        <div className="note" style={{ marginTop: 6 }}>
          {t.mcp.clients.empty}
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 10, marginTop: 8 }}>
          {clients.map((client) => {
            const revoked = client.revokedAt !== null
            return (
              <div key={client.id} className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>
                    {client.name}
                    {revoked && <span className="note">{t.mcp.clients.revoked}</span>}
                  </div>
                  <div className="mono" style={{ fontSize: 10, opacity: 0.7 }}>
                    {client.scopes.join(' · ')}
                  </div>
                  <div className="note" style={{ fontSize: 10 }}>
                    {t.mcp.clients.lastUsed(
                      client.lastUsedAt ? formatDateTime(client.lastUsedAt) : t.common.never
                    )}
                  </div>
                </div>
                {!revoked &&
                  (revokingId === client.id ? (
                    <button
                      className="button button--danger"
                      disabled={busy}
                      onClick={() => void revoke(client.id)}
                    >
                      {t.mcp.clients.revokeConfirm}
                    </button>
                  ) : (
                    <button className="button button--ghost" onClick={() => setRevokingId(client.id)}>
                      {t.mcp.clients.revoke}
                    </button>
                  ))}
              </div>
            )
          })}
        </div>
      )}

      <div className="hairline" />
      <details className="settings-details">
        <summary>{t.mcp.local.title}</summary>
        <div className="note" style={{ fontSize: 10, lineHeight: 1.9 }}>
          {t.mcp.local.entry}：<span className="mono">{status?.mcpEntryPath ?? '—'}</span>
          <br />
          {t.mcp.local.dataDir}：<span className="mono">{status?.userDataDir ?? '—'}</span>
          <br />
          {t.mcp.local.command}：<span className="mono">node {status?.mcpEntryPath ?? '<out/mcp/stdio.mjs>'}</span>
          <br />
          {t.mcp.local.buildHint('pnpm mcp:build')}
        </div>
        {status && (
          <button
            className="button"
            style={{ marginTop: 8 }}
            onClick={() =>
              void copy(
                `node ${status.mcpEntryPath}\nuser-data: ${status.userDataDir}\nbridge: ${status.socketPath ?? 'n/a'} (v${status.protocolVersion})`,
                t.mcp.local.copyInfo
              )
            }
          >
            {t.mcp.local.copyInfo}
          </button>
        )}
      </details>

      {/* 远程设备与云端 AI 授权已移入「账户与连接」（R2K4）；这里只保留本地 MCP Bridge。 */}
    </div>
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/** 本地工作区（AI Card Workspace Bridge Phase 1）：登记列表 + 添加 / 重命名 / 移除授权。 */
function WorkspaceSection() {
  const { t } = useI18n()
  const [workspaces, setWorkspaces] = useState<LocalWorkspace[]>([])
  const [loaded, setLoaded] = useState(false)
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setWorkspaces(await api.localWorkspace.list())
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoaded(true)
    }
  }, [])

  useEffect(() => {
    void refresh()
    return api.app.onChanged((domain) => {
      if (domain === 'localWorkspaces') void refresh()
    })
  }, [refresh])

  const add = async (): Promise<void> => {
    setAdding(true)
    setError(null)
    try {
      const result = await api.localWorkspace.add()
      if (!result.ok && !result.canceled && result.error) setError(result.error)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setAdding(false)
    }
  }

  const rename = async (workspace: LocalWorkspace): Promise<void> => {
    const name = window.prompt(t.settings.workspace.renamePrompt, workspace.name)
    if (!name || name.trim() === workspace.name) return
    try {
      await api.localWorkspace.rename(workspace.id, name)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  const remove = async (workspace: LocalWorkspace): Promise<void> => {
    const confirmed = await confirmAction({
      title: t.settings.workspace.removeConfirmTitle,
      description: t.settings.workspace.removeConfirmBody(workspace.name),
      confirmLabel: t.settings.workspace.remove,
      cancelLabel: t.common.cancel
    })
    if (!confirmed) return
    try {
      await api.localWorkspace.remove(workspace.id)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  return (
    <div className="settings-section">
      <h2 className="settings-section__title">{t.settings.workspace.title}</h2>
      <p className="settings-lead">{t.settings.workspace.subtitle}</p>

      <div className="stack">
        <p className="note">{t.settings.workspace.addHint}</p>
        <button type="button" className="button button--primary" disabled={adding} onClick={() => void add()}>
          ＋ {t.settings.workspace.add}
        </button>
        {error && <p className="error">{error}</p>}
      </div>

      {loaded && workspaces.length === 0 && <p className="empty">{t.settings.workspace.empty}</p>}
      {workspaces.length > 0 && (
        <div className="list">
          {workspaces.map((workspace) => (
            <div key={workspace.id} className="list-item" data-testid="workspace-row">
              <div className="list-item__main">
                <span className="list-item__title">{workspace.name}</span>
                <span className="list-item__meta" title={workspace.absolutePath}>
                  {t.settings.workspace.pathLabel}: {workspace.absolutePath}
                </span>
                <span className="list-item__meta">
                  {t.settings.workspace.statusLabel}:{' '}
                  <span data-available={workspace.availability === 'available'}>
                    {workspace.availability === 'available'
                      ? t.settings.workspace.available
                      : t.settings.workspace.missing}
                  </span>
                </span>
              </div>
              <div className="row">
                <button type="button" className="button button--ghost" onClick={() => void rename(workspace)}>
                  {t.settings.workspace.rename}
                </button>
                <button type="button" className="button" onClick={() => void remove(workspace)}>
                  {t.settings.workspace.remove}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
