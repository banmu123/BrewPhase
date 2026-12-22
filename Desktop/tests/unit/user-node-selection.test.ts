import { describe, expect, it } from 'vitest'
import { PAGE_HELPERS } from '../../src/main/ai-chat/adapters/types'
import { USER_KEY_ATTRS, USER_SEL_CANDS } from '../../src/main/ai-chat/adapters/platforms/chatgpt'

/**
 * 2026-12-22 submit_outcome_unknown 根因修复的守护测试（真实故障：
 * ChatGPT 新版把 data-conversation-role=user 落在 sr-only 无障碍标签上，
 * innerText 只有「你说：」，消息文本在兄弟节点 data-user-message-bubble=true
 * 里——旧选择器识别到了节点，但文本归属匹配永远失败）。
 *
 * 这里的用例用 stub document 直接执行 PAGE_HELPERS 里的真实脚本函数
 * （__bpPickFirstUserList / __bpUserTrackBegin / __bpUserTrackScan），
 * 验证候选顺序、seq 不双计与「fresh 文本不含 prompt → 不确认」语义。
 * 完整 DOM 行为（含异步渲染时序）由 E2E 夹具在真实 Chromium 里验证。
 */

type FakeNode = {
  innerText: string
  attrs: Record<string, string>
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
}

function fakeNode(text: string, attrs: Record<string, string> = {}): FakeNode {
  return {
    innerText: text,
    attrs,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null
    },
    setAttribute(name, value) {
      attrs[name] = value
    }
  }
}

/** 模拟新版 ChatGPT 的三层用户消息结构：transcript-key 容器 > sr-only H4 + bubble。 */
function newUserTurn(bubbleText: string, opts?: { withBubble?: boolean; key?: string }) {
  const sr = fakeNode('你说：', { 'data-conversation-role': 'user' })
  const bubble = fakeNode(bubbleText, { 'data-user-message-bubble': 'true' })
  const turn = fakeNode('你说：\n' + bubbleText, {
    'data-transcript-key': opts?.key ?? 'user-message-fx-' + Math.random().toString(36).slice(2)
  })
  const list = opts?.withBubble === false ? [turn] : [bubble]
  return { sr, bubble, turn, list }
}

function loadHelpers(docLists: Record<string, FakeNode[]>) {
  const document = { querySelectorAll: (sel: string) => docLists[sel] ?? [] }
  const window: Record<string, unknown> = {}
  const get = new Function(
    'document',
    'window',
    PAGE_HELPERS + '\n;return { pickFirstUserList: __bpPickFirstUserList, trackBegin: __bpUserTrackBegin, trackScan: __bpUserTrackScan, normalize: __bpNormalize, seenAttr: __BP_USER_SEEN_ATTR }'
  )
  return get(document, window) as {
    pickFirstUserList: (cands: readonly string[]) => FakeNode[]
    trackBegin: (nodes: FakeNode[], keys: readonly string[]) => { seq: number }
    trackScan: (nodes: FakeNode[], keys: readonly string[]) => { seq: number; fresh: string[]; lastText: string }
    normalize: (text: string) => string
    seenAttr: string
  }
}

