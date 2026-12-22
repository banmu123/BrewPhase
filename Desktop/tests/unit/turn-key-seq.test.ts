import { describe, expect, it } from 'vitest'
import { PAGE_HELPERS } from '../../src/main/ai-chat/adapters/types'

/**
 * 2026-12-22「answer never stabilized」根因修复的守护测试：
 * ChatGPT 把 data-turn-key 放在包含 answer 的外层 turn 容器上，answer 节点
 * 自身没有 key——旧的 __bpTurnSeq 只读自身属性，key 提取落空退回节点计数，
 * 虚拟列表卸载旧回答时计数抖动 → isNewAnswer 反复失效 → 180s 超时不转发。
 *
 * 修复：key 提取加 closest() 祖先查找；同一调用内同 key 去重（一个 turn
 * 容器含多个 answer 不重复计数）；keyMode 一旦激活绝不退回节点计数。
 * 用 stub document（支持 closest）直接执行 PAGE_HELPERS 里的真实脚本函数。
 * 完整 DOM 行为由 E2E 与真实网页验证（见审计日志）。
 */

type FakeNode = {
  innerText: string
  attrs: Record<string, string>
  parent?: FakeNode | null
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  closest(selector: string): FakeNode | null
}

function fakeNode(text: string, attrs: Record<string, string> = {}, parent: FakeNode | null = null): FakeNode {
  return {
    innerText: text,
    attrs,
    parent,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null
    },
    setAttribute(name, value) {
      attrs[name] = value
    },
    closest(selector) {
      const attr = selector.slice(1, -1)
      let cur: FakeNode | null = this
      while (cur) {
        if (Object.prototype.hasOwnProperty.call(cur.attrs, attr)) return cur
        cur = cur.parent ?? null
      }
      return null
    }
  }
}

function makeDoc() {
  return { querySelectorAll: () => [] }
}

/** 提取 PAGE_HELPERS 里的真实 __bpTurnSeq（stub document/window）。 */
function loadTurnSeq() {
  const get = new Function(
    'document',
    'window',
    PAGE_HELPERS + '\n;return { turnSeq: __bpTurnSeq, state: () => window.__bpTurnSeqState }'
  )
  return get(makeDoc(), {}) as {
    turnSeq: (nodes: FakeNode[], keyAttrs: readonly string[]) => number
    state: () => { seen: Record<string, number>; max: number; keyMode: boolean }
  }
}

const KEY_ATTRS = ['data-turn-key', 'data-chatgpt-selection-message-id', 'data-message-id'] as const

/** 新版真实结构：turn 容器带 data-turn-key，answer 节点是它的子节点（自身无 key）。 */
function answerInTurn(key: string, text: string): { answer: FakeNode; turn: FakeNode } {
  const turn = fakeNode('你说：\n' + text, { 'data-turn-key': key })
  const answer = fakeNode(text, {}, turn)
  return { answer, turn }
}

