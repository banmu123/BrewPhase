import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { aiConversations } from '../../src/main/database/schema'
import { selectMessages } from '../../src/main/database/repositories/ai-conversations'
import { ParticipantService, type ParticipantPageResolver } from '../../src/main/ai-chat/participant-service'
import { AIAdapterRegistry, platformMatcher } from '../../src/main/ai-chat/adapters/registry'
import type { AIPlatformAdapter, AIWebCardContext } from '../../src/main/ai-chat/adapters/types'
import { RoundtableDiscussionService } from '../../src/main/roundtable/roundtable-discussion-service'
import type { RelaySnapshot } from '@shared/contracts/roundtable-relay'

/**
 * GPT → Claude → GPT 交叉互答链路测试（真实 ParticipantService + 假 Adapter）。
 *
 * 这里验证的是**调度与消息准确性**：三轮串行、每轮 prompt 内容、回答不串台、
 * 不重复发送、失败即停、取消、落库。网页脚本由 E2E 夹具页在真实 Chromium 里
 * 验证（见 roundtable-relay.e2e.spec.ts）——本测试不冒充真实平台验收。
 */

type FakePage = {
  tabId: string
  platformId: 'chatgpt' | 'claude'
  url: string
  loggedIn: boolean
  inputReady: boolean
  submitOk: boolean
  submitFails: number
  destroyed: boolean
  navigatedAway: boolean
  /** 预设的每一轮回答（按提交次数取）。 */
  answers: string[]
  seq: number
  generating: boolean
  /** 模拟 Claude 受控编辑器：写入后按钮延迟可用，提交需确认。 */
  sendDelayMs: number
  /** 模拟回答节点结构变化：序号增长但提取不到文本（读取失败）。 */
  answerUnreadable: boolean
  /** 模拟用户在自动交流期间手动发了一条消息（P4 检测）。 */
  userMessageBurst: boolean
  /** 模拟页面刷新/导航导致提交标记变化（P3 检测）。 */
  pageTokenChanged: boolean
  /** 提交时写入的页面标记（poll 时读取比对）。 */
  activeToken: string | null
}

class RelayWorld {
  pages = new Map<string, FakePage>()
  /** 每次真实写入编辑器的 prompt，按 tabId 分列。 */
  prompts = new Map<string, string[]>()
  isMember = (tabId: string): boolean => this.pages.has(tabId) && !this.pages.get(tabId)!.destroyed

  resolver: ParticipantPageResolver = {
    resolve: (tabId) => {
      const page = this.pages.get(tabId)
      if (!page || page.destroyed) return null
      return { tabId, webContents: page as unknown as Electron.WebContents, url: page.url, title: page.platformId }
    }
  }

  addPage(page: FakePage): void {
    this.pages.set(page.tabId, page)
    this.prompts.set(page.tabId, [])
  }

  submitted(tabId: string): string[] {
    return this.prompts.get(tabId) ?? []
  }

  adapter(platformId: 'chatgpt' | 'claude', host: string): AIPlatformAdapter {
    const world = this
    return {
      id: platformId,
      displayName: platformId.toUpperCase(),
      allowedHosts: [host],
      homeURL: `https://${host}/`,
      matches: (url) => platformMatcher(platformId, [host])(url),
      async probe(context) {
        const page = world.pages.get(context.tabId)
        if (!page) throw new Error('tab closed')
        return {
          loggedIn: page.loggedIn,
          reason: page.loggedIn ? '' : 'login_page',
          inputReady: page.inputReady,
          generating: false,
          answer: '',
          answerSeq: 0
        }
      },
      async submit(context, prompt) {
        const page = world.pages.get(context.tabId)
        if (!page) throw new Error('tab closed')
        if (page.submitFails > 0) {
          page.submitFails -= 1
          return { ok: false, reason: 'input_write_failed', baseline: 0 }
        }
        if (!page.submitOk) return { ok: false, reason: 'send_button_not_found', baseline: 0 }
        // 模拟受控编辑器：按钮延迟可用期间提交 → 明确失败，绝不误报成功。
        if (page.sendDelayMs > 0) {
          await new Promise((r) => setTimeout(r, page.sendDelayMs))
        }
        world.prompts.get(context.tabId)!.push(prompt)
        // 页面身份与插话基线：提交时写入标记并记录用户消息数（每提交一次 +1）。
        page.activeToken = 'tok-' + page.tabId + '-' + Date.now() + '-' + Math.random().toString(36).slice(2)
        // 基线 = 当前序号；下一轮 poll 返回更新的序号才算新回答。
        return {
          ok: true,
          reason: '',
          baseline: page.seq,
          userMessageSeq: 1 + world.submitted(context.tabId).length,
          submittedUrl: page.url,
          pageToken: page.activeToken
        }
      },
      async poll(context) {
        const page = world.pages.get(context.tabId)
        if (!page) throw new Error('tab closed')
        if (page.destroyed || page.navigatedAway) throw new Error('tab closed')
        const submissions = world.prompts.get(context.tabId)!.length
        const idx = Math.min(submissions - 1, page.answers.length - 1)
        page.seq += 1
        return {
          generating: page.generating,
          // answerUnreadable：序号增长但文本读不到 → 验证「读取失败」被单列。
          answer: page.answerUnreadable ? '' : (page.answers[idx] ?? ''),
          answerSeq: page.seq,
          // 手动插话模拟：userMessageBurst>0 时把用户消息数顶到预期之上。
          userMessageSeq: 1 + submissions + (page.userMessageBurst ? 1 : 0),
          pageToken: page.pageTokenChanged ? 'changed' : (page.activeToken ?? undefined)
        }
      }
    }
  }

