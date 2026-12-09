import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  canResumeConnection,
  describeGrantScope,
  panelActionVisible,
  remoteAccessPanelMode,
  shouldAlertStateProblem,
  shouldAlertSwitchPersist,
  type RemotePanelAction
} from '../../src/renderer/src/features/settings/remote-safety-view'
import { zhCN } from '../../src/renderer/src/i18n/messages/zh-CN'
import { enUS } from '../../src/renderer/src/i18n/messages/en-US'

/**
 * Phase 2.1「安全入口」的展示规则。
 *
 * 仓库没有 renderer 测试设施（无 jsdom / testing-library），组件里的渲染
 * 条件一旦写错没人拦得住——「已开启的远程访问必须始终找得到关闭入口」
 * 恰恰是产品级安全行为，必须钉在纯函数上。
 *
 * 同时钉住三件事的边界（不许互相顶替）：
 * 1. feature visibility 只是显示开关，不是授权判据；
 * 2. Remote Access enabled 是主进程连接判据；
 * 3. Cloud Grant 与入口显示无关（关 Remote Access ≠ 撤销 Grant）。
 */

describe('remoteAccessPanelMode：入口策略', () => {
  it('featureVisible=true → 永远是完整面板（不看状态）', () => {
    expect(
      remoteAccessPanelMode({ featureVisible: true, statusLoaded: false, enabled: false, seenEnabled: false })
    ).toBe('full')
    expect(
      remoteAccessPanelMode({ featureVisible: true, statusLoaded: true, enabled: true, seenEnabled: true })
    ).toBe('full')
  })

  it('隐藏 + 状态未加载 → 不渲染（fail-closed 的展示面）', () => {
    expect(
      remoteAccessPanelMode({ featureVisible: false, statusLoaded: false, enabled: true, seenEnabled: true })
    ).toBe('hidden')
  })

  it('隐藏 + 已开启 → 安全面板（关闭入口必须出现）', () => {
    expect(
      remoteAccessPanelMode({ featureVisible: false, statusLoaded: true, enabled: true, seenEnabled: false })
    ).toBe('safety')
  })

  it('隐藏 + 本会话内开启过（已点关闭）→ 仍显示安全面板：用户要看真实关闭状态', () => {
    // 点完关闭 enabled=false，但面板不能瞬间消失——否则没有确认反馈。
    expect(
      remoteAccessPanelMode({ featureVisible: false, statusLoaded: true, enabled: false, seenEnabled: true })
    ).toBe('safety')
  })

  it('隐藏 + 从未开启 → 什么都不渲染（隐藏策略不变）', () => {
    expect(
      remoteAccessPanelMode({ featureVisible: false, statusLoaded: true, enabled: false, seenEnabled: false })
    ).toBe('hidden')
  })
})

describe('shouldAlertSwitchPersist：落盘失败必须醒目提示', () => {
  it('none → 不提示（正常关闭不是错误）', () => {
    expect(shouldAlertSwitchPersist('none')).toBe(false)
  })

  it('disable_failed / enable_failed → 提示（无论开关状态）', () => {
    // 这是唯一一种「内存说关了、磁盘说开着」的分裂状态，
    // 埋在事实列表里用户就永远看不见。
    expect(shouldAlertSwitchPersist('disable_failed')).toBe(true)
    expect(shouldAlertSwitchPersist('enable_failed')).toBe(true)
  })
})

describe('shouldAlertStateProblem：state.json 启动诊断', () => {
  it('none / missing → 不提示（missing 是全新安装的常态）', () => {
    expect(shouldAlertStateProblem('none')).toBe(false)
    expect(shouldAlertStateProblem('missing')).toBe(false)
  })

  it('corrupt / unreadable → 提示（用户需要知道「为什么开关自己关了」）', () => {
    expect(shouldAlertStateProblem('corrupt')).toBe(true)
    expect(shouldAlertStateProblem('unreadable')).toBe(true)
  })
})

