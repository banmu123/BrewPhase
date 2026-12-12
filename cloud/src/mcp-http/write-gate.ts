/**
 * Cloud Remote Write 功能开关（P2-B2B-3，最高优先级的部署安全要求）。
 *
 * ## 默认关闭的硬约束
 *
 * 任何一项不满足都返回 `enabled:false`：
 * 1. `BREWPHASE_REMOTE_WRITE_ENABLE` 必须**逐字等于** `staging-explicit`
 *    （不是 true/1/yes——普通环境变量误设打不开）；
 * 2. `BREWPHASE_DEPLOYMENT_KIND` 必须逐字等于 `staging-isolated`
 *    （显式声明这是独立 Staging，不用 `NODE_ENV !== production` 代替）；
 * 3. `NODE_ENV` 必须**精确等于 `staging`**（P2-B2B-3.1 收紧：旧实现的
 *    「!== production」会把 development/test/undefined/非法值都放进来）；
 *    `production` 单独给出 `production_forbidden` 原因码；
 * 4. `BREWPHASE_STAGING_BASE_URL` 必须存在且与 `BASE_URL` 逐字符一致
 *    （防止一份配置在两处漂移，也防止生产 BASE_URL 被拿来开写）；
 * 5. 紧急回滚 `BREWPHASE_REMOTE_WRITE_KILL_SWITCH === '1'` 时一律关闭。
 *
 * 无法解析 / 配置缺失 / 来源不可信 → 关闭。函数不读 token/secret，不打印配置值。
 */
export type RemoteWriteGateInput = {
  NODE_ENV?: string
  BASE_URL?: string
  BREWPHASE_REMOTE_WRITE_ENABLE?: string
  BREWPHASE_DEPLOYMENT_KIND?: string
  BREWPHASE_STAGING_BASE_URL?: string
  BREWPHASE_REMOTE_WRITE_KILL_SWITCH?: string
}

export type RemoteWriteGate = {
  enabled: boolean
  /** 稳定原因码（可进日志/指标，不含任何配置值）。 */
  reason:
    | 'enabled'
    | 'kill_switch'
    | 'production_forbidden'
    | 'node_env_not_staging'
    | 'missing_enable_flag'
    | 'invalid_enable_flag'
    | 'missing_deployment_kind'
    | 'invalid_deployment_kind'
    | 'missing_staging_base_url'
    | 'base_url_mismatch'
}

export function evaluateRemoteWriteGate(env: RemoteWriteGateInput): RemoteWriteGate {
  // 紧急回滚优先于一切：关闭后新写调用全部拒绝，不影响只读工具。
  if (env.BREWPHASE_REMOTE_WRITE_KILL_SWITCH === '1') {
    return { enabled: false, reason: 'kill_switch' }
  }
  // Production 硬性拒绝，不能靠别的变量覆盖。
  if (env.NODE_ENV === 'production') {
    return { enabled: false, reason: 'production_forbidden' }
  }
  // P2-B2B-3.1：NODE_ENV 必须**精确等于 staging**。
  // 旧实现的「!== production」过宽：development / test / undefined / 空串 /
  // 任意非法值都能进入后续判定，等于把「非生产」当成「Staging」。
  // 现在只有显式声明 staging 的运行环境才继续验证其余条件。
  if (env.NODE_ENV !== 'staging') {
    return { enabled: false, reason: 'node_env_not_staging' }
  }
  const enable = env.BREWPHASE_REMOTE_WRITE_ENABLE
  if (enable === undefined) return { enabled: false, reason: 'missing_enable_flag' }
  if (enable !== 'staging-explicit') return { enabled: false, reason: 'invalid_enable_flag' }
  const kind = env.BREWPHASE_DEPLOYMENT_KIND
  if (kind === undefined) return { enabled: false, reason: 'missing_deployment_kind' }
  if (kind !== 'staging-isolated') return { enabled: false, reason: 'invalid_deployment_kind' }
  const stagingUrl = env.BREWPHASE_STAGING_BASE_URL
  if (stagingUrl === undefined) return { enabled: false, reason: 'missing_staging_base_url' }
  // 逐字符比较：不做归一化，不给「差一个斜杠也算」留下猜测空间。
  if (stagingUrl !== env.BASE_URL) return { enabled: false, reason: 'base_url_mismatch' }
  return { enabled: true, reason: 'enabled' }
}
