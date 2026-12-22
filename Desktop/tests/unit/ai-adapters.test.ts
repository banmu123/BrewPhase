import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import {
  AI_ADAPTERS,
  aiTestOrigin,
  ownsProviderURL,
  type PlatformAdapter
} from '../../src/main/ai-chat/automation/adapters'
import { AI_PROVIDERS } from '../../src/main/ai-chat/automation/types'

/**
 * 平台 Adapter 的硬约束：
 * 1. 域名白名单只放平台自家 + （测试接缝的）本地夹具前缀；
 * 2. submitScript 里**基线统计必须在点击发送之前**——AI 响应快时，
 *    基线取晚了会把本轮回答计入旧基线，完成判定就永远不成立；
 * 3. 写入校验存在（input_write_failed）——没写进去就点发送只会重发上一轮；
 * 4. 用户文本只经 JSON.stringify 注入，绝无脚本注入面。
 *
 * 选择器的 DOM 行为由 E2E 本地夹具页在真实 Chromium 里验证；这里守的是
 * 脚本的结构约束，不模拟 DOM。
 */

const DANGEROUS_PROMPT = '"; alert(1); document.write("</script>")'

describe('域名白名单 ownsProviderURL', () => {
  const CHATGPT_HOSTS = ['chatgpt.com', 'chat.openai.com'] as const

  it('平台自家域名与子域名放行', () => {
    expect(ownsProviderURL('chatgpt', CHATGPT_HOSTS, 'https://chatgpt.com/')).toBe(true)
    expect(ownsProviderURL('chatgpt', CHATGPT_HOSTS, 'https://eu.chatgpt.com/c/abc')).toBe(true)
  })

  it('其它平台与陌生域名拒绝', () => {
    expect(ownsProviderURL('chatgpt', CHATGPT_HOSTS, 'https://claude.ai/new')).toBe(false)
    expect(ownsProviderURL('chatgpt', CHATGPT_HOSTS, 'https://evil.example.com/chatgpt.com')).toBe(false)
  })

  it('测试接缝：只认测试宿主的端口与按段路径前缀', () => {
    const host = '127.0.0.1:5177'
    expect(ownsProviderURL('chatgpt', CHATGPT_HOSTS, `http://${host}/chatgpt`, host)).toBe(true)
    expect(ownsProviderURL('chatgpt', CHATGPT_HOSTS, `http://${host}/chatgpt/sub`, host)).toBe(true)
    // 冒名路径 / 同端口但别的平台 / 同宿主但别的端口，都拒绝。
    expect(ownsProviderURL('chatgpt', CHATGPT_HOSTS, `http://${host}/chatgptx`, host)).toBe(false)
    expect(ownsProviderURL('chatgpt', CHATGPT_HOSTS, `http://${host}/claude`, host)).toBe(false)
    expect(ownsProviderURL('chatgpt', CHATGPT_HOSTS, 'http://127.0.0.1:9999/chatgpt', host)).toBe(false)
    // 接缝关闭（无测试宿主）时一律拒绝。
    expect(ownsProviderURL('chatgpt', CHATGPT_HOSTS, `http://${host}/chatgpt`, '')).toBe(false)
  })

  it('aiTestOrigin：夹具入口按平台区分；宿主为空时无接缝', () => {
    expect(aiTestOrigin('chatgpt', '')).toBeNull()
    expect(aiTestOrigin('chatgpt', '127.0.0.1:5177')).toBe('http://127.0.0.1:5177/chatgpt')
    expect(aiTestOrigin('claude', '127.0.0.1:5177')).toBe('http://127.0.0.1:5177/claude')
  })

  it('每个平台拥有独立的 adapter', () => {
    expect(Object.keys(AI_ADAPTERS).sort()).toEqual([...AI_PROVIDERS].sort())
  })
})