describe('文案：安全提示不许承诺「已保存成功」', () => {
  /**
   * 提示必须如实：disable_failed 只说「本次运行已关闭 + 重启后可能恢复」，
   * 不能暗示磁盘已经写好。中英文都要遵守同一条纪律。
   */
  const COPY = [
    { lang: 'zh-CN', remote: zhCN.settings.remote },
    { lang: 'en-US', remote: enUS.settings.remote }
  ]

  it.each(COPY)('$lang：四条告警文案齐全且不含凭据字样', ({ remote }) => {
    for (const key of [
      'safetyLead',
      'switchPersistTitle',
      'switchPersistDisableBody',
      'switchPersistEnableBody',
      'stateProblemTitle',
      'stateProblemCorruptBody',
      'stateProblemUnreadableBody'
    ] as const) {
      expect(remote[key].length, key).toBeGreaterThan(4)
    }
    // 整个 remote 文案区（含嵌套对象）都不该出现凭据类字样。
    const all = JSON.stringify(remote)
    expect(all).not.toMatch(/token|secret|private[_ ]?key|claim_secret/i)
  })

  it.each(COPY)('$lang：switchPersistDisableBody 明说「可能恢复为开启」，不承诺已保存', ({ remote }) => {
    expect(remote.switchPersistDisableBody).toMatch(/重启|restart/i)
    expect(remote.switchPersistDisableBody).not.toMatch(/已保存成功|saved successfully/i)
  })
})

describe('panelActionVisible：安全面板的操作边界（Phase 2.1.1）', () => {
  const ALL_ACTIONS: RemotePanelAction[] = ['close', 'enable', 'unbind', 'pair', 'diagnose', 'forget']

  it('full：六种操作全部允许（完整面板行为不变）', () => {
    for (const action of ALL_ACTIONS) {
      expect(panelActionVisible({ mode: 'full', action }), action).toBe(true)
    }
  })

  it('safety：只允许 close；enable / unbind / pair / diagnose / forget 一律拒绝', () => {
    // 安全面板只做三件事：看状态、看告警、关闭。
    // 其余都会改变设备 / 授权 / 账户状态，属于完整功能面。
    expect(panelActionVisible({ mode: 'safety', action: 'close' })).toBe(true)
    for (const action of ['enable', 'unbind', 'pair', 'diagnose', 'forget'] as const) {
      expect(panelActionVisible({ mode: 'safety', action }), action).toBe(false)
    }
  })

  it('hidden：面板不渲染，六种操作全部拒绝（含 close）', () => {
    for (const action of ALL_ACTIONS) {
      expect(panelActionVisible({ mode: 'hidden', action }), action).toBe(false)
    }
  })
})

describe('RemoteAccessPanel 接线：操作门必须走 panelActionVisible', () => {
  /**
   * 仓库没有 renderer 渲染测试（无 jsdom / testing-library），纯函数写对了
   * 但组件忘了接线就仍然漏。这里做**源码级结构断言**（与
   * remote-registration.test.ts 同一手法）：钉住「解除绑定按钮」这个
   * Phase 2.1.1 的评审发现——它原来只看 `needsReauth`，safety 模式下
   * 照样能点，属于未授权的状态变更操作。
   */
  const PANEL_SRC = readFileSync(
    resolve(__dirname, '../../src/renderer/src/features/settings/RemoteAccessPanel.tsx'),
    'utf8'
  )

  /** 去掉注释与空白，便于按「操作顺序」断言，不受排版影响。 */
  const stripped = PANEL_SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ')

  it('unbind 按钮在 api.remote.unbind() 之前必须有 panelActionVisible 门', () => {
    const callIdx = stripped.indexOf('api.remote.unbind()')
    expect(callIdx, '组件里应存在 unbind 调用').toBeGreaterThan(-1)

    // 向前找最近一次 panelActionVisible 调用，且中间不得再夹别的 unbind 调用。
    const gate = stripped.lastIndexOf('panelActionVisible', callIdx)
    expect(gate, 'unbind 调用之前应有 panelActionVisible 门').toBeGreaterThan(-1)

    // 门与调用之间必须紧跟 unbind 动作，且门本身不能隔着另一个操作调用。
    const between = stripped.slice(gate, callIdx)
    expect(between).toContain("action: 'unbind'")
    expect(between).not.toMatch(/api\.remote\.(enable|disable|register|confirmRegistration|cancelRegistration|forget|diagnose)\(/)
  })

  it('组件里不再有裸 mode === \'full\' 操作门（全部收敛到 panelActionVisible）', () => {
    // 注释里会解释「mode === 'full'」的边界含义，先按字符抹掉但保留换行，
    // 只对真实代码行断言。
    const codeOnly = PANEL_SRC.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''))
    const bareGates = codeOnly
      .split('\n')
      .map((line, i) => ({ line, i }))
      .filter(({ line }) => line.includes("mode === 'full'") || line.includes("mode === 'safety'"))
      // 保留两类合法判断：文案选择（safetyLead）与 RemoteAccessEntry 挂载点。
      .filter(({ line }) => !line.includes('safetyLead'))
      .filter(({ line }) => !line.includes('if (mode') && !line.includes('return mode'))
    expect(
      bareGates.map(({ i, line }) => `${i + 1}: ${line.trim()}`),
      '面板内不应再有裸 mode 操作门'
    ).toEqual([])
  })

  it('safety 文案（safetyLead）仍按 mode 选择，不受收敛影响', () => {
    expect(PANEL_SRC).toContain('copy.safetyLead')
  })
})