  registry(): AIAdapterRegistry {
    const registry = new AIAdapterRegistry()
    registry.register({
      id: 'chatgpt',
      displayName: 'ChatGPT',
      matches: platformMatcher('chatgpt', ['gpt.test']),
      adapter: this.adapter('chatgpt', 'gpt.test')
    })
    registry.register({
      id: 'claude',
      displayName: 'Claude',
      matches: platformMatcher('claude', ['claude.test']),
      adapter: this.adapter('claude', 'claude.test')
    })
    return registry
  }
}

function page(tabId: string, platformId: 'chatgpt' | 'claude', answers: string[]): FakePage {
  return {
    tabId,
    platformId,
    url: platformId === 'chatgpt' ? 'https://gpt.test/' : 'https://claude.test/',
    loggedIn: true,
    inputReady: true,
    submitOk: true,
    submitFails: 0,
    destroyed: false,
    navigatedAway: false,
    answers,
    seq: 0,
    generating: false,
    sendDelayMs: 0,
    answerUnreadable: false,
    userMessageBurst: false,
    pageTokenChanged: false,
    activeToken: null
  }
}

let dir: string
let handle: DatabaseHandle
let world: RelayWorld
let service: RoundtableDiscussionService
let broadcasts: RelaySnapshot[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-relay-'))
  handle = openDatabase(join(dir, 'brewphase.db'))
  world = new RelayWorld()
  broadcasts = []
  const participant = new ParticipantService({
    db: handle.db,
    resolver: world.resolver,
    isParticipant: (tabId) => world.isMember(tabId),
    registry: world.registry(),
    broadcast: () => undefined,
    tuning: { pollIntervalMs: 1, probeAttempts: 1, probeRetryMs: 1, timeoutMs: 1_500 },
    describeProbe: { attempts: 1, retryMs: 1 }
  })
  service = new RoundtableDiscussionService({
    db: handle.db,
    participant,
    broadcast: (_channel, snapshot) => {
      if (snapshot) broadcasts.push(snapshot)
    }
  })
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

async function startHello(): Promise<RelaySnapshot> {
  world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
  world.addPage(page('claude-1', 'claude', ['CLAUDE-REPLY']))
  return service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
}

describe('GPT → Claude → GPT 调度', () => {
  it('完整三轮：两个 tabId 各自收到正确 prompt，回答不串台', async () => {
    const snapshot = await startHello()
    expect(snapshot.status).toBe('completed')
    expect(snapshot.turns.map((t) => t.index)).toEqual([1, 2, 3])

    // GPT 收到两条：原始问题 + 含 Claude 反馈的修订请求。
    const gptPrompts = world.submitted('gpt-1')
    expect(gptPrompts).toHaveLength(2)
    expect(gptPrompts[0]).toBe('原始问题')
    expect(gptPrompts[1]).toContain('GPT-FIRST')
    expect(gptPrompts[1]).toContain('CLAUDE-REPLY')
    expect(gptPrompts[1]).toContain('<CLAUDE_RESPONSE>')

    // Claude 只收到一条：含 GPT 首答的回应请求。
    const claudePrompts = world.submitted('claude-1')
    expect(claudePrompts).toHaveLength(1)
    expect(claudePrompts[0]).toContain('GPT-FIRST')
    expect(claudePrompts[0]).toContain('<GPT_RESPONSE>')
    expect(claudePrompts[0]).not.toContain('GPT-FINAL')
  })

  it('落库：一条用户问题 + 三条按序 assistant 回答（provider 区分）', async () => {
    const snapshot = await startHello()
    const messages = selectMessages(handle.db, snapshot.conversationId!)
    expect(messages).toHaveLength(4)
    expect(messages[0]).toMatchObject({ role: 'user', provider: 'user', content: '原始问题' })
    expect(messages[1]).toMatchObject({ provider: 'chatgpt', content: 'GPT-FIRST' })
    expect(messages[2]).toMatchObject({ provider: 'claude', content: 'CLAUDE-REPLY' })
    expect(messages[3]).toMatchObject({ provider: 'chatgpt', content: 'GPT-FINAL' })
    const conversations = handle.db.select().from(aiConversations).all()
    expect(conversations).toHaveLength(1)
    expect(conversations[0]).toMatchObject({ prompt: '原始问题', providers: 'chatgpt,claude' })
  })

  it('每轮广播进度，但不广播回答正文', async () => {
    await startHello()
    expect(broadcasts.length).toBeGreaterThan(0)
    for (const snapshot of broadcasts) {
      for (const turn of snapshot.turns) {
        expect(turn).not.toHaveProperty('content')
      }
    }
  })

  it('GPT 未登录：明确失败，Claude 不发消息', async () => {
    const gpt = page('gpt-1', 'chatgpt', ['X'])
    gpt.loggedIn = false
    world.addPage(gpt)
    world.addPage(page('claude-1', 'claude', ['Y']))
    await expect(
      service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    ).rejects.toThrow(/GPT card/)
    expect(world.submitted('gpt-1')).toHaveLength(0)
    expect(world.submitted('claude-1')).toHaveLength(0)
  })

  it('Claude 未登录：GPT 首答已完成，但不再发第三轮', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
    const claude = page('claude-1', 'claude', ['Y'])
    claude.loggedIn = false
    world.addPage(claude)
    await expect(
      service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    ).rejects.toThrow(/Claude card/)
    expect(world.submitted('gpt-1')).toHaveLength(0)
    expect(world.submitted('claude-1')).toHaveLength(0)
  })

  it('Claude 写入失败：终止，不把 GPT 首答当 Claude 回答继续', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
    const claude = page('claude-1', 'claude', ['Y'])
    claude.submitFails = 1
    world.addPage(claude)
    const snapshot = await service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    expect(snapshot.status).toBe('failed')
    expect(world.submitted('gpt-1')).toHaveLength(1)
  })

  it('页面关闭（导航离场）：终止后续轮', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
    const claude = page('claude-1', 'claude', ['CLAUDE-REPLY'])
    claude.navigatedAway = true
    world.addPage(claude)
    const snapshot = await service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    expect(snapshot.status).toBe('failed')
    expect(world.submitted('gpt-1')).toHaveLength(1)
  })

  it('用户中途停止：不再发送下一条消息', async () => {
    const gpt = page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL'])
    gpt.generating = true // 让第一轮停在轮询里，给 cancel 留窗口
    world.addPage(gpt)
    world.addPage(page('claude-1', 'claude', ['CLAUDE-REPLY']))
    const run = service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    // 等第一轮进入 sending 后取消。
    await new Promise((resolve) => setTimeout(resolve, 10))
    service.cancel()
    const snapshot = await run
    expect(snapshot.status).toBe('cancelled')
    expect(world.submitted('claude-1')).toHaveLength(0)
  })

  it('忙时重复开始：明确报错，不开第二场', async () => {
    const gpt = page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL'])
    gpt.generating = true
    world.addPage(gpt)
    world.addPage(page('claude-1', 'claude', ['CLAUDE-REPLY']))
    const run = service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    await expect(
      service.start({ prompt: '再问一次', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    ).rejects.toThrow(/still running/)
    service.cancel()
    await run
  })

  it('普通较长回答（6,000 字）在独立上限内完整转发，不误判超限', async () => {
    const long = '长'.repeat(6_000)
    world.addPage(page('gpt-1', 'chatgpt', [long, 'GPT-FINAL']))
    world.addPage(page('claude-1', 'claude', ['CLAUDE-REPLY']))
    const snapshot = await service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    expect(snapshot.status).toBe('completed')
    expect(world.submitted('claude-1')).toHaveLength(1)
    expect(world.submitted('claude-1')[0]).toContain(long)
  })

  it('回答超过单段上限（16,001 字）：明确失败，不静默截断', async () => {
    const huge = '长'.repeat(16_001)
    world.addPage(page('gpt-1', 'chatgpt', [huge, 'GPT-FINAL']))
    world.addPage(page('claude-1', 'claude', ['CLAUDE-REPLY']))
    const snapshot = await service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    expect(snapshot.status).toBe('failed')
    expect(snapshot.error).toMatch(/exceeds the per-answer relay limit/)
    expect(world.submitted('claude-1')).toHaveLength(0)
  })

  it('Claude 受控编辑器按钮延迟可用：等按钮就绪后才提交，消息完整送达', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
    const claude = page('claude-1', 'claude', ['CLAUDE-REPLY'])
    claude.sendDelayMs = 60 // 模拟写入后按钮异步可用
    world.addPage(claude)
    const snapshot = await service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    expect(snapshot.status).toBe('completed')
    expect(world.submitted('claude-1')).toHaveLength(1)
    expect(world.submitted('claude-1')[0]).toContain('GPT-FIRST')
  })

  it('Claude 回答节点结构变化（读不到文本）：读取失败，明确终止且不进第三轮', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
    const claude = page('claude-1', 'claude', ['CLAUDE-REPLY'])
    claude.answerUnreadable = true
    world.addPage(claude)
    const snapshot = await service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    expect(snapshot.status).toBe('failed')
    expect(snapshot.turns[1].note).toMatch(/answer_empty|never became readable/)
    // Claude 读不到回答 → 第三轮 GPT 不应收到转发消息。
    expect(world.submitted('gpt-1')).toHaveLength(1)
  })

  it('两张卡是同一 tabId：拒绝开始', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['X']))
    await expect(
      service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'gpt-1' })
    ).rejects.toThrow(/two different web cards/)
  })

  // ── MVP 稳定性加固（P1/P3/P4/P5/P6）──────────────────────────────────

  it('P1：连续 10 轮交替互答，每轮恰好发送一次且上下文正确', async () => {
    const multi = new RoundtableDiscussionService({
      db: handle.db,
      participant: new ParticipantService({
        db: handle.db,
        resolver: world.resolver,
        isParticipant: (tabId) => world.isMember(tabId),
        registry: world.registry(),
        broadcast: () => undefined,
        tuning: { pollIntervalMs: 1, probeAttempts: 1, probeRetryMs: 1, timeoutMs: 1_500 },
        describeProbe: { attempts: 1, retryMs: 1 }
      }),
      broadcast: (_channel, snapshot) => {
        if (snapshot) broadcasts.push(snapshot)
      },
      totalTurns: 10
    })
    // 每轮各自的新回答：GPT 轮 GPT-N、Claude 轮 CLAUDE-N。
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-1', 'GPT-2', 'GPT-3', 'GPT-4', 'GPT-5']))
    world.addPage(page('claude-1', 'claude', ['CLAUDE-1', 'CLAUDE-2', 'CLAUDE-3', 'CLAUDE-4', 'CLAUDE-5']))
    const snapshot = await multi.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    expect(snapshot.status).toBe('completed')
    expect(snapshot.totalTurns).toBe(10)
    expect(snapshot.turns).toHaveLength(10)
    // 平台严格交替，每轮只发送一次。
    expect(snapshot.turns.map((t) => t.platformId)).toEqual([
      'chatgpt', 'claude', 'chatgpt', 'claude', 'chatgpt',
      'claude', 'chatgpt', 'claude', 'chatgpt', 'claude'
    ])
    expect(world.submitted('gpt-1')).toHaveLength(5)
    expect(world.submitted('claude-1')).toHaveLength(5)
    // 读取的是当前轮新回答而不是历史回答：Claude 第 i 次（0 基）收到 GPT-(i+1)，
    // GPT 第 i 次（i≥1）的修订请求引用自己上一答 GPT-i 与 Claude 最新回应 CLAUDE-i。
    const gptPrompts = world.submitted('gpt-1')
    const claudePrompts = world.submitted('claude-1')
    for (let i = 0; i < 5; i++) expect(claudePrompts[i]).toContain('GPT-' + (i + 1))
    for (let i = 1; i < 5; i++) {
      expect(gptPrompts[i]).toContain('GPT-' + i)
      expect(gptPrompts[i]).toContain('CLAUDE-' + i)
    }
  })

  it('P4：Claude 轮生成期间用户手动插话 → 立即中止，不再继续转发', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
    const claude = page('claude-1', 'claude', ['CLAUDE-REPLY'])
    claude.userMessageBurst = true // 生成期间用户手动发了一条消息
    world.addPage(claude)
    const snapshot = await service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    expect(snapshot.status).toBe('failed')
    expect(snapshot.error).toMatch(/user sent a manual message/)
    // 手动插话后绝不继续第三轮。
    expect(world.submitted('gpt-1')).toHaveLength(1)
  })

  it('P3：轮询期间页面标记变化（刷新/导航）→ 本轮失效，不误读历史回答', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
    const claude = page('claude-1', 'claude', ['CLAUDE-REPLY'])
    claude.pageTokenChanged = true
    world.addPage(claude)
    const snapshot = await service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    expect(snapshot.status).toBe('failed')
    expect(snapshot.error).toMatch(/reloaded or navigated/)
    expect(world.submitted('gpt-1')).toHaveLength(1)
  })

  it('P6：连续快速点击开始 5 次 → 只启动一场，其余明确拒绝', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
    const claude = page('claude-1', 'claude', ['CLAUDE-REPLY'])
    claude.generating = true // 让第一轮停在轮询里，给并发点击留窗口
    world.addPage(claude)
    const first = service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => service.start({ prompt: '再点一次', gptTabId: 'gpt-1', claudeTabId: 'claude-1' }))
    )
    for (const r of results) expect(r.status).toBe('rejected')
    const snapshot = await first
    expect(['completed', 'cancelled', 'failed']).toContain(snapshot.status)
    // 只有第一场发消息：GPT 1 条 + Claude 至多 1 条。
    expect(world.submitted('gpt-1')).toHaveLength(1)
    expect(world.submitted('claude-1').length).toBeLessThanOrEqual(1)
  })

  it('P6：停止中（旧任务未退出）点击开始 → 明确拒绝且互不干扰', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
    const claude = page('claude-1', 'claude', ['CLAUDE-REPLY'])
    claude.generating = true
    world.addPage(claude)
    const first = service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    service.cancel() // 进入「停止中」：active session 要等旧任务 finally 才释放
    await expect(
      service.start({ prompt: '停止中再开始', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    ).rejects.toThrow(/still stopping/)
    const snapshot = await first
    expect(snapshot.status).toBe('cancelled')
    // 旧任务彻底退出后可以重新开始，且是全新任务上下文。
    claude.generating = false // 复位第一场留下的生成中状态
    const second = await service.start({ prompt: '停止后再开始', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    expect(second.taskId).not.toBe(snapshot.taskId)
    expect(second.status).toBe('completed')
  })

  it('P5：cancel 幂等——重复调用无副作用', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
    const claude = page('claude-1', 'claude', ['CLAUDE-REPLY'])
    claude.generating = true
    world.addPage(claude)
    const run = service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    service.cancel()
    service.cancel()
    service.cancel()
    const snapshot = await run
    expect(snapshot.status).toBe('cancelled')
  })

  it('P5：生成轮取消后，后续轮不再发送且状态同步为 cancelled', async () => {
    world.addPage(page('gpt-1', 'chatgpt', ['GPT-FIRST', 'GPT-FINAL']))
    const claude = page('claude-1', 'claude', ['CLAUDE-REPLY'])
    claude.generating = true
    world.addPage(claude)
    const run = service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    // 等 GPT 轮完成、Claude 轮进入 generating 后停止（读取完成但未转发的窗口）。
    await expect.poll(() => world.submitted('claude-1').length, { timeout: 3_000 }).toBe(1)
    service.cancel()
    const snapshot = await run
    expect(snapshot.status).toBe('cancelled')
    expect(world.submitted('gpt-1')).toHaveLength(1)
    // 已提交给 Claude 的消息无法撤回（网页行为），但第三轮绝不发送。
    expect(world.submitted('gpt-1')).toHaveLength(1)
  })

  it('P2：Markdown / 代码块 / 特殊字符 / 多段换行的长回答完整转发，内容一致', async () => {
    const rich = [
      '## 结论',
      '',
      '```ts',
      'const answer = 42 // 含 <html> & "引号" \'单引\'',
      '```',
      '',
      '- 中文列表项一',
      '- English item two',
      '- 特殊符号：→ ★ 💡 `inline` <tag>',
      '',
      '```',
      'line1',
      '',
      'line3',
      '```'
    ].join('\n')
    world.addPage(page('gpt-1', 'chatgpt', [rich, 'GPT-FINAL']))
    world.addPage(page('claude-1', 'claude', ['CLAUDE-REPLY']))
    const snapshot = await service.start({ prompt: '原始问题', gptTabId: 'gpt-1', claudeTabId: 'claude-1' })
    expect(snapshot.status).toBe('completed')
    // 转发内容包含完整原文（不截断、不转义变形）。
    expect(world.submitted('claude-1')[0]).toContain(rich)
    expect(world.submitted('claude-1')[0]).toContain('<GPT_RESPONSE>')
  })
})