describe('2026-12-22 __bpTurnSeq turn-key 祖先识别（answer never stabilized 根因修复）', () => {
  it('answer 自身带 key：正常计数', () => {
    const h = loadTurnSeq()
    const a1 = fakeNode('答 1', { 'data-turn-key': 'k1' })
    expect(h.turnSeq([a1], KEY_ATTRS)).toBe(1)
    const a2 = fakeNode('答 2', { 'data-turn-key': 'k2' })
    expect(h.turnSeq([a1, a2], KEY_ATTRS)).toBe(2)
  })

  it('answer 自身无 key、祖先容器带 key：closest 提取成功', () => {
    const h = loadTurnSeq()
    const { answer } = answerInTurn('turn-1', '答 1')
    expect(h.turnSeq([answer], KEY_ATTRS)).toBe(1)
  })

  it('两个 answer 对应两个不同祖先 key：seq=2', () => {
    const h = loadTurnSeq()
    const { answer: a1 } = answerInTurn('turn-1', '答 1')
    const { answer: a2 } = answerInTurn('turn-2', '答 2')
    expect(h.turnSeq([a1, a2], KEY_ATTRS)).toBe(2)
  })

  it('相同 key 卸载后重新挂载：不重复计数、seq 不回退', () => {
    const h = loadTurnSeq()
    const { answer: a1 } = answerInTurn('turn-1', '答 1')
    expect(h.turnSeq([a1], KEY_ATTRS)).toBe(1)
    // 虚拟列表卸载（节点从扫描集消失）
    expect(h.turnSeq([], KEY_ATTRS)).toBe(1)
    // 重新挂载（同 key 的新 DOM 节点——真实场景 React 重建元素）
    const { answer: a1Remount } = answerInTurn('turn-1', '答 1')
    expect(h.turnSeq([a1Remount], KEY_ATTRS)).toBe(1)
    expect(h.state().seen['data-turn-key:turn-1']).toBe(1)
    expect(h.state().max).toBe(1)
  })

  it('一个 turn 容器包含多个 answer 节点：同 key 只计一次', () => {
    const h = loadTurnSeq()
    const turn = fakeNode('你说：\n答', { 'data-turn-key': 'turn-1' })
    const a1 = fakeNode('答', {}, turn)
    const a2 = fakeNode('答', {}, turn)
    expect(h.turnSeq([a1, a2], KEY_ATTRS)).toBe(1)
    expect(h.state().max).toBe(1)
  })

  it('历史消息与新消息共存：submit 基线登记旧 key，新 key 使 seq +1', () => {
    const h = loadTurnSeq()
    const { answer: oldAnswer } = answerInTurn('turn-old', '旧回答')
    // submit baseline：发送前的回答集合。
    const baseline = h.turnSeq([oldAnswer], KEY_ATTRS)
    expect(baseline).toBe(1)
    // 发送后：新回答出现（key 不在基线）。
    const { answer: newAnswer } = answerInTurn('turn-new', '新回答')
    expect(h.turnSeq([oldAnswer, newAnswer], KEY_ATTRS)).toBe(2)
    expect(2 > baseline).toBe(true)
  })

  it('submit baseline 与 poll 识别一致：同一 state 下先取基线再取新序号', () => {
    const h = loadTurnSeq()
    const { answer: a1 } = answerInTurn('turn-1', '答 1')
    const baseline = h.turnSeq([a1], KEY_ATTRS)
    const { answer: a2 } = answerInTurn('turn-2', '答 2')
    const after = h.turnSeq([a1, a2], KEY_ATTRS)
    expect(after).toBe(baseline + 1)
    // poll 再读（同一批节点）→ 序号稳定不变。
    expect(h.turnSeq([a1, a2], KEY_ATTRS)).toBe(after)
  })

  it('虚拟列表节点数量 2→1→2：seq 不回退、不重复计数（旧实现在此抖动）', () => {
    const h = loadTurnSeq()
    const { answer: a1 } = answerInTurn('turn-1', '答 1')
    const { answer: a2 } = answerInTurn('turn-2', '答 2')
    const seqs: number[] = []
    seqs.push(h.turnSeq([a1, a2], KEY_ATTRS)) // 2
    seqs.push(h.turnSeq([a2], KEY_ATTRS)) // 旧回答被卸载 → 1 个节点
    seqs.push(h.turnSeq([a1, a2], KEY_ATTRS)) // 重新挂载 → 2 个节点
    expect(seqs).toEqual([2, 2, 2])
    expect(h.state().max).toBe(2)
  })

  it('模式一致性：keyMode 激活后，全部节点暂时拿不到 key 也绝不退回节点计数', () => {
    const h = loadTurnSeq()
    const { answer: a1 } = answerInTurn('turn-1', '答 1')
    expect(h.turnSeq([a1], KEY_ATTRS)).toBe(1)
    expect(h.state().keyMode).toBe(true)
    // 改版瞬间：扫描集里 2 个节点都拿不到 key（例如属性短暂移除）。
    const noKey = [fakeNode('x'), fakeNode('y')]
    // 旧实现会返回 nodes.length=2（与 max=1 冲突，序号抖动）；修复后返回 max。
    expect(h.turnSeq(noKey, KEY_ATTRS)).toBe(1)
  })

  it('从未见过 key 的页面保持 fallback（节点计数），与旧行为兼容', () => {
    const h = loadTurnSeq()
    const n1 = fakeNode('a')
    const n2 = fakeNode('b')
    expect(h.turnSeq([n1], KEY_ATTRS)).toBe(1)
    expect(h.turnSeq([n1, n2], KEY_ATTRS)).toBe(2)
    expect(h.state().keyMode).toBe(false)
  })
})