describe('R2K5：恢复连接与 Scope 展示纯函数', () => {
  const base = {
    deviceId: 'dev-1',
    needsReauth: false,
    linkState: 'idle' as const,
    pauseReasons: ['user'] as ('user' | 'session' | 'security')[]
  }
  type StatusPatch = {
    deviceId?: string | null
    needsReauth?: boolean
    linkState?: 'idle' | 'blocked' | 'online'
    pauseReasons?: ('user' | 'session' | 'security')[]
  }
  const asStatus = (patch: StatusPatch = {}) => ({ ...base, ...patch }) as never

  it('只有 user pause 且设备已配对、未 blocked 时才能恢复', () => {
    expect(canResumeConnection(asStatus())).toBe(true)
  })

  it('未配对 / needsReauth / blocked / 无暂停原因 → 不可恢复', () => {
    expect(canResumeConnection(asStatus({ deviceId: null }))).toBe(false)
    expect(canResumeConnection(asStatus({ needsReauth: true }))).toBe(false)
    expect(canResumeConnection(asStatus({ linkState: 'blocked' }))).toBe(false)
    expect(canResumeConnection(asStatus({ pauseReasons: [] }))).toBe(false)
  })

  it('session / security 存在（即使同时有 user）→ 不可恢复', () => {
    expect(canResumeConnection(asStatus({ pauseReasons: ['session'] }))).toBe(false)
    expect(canResumeConnection(asStatus({ pauseReasons: ['security'] }))).toBe(false)
    expect(canResumeConnection(asStatus({ pauseReasons: ['user', 'session'] }))).toBe(false)
    expect(canResumeConnection(asStatus({ pauseReasons: ['user', 'security'] }))).toBe(false)
  })

  it('空状态 → 不可恢复', () => {
    expect(canResumeConnection(null)).toBe(false)
    expect(canResumeConnection(undefined)).toBe(false)
  })

  it('Scope 中文映射覆盖四个现有 scope，未知 scope 原样返回', () => {
    const labels = zhCN.settings.remote.scopeLabels
    expect(describeGrantScope('records:read', labels).label).toBe('记录与笔记')
    expect(describeGrantScope('tags:read', labels).label).toBe('标签')
    expect(describeGrantScope('coffee:read', labels).label).toBe('豆子、冲煮与品鉴')
    expect(describeGrantScope('canvas:read', labels).label).toBe('画布与便签')
    const unknown = describeGrantScope('future:read', labels)
    expect(unknown.label).toBe('future:read')
    expect(unknown.known).toBe(false)
  })

  it('中英文 scopeLabels 键集合一致', () => {
    expect(Object.keys(zhCN.settings.remote.scopeLabels).sort()).toEqual(
      Object.keys(enUS.settings.remote.scopeLabels).sort()
    )
  })
})
