import { useCallback, useEffect, useState } from 'react'
import type {
  RemoteConfirmFailure,
  RemoteDiagnosis,
  RemoteScope,
  RemoteStatus
} from '@shared/contracts/remote'
import { useI18n } from '../../i18n'
import { api } from '../../shared/api'
import { REMOTE_ACCESS_VISIBLE } from '../../shared/feature-visibility'
import { formatLastError, shouldHighlightLastError } from './remote-error-view'
import {
  EMPTY_CONTROL_VIEW,
  mergeControlView,
  viewFromResult,
  type ControlView
} from './remote-write-control-view'
import { REMOTE_WRITE_CONTRACT_VERSION } from '@shared/contracts/remote-write'
import type { RemoteWriteContractState } from '@shared/contracts/remote-write'
import {
  canResumeConnection,
  describeGrantScope,
  panelActionVisible,
  remoteAccessPanelMode,
  shouldAlertStateProblem,
  shouldAlertSwitchPersist,
  type RemoteAccessPanelMode
} from './remote-safety-view'
import {
  canStartPairing,
  isPairingBusy,
  pairingBlocker,
  pairingButtonLabelKey,
  pairingNoticeOf
} from './remote-pairing-view'

/**
 * 设置页「远程访问」面板。
 *
 * 展示的是**安全状态**，不是控制台：
 *
 * - 没有任何 device_token / 私钥 / claim_secret；
 * - 没有请求参数与结果；
 * - 没有 `remote:call` 之类的「手动触发一次远程工具」按钮。
 *
 * 开启开关必须经过一次**明确的授权范围确认**——因为用户一旦打开，云端 AI
 * 就能读他的记录、豆子与画布。默认是关闭的。
 */

