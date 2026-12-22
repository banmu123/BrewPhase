import { useEffect, useState } from 'react'
import { useI18n } from '../../i18n'
import { useRoundtableStore } from './roundtable-store'
import { useRoundtableRelayStore } from './roundtable-relay-store'
import { RELAY_USER_PROMPT_MAX_CHARS } from '@shared/contracts'

/**
 * GPT ↔ Claude 交叉互答的**最小交互条**。
 *
 * 严格克制：只有一个问题输入框、开始/停止按钮、一行进度文字。
 * 回答正文不在这里——它直接出现在圆桌里两张真实网页各自的对话中。
 * 不新增聊天窗口、不复制回答卡片、不显示模型推理。
 */
export function RoundtableRelayBar() {
  const { t } = useI18n()
  const snapshot = useRoundtableRelayStore((state) => state.snapshot)
  const error = useRoundtableRelayStore((state) => state.error)
  const start = useRoundtableRelayStore((state) => state.start)
  const stop = useRoundtableRelayStore((state) => state.stop)
  const [draft, setDraft] = useState('')

  useEffect(() => {
    void useRoundtableRelayStore.getState().hydrate()
  }, [])

  // 圆桌成员增减后，旧的「成员不满足」错误已经过时——清掉它，
  // 否则用户加齐卡片后还看到上一条报错，误以为功能不可用。
  const memberSignature = useRoundtableStore((state) => state.snapshot.participantTabIds.join(','))
  useEffect(() => {
    useRoundtableRelayStore.getState().clearError()
  }, [memberSignature])

  const running = snapshot?.status === 'running'
  const busy = running

  const submit = (event: React.FormEvent): void => {
    event.preventDefault()
    if (!draft.trim() || busy) return
    const value = draft.trim()
    setDraft('')
    void start(value)
  }

  return (
    <form className="relay-bar" onSubmit={submit}>
      <div className="relay-bar__row">
        <input
          className="relay-bar__input"
          placeholder={t.studio.relay.placeholder}
          aria-label={t.studio.relay.placeholder}
          value={draft}
          maxLength={RELAY_USER_PROMPT_MAX_CHARS}
          onChange={(event) => setDraft(event.target.value)}
          disabled={busy}
        />
        {busy ? (
          <button type="button" className="relay-bar__stop" onClick={() => void stop()}>
            {t.studio.relay.stop}
          </button>
        ) : (
          <button type="submit" className="relay-bar__start" disabled={!draft.trim()}>
            {t.studio.relay.start}
          </button>
        )}
      </div>
      {(running || error) && (
        <p className="relay-bar__status" role="status" data-error={Boolean(error)}>
          {error ?? progressText(snapshot?.currentTurn ?? 0, snapshot?.totalTurns ?? 3, t.studio.relay)}
        </p>
      )}
    </form>
  )
}

function progressText(turn: number, totalTurns: number, strings: { step: (current: number, total: number) => string }): string {
  if (turn <= 0) return ''
  return strings.step(turn, totalTurns)
}