describe('submitScript 的提交时序', () => {
  const adapters: Array<[string, PlatformAdapter]> = [
    ['chatgpt', AI_ADAPTERS.chatgpt],
    ['claude', AI_ADAPTERS.claude]
  ]

  for (const [name, adapter] of adapters) {
    it(`${name}：回答基线在点击发送之前统计`, () => {
      const script = adapter.submitScript('问题')
      const baselineAt = script.indexOf('const baseline')
      // HELPERS 里有点击函数的定义；提交脚本里的**调用**是最后一次出现。
      // ChatGPT 用 __bpClickFirst，Claude 用带 disabled 判断的 __bpClickEnabled。
      const clickFirstAt = script.lastIndexOf('__bpClickFirst(')
      const clickEnabledAt = script.lastIndexOf('__bpClickEnabled(')
      const clickAt = Math.max(clickFirstAt, clickEnabledAt)
      expect(baselineAt).toBeGreaterThan(-1)
      expect(clickAt).toBeGreaterThan(baselineAt)
    })

    it(`${name}：用户消息基线也在点击发送之前统计（P0-3）`, () => {
      const script = adapter.submitScript('问题')
      const userBeforeAt = script.indexOf('const userBefore')
      const clickFirstAt = script.lastIndexOf('__bpClickFirst(')
      const clickEnabledAt = script.lastIndexOf('__bpClickEnabled(')
      const clickAt = Math.max(clickFirstAt, clickEnabledAt)
      expect(userBeforeAt).toBeGreaterThan(-1)
      expect(clickAt).toBeGreaterThan(userBeforeAt)
    })

    it(`${name}：写入结果校验存在（没写进去不点发送）`, () => {
      const script = adapter.submitScript('问题')
      expect(script).toContain('input_write_failed')
      expect(script).toContain('__bpNormalize')
    })

    it(`${name}：P0-1 提交状态机——发送后失败只报 unknown，绝不自动重发`, () => {
      const script = adapter.submitScript('问题')
      // 发送动作发生后的失败只允许 submit_outcome_unknown / cancelled_after_submit。
      expect(script).toContain('submit_outcome_unknown')
      expect(script).toContain('cancelled_after_submit')
      // 「输入框被清空」不再是成功信号（可能先清框、后异步渲染节点）。
      expect(script).not.toContain('cleared ||')
      expect(script).not.toContain('submit_not_confirmed')
    })

    it(`${name}：P0-2 页面侧取消标记贯穿等待循环`, () => {
      const script = adapter.submitScript('问题')
      // 主进程写入的取消标记；发送等待循环、循环结束后、确认循环都要检查。
      expect(script).toContain('__bpSubmitAbort')
      expect(script).toContain('cancelled_before_submit')
      // 统计检查点数量：至少 3 处（发送等待 / 循环结束返回前 / 确认循环）。
      const checks = script.split('abortCheck()').length - 1
      expect(checks).toBeGreaterThanOrEqual(3)
    })

    it(`${name}：问题1——页面脚本不含合成 Enter，按钮不可用返回 phase send`, () => {
      const script = adapter.submitScript('问题')
      // 合成 Enter 会让「发送动作已发生」被误判 → 结果未知、键盘兜底永远走不到。
      expect(script).not.toContain('KeyboardEvent')
      expect(script).toContain("phase: 'send'")
    })

    it(`${name}：问题2——提交确认用统一用户消息追踪（虚拟列表/节点身份）`, () => {
      const script = adapter.submitScript('问题')
      // 发送前建立追踪基线（不是裸计数）。
      expect(script).toContain('__bpUserTrackBegin')
      // 文本匹配只检查新识别出的节点（fresh），不是历史全部节点。
      expect(script).toContain('__bpUserTrackScan')
      expect(script).toContain('scan.fresh')
      expect(script).toContain('indexOf(expected)')
      // 旧的「节点数增长」确认机制已移除。
      expect(script).not.toContain('nodes.length > userBefore')
    })

    it(`${name}：问题2——poll 用同一套用户消息追踪规则`, () => {
      const script = adapter.pollScript()
      expect(script).toContain('__bpUserTrackScan')
    })

    it(`${name}：问题3——写入校验能发现换行丢失（逐行比较而非去空白）`, () => {
      const script = adapter.submitScript('问题')
      expect(script).toContain('__bpWriteMatches')
    })

    it(`${name}：P0-3 poll 返回最新用户消息文本（归属判定依据）`, () => {
      const script = adapter.pollScript()
      expect(script).toContain('lastUserText')
    })

    it(`${name}：用户文本经 JSON.stringify 注入，无脚本注入面`, () => {
      const script = adapter.submitScript(DANGEROUS_PROMPT)
      // 唯一允许的出现形式是 JSON 字符串字面量（引号已转义）；
      // 模板拼接漏转义会让原文裸露成代码——这里守住这一点。
      expect(script).toContain(JSON.stringify(DANGEROUS_PROMPT))
    })
  }

  it('claude：异步等可用按钮 + 提交确认，杜绝点到 disabled 却误报成功', () => {
    const script = AI_ADAPTERS.claude.submitScript('问题')
    // 只点击真正可用的按钮（含 disabled / aria-disabled 判断）。
    expect(script).toContain('__bpClickEnabled(')
    expect(script).toContain('aria-disabled')
    // 等待按钮就绪；按钮始终不可用时返回 phase send（不再合成 Enter）。
    expect(script).toContain('send_button_not_ready')
    expect(script).not.toContain('KeyboardEvent')
    // 提交确认：click() 之后还要按「新节点 + 文本归属」确认消息真的进入对话。
    expect(script).toContain('submit_outcome_unknown')
    expect(script).toContain('user-message')
  })

  it('probeScript / pollScript 不嵌入用户文本', () => {
    for (const adapter of [AI_ADAPTERS.chatgpt, AI_ADAPTERS.claude]) {
      expect(adapter.probeScript()).not.toContain(DANGEROUS_PROMPT)
      expect(adapter.pollScript()).not.toContain(DANGEROUS_PROMPT)
    }
  })

  it('脚本求值后语法有效（vm.Script 固定流程——模板拼接事故防线）', () => {
    // 模板字符串 + 注释中的转义序列一旦求值出错会截断脚本；这里对
    // 「PAGE_HELPERS + 各脚本 + 求值后的用户文本」整体做语法验证。
    for (const [name, adapter] of [
      ['chatgpt', AI_ADAPTERS.chatgpt],
      ['claude', AI_ADAPTERS.claude]
    ] as const) {
      expect(() => new vm.Script(adapter.probeScript(), { filename: `${name}.probe` })).not.toThrow()
      expect(() => new vm.Script(adapter.submitScript(DANGEROUS_PROMPT), { filename: `${name}.submit` })).not.toThrow()
      expect(() => new vm.Script(adapter.pollScript(), { filename: `${name}.poll` })).not.toThrow()
    }
  })

  it('脚本自包含且永远返回 JSON 对象', () => {
    for (const adapter of [AI_ADAPTERS.chatgpt, AI_ADAPTERS.claude]) {
      expect(adapter.probeScript()).toContain('return {')
      expect(adapter.submitScript('x')).toContain('return {')
      expect(adapter.pollScript()).toContain('return {')
    }
  })

  it('生产环境（无测试宿主）homeURL 指向真实平台', () => {
    // 单测进程没有 BREWPHASE_AI_TEST_HOST；如果 CI 环境意外带了，这个断言提示接缝泄漏。
    expect(AI_ADAPTERS.chatgpt.homeURL).toBe('https://chatgpt.com/')
    expect(AI_ADAPTERS.claude.homeURL).toBe('https://claude.ai/new')
  })
})