describe('2026-12-22 用户消息节点选取（submit_outcome_unknown 根因修复）', () => {
  const prompt = '今天是冬至，你了解冬至吗'

  it('__bpPickFirstUserList：按候选顺序取首个命中的选择器，绝不合并（防双计）', () => {
    const bubbleSel = USER_SEL_CANDS[0]
    const turnSel = USER_SEL_CANDS[1]
    const legacySel = USER_SEL_CANDS[2]
    const bubbles = [fakeNode(prompt, { 'data-user-message-bubble': 'true' })]
    const turns = [fakeNode('你说：\n' + prompt, { 'data-transcript-key': 'k1' })]
    const legacy = [fakeNode(prompt, { 'data-conversation-role': 'user' })]

    // 首选命中 → 只返回首选节点集
    const h1 = loadHelpers({ [bubbleSel]: bubbles, [turnSel]: turns, [legacySel]: legacy })
    expect(h1.pickFirstUserList(USER_SEL_CANDS)).toEqual(bubbles)

    // 首选空 → 走次选（transcript-key 容器）
    const h2 = loadHelpers({ [bubbleSel]: [], [turnSel]: turns, [legacySel]: legacy })
    expect(h2.pickFirstUserList(USER_SEL_CANDS)).toEqual(turns)

    // 前两级都空 → 旧版兜底
    const h3 = loadHelpers({ [bubbleSel]: [], [turnSel]: [], [legacySel]: legacy })
    expect(h3.pickFirstUserList(USER_SEL_CANDS)).toEqual(legacy)

    // 全部空 → 空集
    const h4 = loadHelpers({})
    expect(h4.pickFirstUserList(USER_SEL_CANDS)).toHaveLength(0)
  })

  it('新版结构：Begin 空基线 → bubble 出现 → scan fresh 文本含 prompt、seq 恰好 +1（不双计）', () => {
    const bubbleSel = USER_SEL_CANDS[0]
    // 提交前：新会话页面上没有任何用户消息节点。
    const before: Record<string, FakeNode[]> = {}
    const h = loadHelpers(before)
    h.trackBegin(h.pickFirstUserList(USER_SEL_CANDS), [...USER_KEY_ATTRS])

    // 点击发送后：真实结构出现（sr-only + bubble 兄弟，同在容器内）。
    // 关键：**只有 bubble 会被扫描**（首选选择器命中）——sr-only 标签不参与，
    // 同一消息只计一次。
    const { sr, bubble } = newUserTurn(prompt)
    void sr
    before[bubbleSel] = [bubble]

    const scan = h.trackScan(h.pickFirstUserList(USER_SEL_CANDS), [...USER_KEY_ATTRS])
    expect(scan.seq).toBe(1)
    expect(scan.fresh).toHaveLength(1)
    expect(h.normalize(scan.fresh[0]).indexOf(h.normalize(prompt))).toBe(0)
  })

  it('守护：若错误地合并 sr-only 与 bubble 两套节点，同一消息会被双计（pickFirst 必要性）', () => {
    const h = loadHelpers({})
    h.trackBegin([], [...USER_KEY_ATTRS])
    const { sr, bubble } = newUserTurn(prompt)
    // 模拟「合并扫描」的错误实现：两个节点都进扫描集。
    const scan = h.trackScan([sr, bubble], [...USER_KEY_ATTRS])
    // 两个节点都无稳定 key、无标记 → 都算 fresh → seq=2 ≠ 1。
    expect(scan.seq).toBe(2)
  })

  it('根因守护：sr-only 标签文本「你说：」不含 prompt → 文本归属匹配失败（outcome_unknown 的依据）', () => {
    const h = loadHelpers({})
    h.trackBegin([], [...USER_KEY_ATTRS])
    const srOnly = fakeNode('你说：', { 'data-conversation-role': 'user' })
    const scan = h.trackScan([srOnly], [...USER_KEY_ATTRS])
    // fresh 被识别（节点出现了），但文本永远不含 prompt → 确认循环 5s 内
    // 必然超时 → submit_outcome_unknown。修复前旧选择器命中的正是这种节点。
    expect(scan.fresh).toHaveLength(1)
    expect(h.normalize(scan.fresh[0]).indexOf(h.normalize(prompt))).toBe(-1)
  })

  it('transcript-key 路径：容器有稳定 key，Begin 后新容器走 key 路径（fresh 文本仍含 prompt）', () => {
    const turnSel = USER_SEL_CANDS[1]
    // 页面已有历史 turn（key 在基线里）。
    const oldTurn = fakeNode('你说：\n旧问题', { 'data-transcript-key': 'user-message-old-0' })
    const docLists: Record<string, FakeNode[]> = { [turnSel]: [oldTurn] }
    const h = loadHelpers(docLists)
    h.trackBegin(h.pickFirstUserList(USER_SEL_CANDS), [...USER_KEY_ATTRS])

    // 新消息 turn 出现：key 不在基线 → fresh。容器文本带「你说：」前缀
    // （真实页面如此），归属匹配用 indexOf，不要求前缀为 0。
    const newTurn = fakeNode('你说：\n' + prompt, { 'data-transcript-key': 'user-message-new-1' })
    docLists[turnSel] = [oldTurn, newTurn]
    const scan = h.trackScan(h.pickFirstUserList(USER_SEL_CANDS), [...USER_KEY_ATTRS])
    expect(scan.seq).toBe(1)
    expect(h.normalize(scan.fresh[0]).indexOf(h.normalize(prompt))).toBeGreaterThan(-1)
  })
})
