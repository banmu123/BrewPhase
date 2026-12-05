import { describe, expect, it } from 'vitest'
import {
  remoteAccessPanelMode,
  shouldAlertStateProblem,
  shouldAlertSwitchPersist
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
