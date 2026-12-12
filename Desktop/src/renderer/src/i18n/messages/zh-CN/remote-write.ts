/** Remote 写入提案的确认卡（P2-A / P2-B1.1）。 */
export const remoteWrite = {
  title: '远程写入请求',
  intro: '来自已授权的 AI 客户端。只有你点「允许写入」之后，数据才会写进这台 Mac。',
  sourceClient: '客户端',
  sourceGrant: '授权',
  expiresLabel: '剩余',
  approve: '允许写入',
  reject: '拒绝',
  later: '稍后处理',
  pendingMore: (count: number) => `还有 ${count} 条待确认`,
  warningLabel: '注意',
  expired: '这条请求已过期，不能再执行。',
  privacyNote:
    'Cloud 在转发请求时会接触请求参数与返回内容；这里不承诺端到端加密，也不承诺「数据永不离开本机」。',
  /** 第二步：复核态。必须写清将要执行什么。 */
  review: {
    title: '再确认一次',
    lead: '即将写入这台 Mac 的本地数据库：',
    detail: (headline: string, target: string) => `${headline} · ${target}`,
    confirm: '确认写入',
    back: '返回'
  },
  result: {
    executed: '已写入。',
    alreadyApplied: '数据已经是目标状态，这次没有再做修改。',
    replayed: '这条请求此前已经执行过，本次没有重复写入。',
    rejected: '已拒绝。没有写入任何数据。',
    refused: '这次写入没有执行。'
  },
  /**
   * P2-B2B-4.3：失败终态。
   *
   * 失败之后这张卡不该再显示倒计时或「确认写入」——那不是待确认，是已经
   * 结束。原因复用 `errors.*`，这里只补标题与收尾句。
   */
  terminal: {
    title: '这条请求已结束',
    lead: '本次没有写入任何数据。',
    hint: '这条请求不会再次执行；如需修改，请让 AI 重新发起。',
    close: '关闭',
    unknown: '这条请求的执行结果未知，可能已经写入，请先核实。',
    /** outcome_unknown 专用：不能引导重试。 */
    verifyHint: '请先通过只读状态与业务数据核实是否已经写入；核实之前不要重试写入。'
  },
  /** P2-B2B-4.4：自然过期的卡片（与「已失效」区分：不是授权没了，是时间到了）。 */
  expiredCard: {
    title: '这条请求已过期',
    lead: '本次没有写入任何数据。',
    hint: '如需修改，请让 AI 重新发起。'
  },
  /** 库里的 approved / executing：已确认、正在执行，用户没有可做的操作。 */
  inProgress: {
    title: '这条请求正在执行',
    lead: '请稍候；执行完成后这里会显示结果。'
  },
  /** P2-B2B-3.2：提案被失效（不是执行失败）。 */
  invalidated: {
    title: '这条请求已失效',
    lead: '本次没有写入任何数据。',
    close: '关闭',
    reasons: {
      remote_write_disabled: '服务器已关闭远程写入。',
      grant_revoked: '这条请求对应的授权已被撤销。',
      device_revoked: '这台设备已被撤销授权。',
      account_changed: '账号已退出或切换。',
      expired: '请求已过期。'
    }
  },
  errors: {
    staleRecord: '这条记录已被修改，请让 AI 重新读取后再试。本次没有覆盖任何内容。',
    notFound: '找不到这条请求对应的数据，它可能已被删除。',
    expired: '这条请求已经过期，请让 AI 重新发起。',
    grantRevoked: '授权已被撤销，本次写入没有执行。',
    rejected: '这条请求已被拒绝。',
    notPending: '这条请求当前不在待确认状态，无法执行。',
    payloadUnavailable: '请求内容已不可用（应用可能重启过），请让 AI 重新发起。',
    alreadyExecuting: '这条请求正在执行中，请稍候。',
    outcomeUnknown: '上一次执行结果未知，可能已经写入。请先让 AI 读取确认，再决定是否重试。',
    proposalConflict: '这条请求与已有记录冲突，未执行。',
    validationError: '参数没有通过校验，本次没有写入。',
    missingReference: '引用的记录或标签不存在，本次没有写入。',
    executionFailed: '写入失败，本次没有产生修改。',
    remoteWriteDisabled: '服务器已关闭远程写入，本次没有执行。请让 AI 稍后再试。',
    authorizationUnavailable:
      '当前无法确认授权状态（连接已断开或策略尚未同步），本次没有执行。请确认这台 Mac 已连接 Cloud 后重试。',
    leaseRequired: '本次确认未能取得云端执行授权，没有执行写入。请确认已连接 Cloud 后重试。',
    leaseInvalid: '执行授权与当前提案或授权版本不匹配，没有执行写入。请重新发起请求。',
    leaseExpired: '执行授权已过期，没有执行写入。请重新确认。',
    unknown: '发生了未预期的错误，本次没有写入。'
  }
}