export function RemoteAccessPanel({
  mode = 'full',
  accountState = 'signed-in'
}: {
  /**
   * - `full`：完整面板（配对 / 诊断 / 忘记设备 / 开关全都有）；
   * - `safety`：**产品入口隐藏期间**的保底面板——只有状态与关闭入口。
   *   不提供开启、配对、诊断、忘记设备：那些属于完整功能面，等
   *   `REMOTE_ACCESS_VISIBLE` 放开；这里只保证「已开启的远程访问永远
   *   关得掉、看得见真实状态」。
   */
  mode?: RemoteAccessPanelMode
  /** 账户态来自 AccountSection 订阅的 AccountSnapshot；只用于展示与按钮可用性。 */
  accountState?: 'signed-out' | 'pending' | 'signed-in'
}): React.JSX.Element {
  const { t, formatDateTime } = useI18n()
  const [status, setStatus] = useState<RemoteStatus | null>(null)
  /** P2-B2B-5.3C.1：控制面四态（unknown 表示“无法确认”，不是“已关闭”）。 */
  const [control, setControl] = useState<ControlView>(EMPTY_CONTROL_VIEW)
  const [diagnosis, setDiagnosis] = useState<RemoteDiagnosis | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** 开启前的范围确认。null = 未在确认流程中。 */
  /**
   * 配对动作的进行态。用一个字段而不是两个布尔：同一时刻只可能有一个动作
   * 在跑，分开存就会出现「确认中点取消」这种不该有的组合。
   */
  const [pairingAction, setPairingAction] = useState<'confirm' | 'cancel' | null>(null)
  /**
   * P2-B2B-5.5A：撤销语义知情确认。`null` = 还没读到（不要当成「已确认」，
   * 也不要当成「未确认」——读取失败时界面既不显示确认入口，也不会放行启用，
   * 因为放行由主进程判定）。
   */
  const [contract, setContract] = useState<RemoteWriteContractState | null>(null)
  const [consentOpen, setConsentOpen] = useState(false)
  const [consentChecked, setConsentChecked] = useState(false)
  const [consentBusy, setConsentBusy] = useState(false)
  const [pendingEnable, setPendingEnable] = useState(false)
  const [pairingNotice, setPairingNotice] = useState<
    | { kind: 'done' }
    | { kind: 'cancelled'; revoked: boolean }
    | { kind: 'failed'; reason: RemoteConfirmFailure }
    | null
  >(null)

  const load = useCallback(async () => {
    try {
      setStatus(await api.remote.status())
      setError(null)
      // 控制面单独一次只读查询：失败只影响这一块（显示 UNKNOWN），
      // 不与「远程访问本身的状态」混在同一个 error 里。
      try {
        const fetched = viewFromResult(await api.remoteWrite.control())
        setControl((prev) => mergeControlView(prev, fetched))
      } catch {
        setControl((prev) =>
          mergeControlView(prev, viewFromResult({ ok: false, reason: 'unavailable' }))
        )
      }
      // 确认状态同样是独立只读查询：读失败就保持 null（界面不显示确认入口），
      // 但**绝不**把它当成已确认——`enable()` 在失败时照样会被主进程拒绝。
      try {
        setContract(await api.remoteWrite.contract())
      } catch {
        setContract(null)
      }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError))
    }
  }, [])

  useEffect(() => {
    void load()
    // 主进程是唯一事实来源：状态变化一律由它广播。
    return api.remote.onChanged((next) => setStatus(next))
  }, [load])

  const run = async (action: () => Promise<RemoteStatus>): Promise<void> => {
    setBusy(true)
    try {
      setStatus(await action())
      setError(null)
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError))
    } finally {
      setBusy(false)
    }
  }

  const enable = async (): Promise<void> => {
    // R2K5：恢复连接就是一次明确的本地连接意愿操作，**不再**弹旧 Scope
    // 授权对话框（那是 Cloud MCP OAuth 的事，与此无关）。
    //
    // P2-B2B-5.5A：但撤销语义必须逐版本确认。未确认时把点击转成「阅读并
    // 确认」流程，而不是让它静默失败——主进程仍然会独立拒绝（双保险）。
    if (contract !== null && !contract.accepted) {
      setPendingEnable(true)
      setConsentChecked(false)
      setConsentOpen(true)
      return
    }
    await run(() => api.remote.enable())
  }

  /**
   * 确认撤销限制。只有确认成功、且用户原本就是在点「开启」，才继续 enable。
   *
   * 确认本身是主进程落盘的动作：这里拿回的 `accepted` 是磁盘上的真实结果，
   * 不是本地的一个布尔。写盘失败时它仍是 false，界面必须停在弹窗里。
   */
  const acceptContract = async (): Promise<void> => {
    setConsentBusy(true)
    try {
      const next = await api.remoteWrite.acceptContract()
      setContract(next)
      if (!next.accepted) {
        setError(copy.contractSaveFailed)
        return
      }
      setConsentOpen(false)
      if (pendingEnable) {
        setPendingEnable(false)
        await run(() => api.remote.enable())
      }
    } catch (acceptError) {
      setError(acceptError instanceof Error ? acceptError.message : String(acceptError))
    } finally {
      setConsentBusy(false)
    }
  }

  /**
   * 撤回确认：清掉版本化记录并把远程访问暂停。
   *
   * 这不是「再点一次同意」的对称操作——撤回之后 `enable()` 会被拒绝，
   * 直到用户重新读完并确认。主进程同时会 addPause('user')。
   */
  const revokeContract = async (): Promise<void> => {
    setConsentBusy(true)
    try {
      setContract(await api.remoteWrite.revokeContract())
      setStatus(await api.remote.status())
    } catch (revokeError) {
      setError(revokeError instanceof Error ? revokeError.message : String(revokeError))
    } finally {
      setConsentBusy(false)
    }
  }

  const loadDiagnosis = async (): Promise<void> => {
    setBusy(true)
    try {
      setDiagnosis(await api.remote.diagnose())
    } catch (diagnoseError) {
      setError(diagnoseError instanceof Error ? diagnoseError.message : String(diagnoseError))
    } finally {
      setBusy(false)
    }
  }

  /**
   * 配对新设备：只发起注册。
   *
   * 刻意**不**在这里确认、也不在这里开开关——注册只产生一台 pending 设备，
   * 用户还需要一步「确认信任这台设备」，远程访问开关也必须由他自己打开。
   */
  const startPairing = async (): Promise<void> => {
    setPairingNotice(null)
    setBusy(true)
    try {
      await api.remote.register()
      setError(null)
    } catch (registerError) {
      setError(registerError instanceof Error ? registerError.message : String(registerError))
    } finally {
      setBusy(false)
    }
  }

  const confirmPairing = async (): Promise<void> => {
    setPairingAction('confirm')
    setPairingNotice(null)
    try {
      const result = await api.remote.confirmRegistration()
      setStatus(result.status)
      // `ok` 只在主进程完成凭据落盘后才为 true（见 remote-pairing-view）。
      setPairingNotice(pairingNoticeOf(result))
      setError(null)
    } catch (confirmError) {
      setError(confirmError instanceof Error ? confirmError.message : String(confirmError))
    } finally {
      setPairingAction(null)
    }
  }

  const cancelPairing = async (): Promise<void> => {
    setPairingAction('cancel')
    setPairingNotice(null)
    try {
      const result = await api.remote.cancelRegistration()
      setStatus(result.status)
      // 本地取消一定成功；`revoked` 表示云端那台 pending 设备是否也撤掉了。
      setPairingNotice({ kind: 'cancelled', revoked: result.revoked })
      setError(null)
    } catch (cancelError) {
      setError(cancelError instanceof Error ? cancelError.message : String(cancelError))
    } finally {
      setPairingAction(null)
    }
  }

  const copy = t.settings.remote

  // 暂停原因 → 用户文案。**只展示**：能不能连由主进程 connectIntent() 决定。
  const pauseReasonCopy: Record<RemoteStatus['pauseReasons'][number], string> = {
    user: copy.pauseReasonUser,
    session: copy.pauseReasonSession,
    security: copy.pauseReasonSecurity
  }

  return (
    <section className="settings-subsection">
      <h2 className="settings-subsection__title">{copy.title}</h2>
      <p className="settings-lead">{mode === 'safety' ? copy.safetyLead : copy.lead}</p>

      {error && <p className="settings-error">{error}</p>}

      {/*
        P2-B2B-5.5A：未确认当前版本的撤销限制时，开关不可直接点。
        这里只提供「查看并确认」入口——确认本身是主进程落盘的动作。
      */}
      {contract !== null && !contract.accepted && (
        <div className="settings-callout" data-testid="remote-write-contract-required">
          <p className="settings-callout__title">{copy.contractCalloutTitle}</p>
          <p className="settings-callout__body">{copy.contractCalloutBody}</p>
          <button
            className="button"
            disabled={busy}
            onClick={() => {
              setPendingEnable(false)
              setConsentChecked(false)
              setConsentOpen(true)
            }}
          >
            {copy.contractCalloutAction}
          </button>
        </div>
      )}

      {/* ---- 开关 ---- */}
      <div className="settings-row">
        <div className="settings-row__text">
          <span className="settings-row__label">{copy.toggle}</span>
          <span className="settings-row__hint">
            {status?.enabled ? copy.toggleOnHint : copy.toggleOffHint}
          </span>
        </div>
        {/*
          安全面板只在开着时提供「关闭」按钮：开启属于完整功能面
          （要走范围确认），等 REMOTE_ACCESS_VISIBLE 放开；关掉之后
          闩锁继续显示「已关闭」的真实状态，而不是整块消失。
          模式边界统一走 panelActionVisible：safety 只放行 close。
        */}
        {panelActionVisible({ mode, action: status?.enabled ? 'close' : 'enable' }) && (
          <button
            className="button"
            disabled={
              busy || !status || (!status.enabled && !canResumeConnection(status))
            }
            data-variant={status?.enabled ? 'danger' : 'primary'}
            onClick={() => {
              if (status?.enabled) void run(() => api.remote.disable())
              else void enable()
            }}
          >
            {status?.enabled ? copy.disable : copy.enable}
          </button>
        )}
      </div>

      {/*
        P2-B2B-5.5A：确认是可撤回的。撤回 = 清记录 + 暂停远程访问，
        之后必须重新确认才能再启用。
      */}
      {contract?.accepted && (
        <p className="settings-callout__body" data-testid="remote-write-contract-accepted">
          {copy.contractAcceptedNote}{' '}
          <button className="button" disabled={consentBusy} onClick={() => void revokeContract()}>
            {copy.contractRevoke}
          </button>
        </p>
      )}

      {/* ---- 当前状态 ---- */}
      {status && (
        <dl className="settings-facts">
          <div>
            <dt>{copy.state}</dt>
            <dd>{copy.states[status.linkState]}</dd>
          </div>
          <div>
            <dt>{copy.device}</dt>
            <dd>{status.deviceId ?? copy.notPaired}</dd>
          </div>
          <div>
            <dt>{copy.boundUser}</dt>
            <dd>{status.boundUserId ?? copy.noUser}</dd>
          </div>
          <div>
            <dt>{copy.serviceable}</dt>
            <dd>
              {status.serviceable
                ? copy.yes
                : `${copy.no}${status.unserviceableReason ? ` (${copy.reasons[status.unserviceableReason]})` : ''}`}
            </dd>
          </div>
          <div>
            <dt>{copy.lastActive}</dt>
            <dd>{status.lastPongAt ? formatDateTime(status.lastPongAt) : copy.never}</dd>
          </div>
          {/* 最近错误：主进程 `RemoteStatus.lastError`，成功握手后被清空。
              空状态显示「无」，绝不显示 null / undefined。 */}
          <div data-testid="remote-last-error">
            <dt>{copy.lastError}</dt>
            <dd>{formatLastError(status.lastError, copy.noError)}</dd>
          </div>
          <div>
            <dt>{copy.reconnectAttempt}</dt>
            <dd>{status.reconnectAttempt}</dd>
          </div>
        </dl>
      )}

      {/* ---- P2-B2B-5.3C.1：远程写入控制面（Kill Switch 的只读投影） ---- */}
      <div
        className="settings-callout"
        data-tone={
          control.state === 'disabled'
            ? 'danger'
            : control.state === 'draining' || control.state === 'unknown'
              ? 'warning'
              : undefined
        }
        data-testid="remote-write-control"
        data-state={control.state}
      >
        <p className="settings-callout__title">{copy.controlTitle}</p>
        <p className="settings-callout__body">
          {control.state === 'enabled'
            ? copy.controlEnabled
            : control.state === 'draining'
              ? copy.controlDraining
              : control.state === 'disabled'
                ? copy.controlDisabled
                : copy.controlUnknown}
        </p>
        {/*
          P2-B2B-5.5A：DRAINING / DISABLED 必须带一句解释——这两态的短文案
          只说「停止签发新授权」，不足以说明「旧事务仍可能提交」。
        */}
        {(control.state === 'draining' || control.state === 'disabled') && (
          <p className="settings-callout__body" data-testid="remote-write-control-note">
            {control.state === 'draining' ? copy.controlDrainingNote : copy.controlDisabledNote}
          </p>
        )}
        <p className="settings-callout__body">
          {[
            control.state !== 'unknown' && control.outstanding !== null
              ? copy.controlOutstanding(control.outstanding)
              : null,
            control.generation !== null ? copy.controlGeneration(control.generation) : null,
            control.syncedAtMs === null
              ? copy.controlNeverSynced
              : copy.controlLastSync(formatDateTime(control.syncedAtMs))
          ]
            .filter((part): part is string => part !== null)
            .join(' · ')}
        </p>
        {control.state === 'unknown' && control.reasonKey && (
          <p className="settings-callout__body">
            {control.reasonKey === 'unauthorized'
              ? copy.controlReasonUnauthorized
              : control.reasonKey === 'malformed'
                ? copy.controlReasonMalformed
                : control.reasonKey === 'timeout'
                  ? copy.controlReasonTimeout
                  : copy.controlReasonUnavailable}
          </p>
        )}
      </div>

      {/* ---- 开关落盘失败：唯一一种「内存说关了、磁盘说开着」的分裂状态 ---- */}
      {status && shouldAlertSwitchPersist(status.switchPersistProblem) && (
        <div className="settings-callout" data-tone="warning" data-testid="remote-switch-persist-callout">
          <p className="settings-callout__title">{copy.switchPersistTitle}</p>
          <p className="settings-callout__body">
            {status.switchPersistProblem === 'disable_failed'
              ? copy.switchPersistDisableBody
              : copy.switchPersistEnableBody}
          </p>
        </div>
      )}

      {/* ---- R2K4：暂停原因（来自主进程只读快照，渲染端只展示不推断） ---- */}
      {status && status.pauseReasons.length > 0 && (
        <div className="settings-callout" data-tone="warning" data-testid="remote-pause-reasons">
          <p className="settings-callout__title">{copy.pauseSectionTitle}</p>
          <p className="settings-callout__body">{copy.pauseSectionLead}</p>
          <ul className="settings-callout__body">
            {status.pauseReasons.map((reason) => (
              <li key={reason}>{pauseReasonCopy[reason]}</li>
            ))}
          </ul>
          {status.pauseReasons.includes('user') && (
            <p className="settings-callout__body">{copy.pauseResumeHint}</p>
          )}
        </div>
      )}

      {/* ---- state.json 启动诊断（fail-closed 已保证不连接，这里只解释原因） ---- */}
      {status && shouldAlertStateProblem(status.stateProblem) && (
        <div className="settings-callout" data-tone="warning" data-testid="remote-state-problem-callout">
          <p className="settings-callout__title">{copy.stateProblemTitle}</p>
          <p className="settings-callout__body">
            {status.stateProblem === 'corrupt'
              ? copy.stateProblemCorruptBody
              : copy.stateProblemUnreadableBody}
          </p>
        </div>
      )}

      {/* ---- 最近连接错误（开关开着且确实有错才提示） ---- */}
      {status && shouldHighlightLastError({ enabled: status.enabled, lastError: status.lastError }) && (
        <div className="settings-callout" data-tone="warning" data-testid="remote-last-error-callout">
          <p className="settings-callout__title">{copy.lastError}</p>
          <p className="settings-callout__body">{status.lastError}</p>
          <p className="settings-callout__body">{copy.lastErrorHint}</p>
        </div>
      )}

      {/* ---- 阻塞原因 / 需要重新配对 ---- */}
      {status?.blockedReason && (
        <div className="settings-callout" data-tone="warning">
          <p className="settings-callout__title">{copy.blockedTitle}</p>
          <p className="settings-callout__body">{status.blockedReason}</p>
          {/*
            安全面板禁止解除绑定：这会撤销已绑定设备、要求重新配对——
            属于状态变更操作，只在完整功能面开放（mode === 'full'）。
            边界统一收敛在 panelActionVisible，安全模式只放行 close。
          */}
          {panelActionVisible({ mode, action: 'unbind' }) && status.needsReauth && (
            <div className="settings-row__actions">
              <button className="button" onClick={() => void run(() => api.remote.unbind())} disabled={busy}>
                {copy.unbind}
              </button>
            </div>
          )}
        </div>
      )}

      {/* ---- 授权摘要（逐 Client，不合并） ---- */}
      <div className="settings-block">
        <h3 className="settings-block__title">{copy.grants}</h3>
        {status && status.grants.length > 0 ? (
          <ul className="settings-grant-list">
            {status.grants.map((grant) => (
              <li key={grant.grantCtx}>
                <span className="settings-grant-list__client">{grant.clientName}</span>
                <span className="settings-grant-list__scopes">
                  {grant.scopes.length > 0
                    ? grant.scopes.map((scope) => (
                        <span key={scope} className="settings-grant-scope">
                          <code>{scope}</code>
                          <span>{describeGrantScope(scope, copy.scopeLabels).label}</span>
                        </span>
                      ))
                    : copy.noScopes}
                </span>
                <span className="settings-grant-list__epoch">v{grant.epoch}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="settings-hint">{copy.noGrants}</p>
        )}
      </div>

      {/* ---- 审计告警（进程内计数，重启归零） ---- */}
      {status && status.auditStatus.consecutiveFailures > 0 && (
        <div className="settings-callout" data-tone="danger">
          <p className="settings-callout__title">
            {copy.auditWarning.replace('{count}', String(status.auditStatus.consecutiveFailures))}
          </p>
          <p className="settings-callout__body">
            {copy.auditWarningBody}
            {status.auditStatus.lastFailureAt
              ? ` ${copy.auditLastFailure} ${formatDateTime(status.auditStatus.lastFailureAt)}`
              : ''}
          </p>
          <p className="settings-callout__body">{copy.auditHonesty}</p>
        </div>
      )}

      {/* ---- 配对 / 忘记 / 诊断（完整功能面：安全面板不提供） ---- */}
      {(['pair', 'diagnose', 'forget'] as const).every((action) =>
        panelActionVisible({ mode, action })
      ) && (
        <div className="settings-row__actions">
          <button
            className="button"
            disabled={busy || accountState !== 'signed-in' || !canStartPairing(status)}
            data-testid="remote-register"
            onClick={() => void startPairing()}
          >
            {copy.register}
          </button>
          {accountState !== 'signed-in' && (
            <p className="settings-hint" data-testid="remote-login-required">
              {accountState === 'pending' ? copy.loginPending : copy.loginRequired}
            </p>
          )}
          <button className="button" disabled={busy} onClick={() => void loadDiagnosis()}>
            {copy.diagnose}
          </button>
          <button
            className="button"
            data-variant="danger"
            disabled={busy || !status?.deviceId}
            onClick={() => void run(() => api.remote.forget())}
          >
            {copy.forget}
          </button>
        </div>
      )}

      {/* 禁用「配对新设备」时必须给出**可执行**的下一步，
          否则用户只看到一个点不动的按钮（R5-R3.4.1 §9）。 */}
      {panelActionVisible({ mode, action: 'pair' }) && pairingBlocker(status) === 'in_progress' && (
        <p className="settings-hint" data-testid="remote-pairing-blocker">
          {copy.pairingInProgress}
        </p>
      )}
      {panelActionVisible({ mode, action: 'pair' }) && pairingBlocker(status) === 'already_paired' && (
        <p className="settings-hint" data-testid="remote-pairing-blocker">
          {copy.alreadyPaired}
        </p>
      )}

      {panelActionVisible({ mode, action: 'pair' }) && status?.pendingRegistration && (
        <div className="settings-callout" data-tone="warning" data-testid="remote-pending-device">
          <p className="settings-callout__title">{copy.pendingTitle}</p>
          <p className="settings-callout__body">{copy.pendingLead}</p>
          <dl className="settings-facts">
            <div>
              <dt>{copy.pendingDevice}</dt>
              <dd>{status.pendingRegistration.deviceName}</dd>
            </div>
            <div>
              <dt>{copy.pendingPlatform}</dt>
              <dd>{status.pendingRegistration.platform}</dd>
            </div>
            <div>
              <dt>{copy.pendingAccount}</dt>
              <dd>{status.pendingRegistration.accountLabel ?? copy.pendingAccountUnknown}</dd>
            </div>
            <div>
              <dt>{copy.pendingExpires}</dt>
              <dd>{formatDateTime(status.pendingRegistration.expiresAt)}</dd>
            </div>
          </dl>
          <p className="settings-row__label">{copy.pendingCode}</p>
          <p className="settings-code" data-testid="remote-pending-code">
            {status.pendingRegistration.confirmCode}
          </p>
          <p className="settings-hint">{copy.pendingCodeHint}</p>
          <p className="settings-hint">{copy.pendingTrustHint}</p>
          <div className="settings-row__actions">
            <button
              className="button"
              data-variant="primary"
              data-testid="remote-confirm-device"
              disabled={isPairingBusy(status.pairingPhase, pairingAction)}
              onClick={() => void confirmPairing()}
            >
              {copy[
                pairingButtonLabelKey({
                  phase: status.pairingPhase,
                  confirming: pairingAction === 'confirm'
                })
              ]}
            </button>
            <button
              className="button"
              data-testid="remote-cancel-pairing"
              disabled={isPairingBusy(status.pairingPhase, pairingAction)}
              onClick={() => void cancelPairing()}
            >
              {pairingAction === 'cancel' ? copy.cancellingPairing : copy.cancelPairing}
            </button>
          </div>
        </div>
      )}

      {panelActionVisible({ mode, action: 'pair' }) && pairingNotice && (
        <div
          className="settings-callout"
          data-tone={pairingNotice.kind === 'failed' ? 'danger' : undefined}
          data-testid="remote-pairing-notice"
        >
          {pairingNotice.kind === 'done' && (
            <p className="settings-callout__body">{copy.pairingDone}</p>
          )}
          {pairingNotice.kind === 'cancelled' && (
            <p className="settings-callout__body">
              {pairingNotice.revoked ? copy.pairingRevoked : copy.pairingRevokePending}
            </p>
          )}
          {pairingNotice.kind === 'failed' && (
            <p className="settings-callout__body">{copy.confirmFailures[pairingNotice.reason]}</p>
          )}
        </div>
      )}

      {panelActionVisible({ mode, action: 'diagnose' }) && diagnosis && (
        <div className="settings-block">
          <h3 className="settings-block__title">{copy.diagnose}</h3>
          <dl className="settings-facts">
            <div>
              <dt>{copy.socket}</dt>
              <dd>{diagnosis.socketOpen ? copy.yes : copy.no}</dd>
            </div>
            <div>
              <dt>{copy.inflight}</dt>
              <dd>{diagnosis.inflight}</dd>
            </div>
            <div>
              <dt>{copy.cache}</dt>
              <dd>
                {diagnosis.cacheEntries} / {Math.round(diagnosis.cacheBytes / 1024)} KiB
              </dd>
            </div>
            <div>
              <dt>{copy.lastClose}</dt>
              <dd>
                {diagnosis.lastCloseCode === null
                  ? copy.never
                  : `${diagnosis.lastCloseCode}${diagnosis.lastCloseReason ? ` · ${diagnosis.lastCloseReason}` : ''}`}
              </dd>
            </div>
            {/* 诊断区同样给出最近错误：关掉开关时状态区可能已不再展示它。 */}
            <div data-testid="diagnosis-last-error">
              <dt>{copy.lastError}</dt>
              <dd>{formatLastError(diagnosis.lastError, copy.noError)}</dd>
            </div>
            <div>
              <dt>{copy.reconnectAttempt}</dt>
              <dd>{diagnosis.reconnectAttempt}</dd>
            </div>
          </dl>
        </div>
      )}

      {/*
        P2-B2B-5.5A：启用前的版本化风险确认。
        六个要点直接来自 REMOTE_MCP_WRITE_REVOCATION_CONTRACT.md，
        每一条都对应 5.4 实测到的一个具体边界；删改任何一条都需要升版本号。
      */}
      {consentOpen && (
        <div
          className="settings-modal"
          role="dialog"
          aria-modal="true"
          aria-label={copy.contractTitle}
          data-testid="remote-write-contract-dialog"
        >
          <div className="settings-modal__panel">
            <h3 className="settings-block__title">{copy.contractTitle}</h3>
            <p className="settings-callout__body">{copy.contractIntro}</p>
            <ol className="settings-contract-points">
              <li>{copy.contractPoint1}</li>
              <li>{copy.contractPoint2}</li>
              <li>{copy.contractPoint3}</li>
              <li>{copy.contractPoint4}</li>
              <li>{copy.contractPoint5}</li>
              <li>{copy.contractPoint6}</li>
            </ol>
            <p className="settings-callout__body">
              {copy.contractVersionNote(REMOTE_WRITE_CONTRACT_VERSION)} · {copy.contractAccountNote}
            </p>
            <label className="settings-checkbox">
              <input
                type="checkbox"
                checked={consentChecked}
                data-testid="remote-write-contract-checkbox"
                onChange={(event) => setConsentChecked(event.target.checked)}
              />
              <span>{copy.contractCheckbox}</span>
            </label>
            <div className="settings-row">
              <button
                className="button button--primary"
                disabled={!consentChecked || consentBusy}
                data-testid="remote-write-contract-accept"
                onClick={() => void acceptContract()}
              >
                {copy.contractAccept}
              </button>
              <button
                className="button"
                disabled={consentBusy}
                onClick={() => {
                  setConsentOpen(false)
                  setPendingEnable(false)
                }}
              >
                {copy.contractCancel}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

/**
 * 设置页的挂载点：决定渲染完整面板、安全面板，还是什么都不渲染。
 *
 * - `REMOTE_ACCESS_VISIBLE=true` → 完整面板（产品已开放，无需订阅判断）；
 * - 否则订阅主进程状态，**只在远程访问已开启（或本会话内开启过）时**
 *   渲染安全面板——已开启的用户必须始终找得到关闭入口；
 *   从未开启的用户什么都看不到，隐藏策略完全不变。
 *
 * 这里只做**显示**判断，不做任何授权判断：能不能连接、要不要断开，
 * 权威在主进程的 `accessEnabled()`（Kill Switch，见 Phase 2）。
 * Renderer 拿不到也改不了 WebSocket——关闭操作一律走 `remote:disable` IPC。
 */
export function RemoteAccessEntry({
  accountState = 'signed-in'
}: {
  accountState?: 'signed-out' | 'pending' | 'signed-in'
}): React.JSX.Element | null {
  const [mode, setMode] = useState<RemoteAccessPanelMode>(
    REMOTE_ACCESS_VISIBLE ? 'full' : 'hidden'
  )

  useEffect(() => {
    if (REMOTE_ACCESS_VISIBLE) return
    let seenEnabled = false
    let alive = true
    const apply = (status: RemoteStatus): void => {
      seenEnabled = seenEnabled || status.enabled
      if (!alive) return
      setMode(
        remoteAccessPanelMode({
          featureVisible: false,
          statusLoaded: true,
          enabled: status.enabled,
          seenEnabled
        })
      )
    }
    void api.remote
      .status()
      .then(apply)
      .catch(() => {
        // 拿不到状态（主进程未就绪）：保持 hidden。展示面同样 fail-closed。
        if (alive) setMode('hidden')
      })
    const off = api.remote.onChanged(apply)
    return () => {
      alive = false
      off()
    }
  }, [])

  if (mode === 'hidden' || mode === 'full') {
    return mode === 'full' ? (
      <RemoteAccessPanel mode="full" accountState={accountState} />
    ) : null
  }
  return <RemoteAccessPanel mode="safety" accountState={accountState} />
}
