import { create } from 'zustand'
import type { RelaySnapshot } from '@shared/contracts'
import { api } from '../../shared/api'
import { useRoundtableStore } from './roundtable-store'

/**
 * GPT ↔ Claude 交叉互答的渲染层状态。
 *
 * 只承载**进度与反馈**：当前第几轮、是否在跑、错误。回答正文不进 store、
 * 不进 DOM——它直接出现在各自真实网页里。主进程广播是唯一事实来源，
 * 两个圆桌窗口同态。
 */
type RoundtableRelayStore = {
  snapshot: RelaySnapshot | null
  error: string | null
  hydrate: () => Promise<void>
  applySnapshot: (payload: RelaySnapshot | null) => void
  /** 从当前圆桌成员里选出 GPT / Claude 两张卡并发起互答。 */
  start: (prompt: string) => Promise<void>
  stop: () => Promise<void>
  clearError: () => void
}

export const useRoundtableRelayStore = create<RoundtableRelayStore>((set, get) => ({
  snapshot: null,
  error: null,

  hydrate: async () => {
    try {
      set({ snapshot: await api.roundtableRelay.last() })
    } catch (error) {
      console.error('[roundtable-relay] hydrate failed', error)
    }
  },

  applySnapshot: (payload) => {
    set({ snapshot: payload, error: payload?.error ?? null })
  },

  start: async (prompt) => {
    if (!prompt.trim()) {
      set({ error: '先输入一个讨论问题' })
      return
    }
    set({ error: null })
    try {
      // **向主进程现拉最新成员表**——本地缓存的 snapshot 可能滞后于刚加入的卡片。
      // 平台身份由主进程按实时 URL 严格识别；这里不猜、不传平台名。
      const roundtable = await api.roundtable.state()
      const tabIds = roundtable.participantTabIds
      if (tabIds.length < 2) {
        set({ error: `圆桌里当前只有 ${tabIds.length} 张网页——需要 ChatGPT 与 Claude 各一张` })
        return
      }
      const statuses = await api.roundtableAI.describe([...tabIds])
      const gptCards = statuses.filter((item) => item.platformId === 'chatgpt' && item.adapted)
      const claudeCards = statuses.filter((item) => item.platformId === 'claude' && item.adapted)
      // 每个平台需要且仅需要一张；不唯一则明确报错，不擅自挑选。
      if (gptCards.length !== 1 || claudeCards.length !== 1) {
        set({
          error: `需要恰好一张 ChatGPT 网页和一张 Claude 网页（当前识别到 ChatGPT ${gptCards.length} 张、Claude ${claudeCards.length} 张；普通网页不参与互答）`
        })
        return
      }
      const [gpt, claude] = [gptCards[0], claudeCards[0]]
      // 区分「真未登录」与「识别异常」：unknown = 输入框探测失败（页面可能改版），
      // 提示用户截图反馈而不是去登录。
      const unknown = [gpt.login === 'unknown' ? 'ChatGPT' : null, claude.login === 'unknown' ? 'Claude' : null].filter(Boolean)
      if (unknown.length > 0) {
        set({ error: `无法识别 ${unknown.join(' 与 ')} 网页的输入框（页面可能已改版）——请截图这条提示反馈` })
        return
      }
      const notSignedIn = [gpt.login !== 'logged_in' ? 'ChatGPT' : null, claude.login !== 'logged_in' ? 'Claude' : null].filter(Boolean)
      if (notSignedIn.length > 0) {
        set({ error: `${notSignedIn.join(' 与 ')} 网页需要先登录——在卡片里完成登录后再开始互答` })
        return
      }
      const snapshot = await api.roundtableRelay.start({ prompt: prompt.trim(), gptTabId: gpt.tabId, claudeTabId: claude.tabId })
      set({ snapshot })
    } catch (caught) {
      set({ error: String(caught instanceof Error ? caught.message : caught) })
    }
  },

  stop: async () => {
    try {
      await api.roundtableRelay.cancel()
    } catch (error) {
      console.error('[roundtable-relay] cancel failed', error)
    }
  },

  clearError: () => set({ error: null })
}))

/** 主进程广播 → store。返回解绑函数；App 挂载时调一次（两个窗口都会走到）。 */
export function subscribeRoundtableRelay(): () => void {
  return api.roundtableRelay.onChanged((payload) => {
    useRoundtableRelayStore.getState().applySnapshot(payload)
  })
}

export function resetRoundtableRelayStoreForTesting(): void {
  useRoundtableRelayStore.setState({ snapshot: null, error: null })
}
