import { describe, expect, it } from 'vitest'
import { evaluateRemoteWriteGuard } from '../../src/main/remote/remote-write-guard'
import { emptyGrantContext, type GrantContextState, type InstalledGrant } from '../../src/main/remote/grant-context'

const GRANT_ID = 'grt_a'
const CTX = 'gc_a'
const USER = 'user-1'

function grant(overrides: Partial<InstalledGrant> = {}): InstalledGrant {
  return {
    grantCtx: CTX,
    grantId: GRANT_ID,
    clientId: 'chatgpt',
    clientName: 'ChatGPT',
    scopes: ['records:read'],
    boundUserId: USER,
    epoch: 1,
    ...overrides
  }
}

function state(grants: InstalledGrant[], ready = true): GrantContextState {
  const s = emptyGrantContext()
  s.ready = ready
  s.epoch = 1
  for (const g of grants) s.grants.set(g.grantCtx, g)
  return s
}

describe('Remote Write Grant Guard（P2-B2B-2，fail-closed；5.3C.2 起返回结构化原因）', () => {
  it('正常：映射存在、用户匹配、未撤销 → ok', () => {
    expect(
      evaluateRemoteWriteGuard({
        grantId: GRANT_ID,
        grants: state([grant()]),
        boundUserId: USER,
        revokedContexts: new Set()
      })
    ).toEqual({ ok: true })
  })

  it('Guard 输入 grantId 缺失（空串）→ invalid_input', () => {
    expect(
      evaluateRemoteWriteGuard({
        grantId: '',
        grants: state([grant()]),
        boundUserId: USER,
        revokedContexts: new Set()
      })
    ).toEqual({ ok: false, reason: 'invalid_input' })
  })

  it('上下文表未就绪（断线/未握手）→ context_not_ready（不是 revoked）', () => {
    expect(
      evaluateRemoteWriteGuard({
        grantId: GRANT_ID,
        grants: state([grant()], false),
        boundUserId: USER,
        revokedContexts: new Set()
      })
    ).toEqual({ ok: false, reason: 'context_not_ready' })
  })

  it('没有绑定用户 → no_bound_user', () => {
    expect(
      evaluateRemoteWriteGuard({
        grantId: GRANT_ID,
        grants: state([grant()]),
        boundUserId: null,
        revokedContexts: new Set()
      })
    ).toEqual({ ok: false, reason: 'no_bound_user' })
  })

  it('Grant 不存在（映射不到 grantId）→ grant_not_installed', () => {
    expect(
      evaluateRemoteWriteGuard({
        grantId: 'grt_unknown',
        grants: state([grant()]),
        boundUserId: USER,
        revokedContexts: new Set()
      })
    ).toEqual({ ok: false, reason: 'grant_not_installed' })
  })

  it('Grant 与 Cloud User 不匹配 → user_mismatch', () => {
    expect(
      evaluateRemoteWriteGuard({
        grantId: GRANT_ID,
        grants: state([grant({ boundUserId: 'user-2' })]),
        boundUserId: USER,
        revokedContexts: new Set()
      })
    ).toEqual({ ok: false, reason: 'user_mismatch' })
  })

  it('revokedContexts 命中（Grant 已撤销）→ revoked', () => {
    expect(
      evaluateRemoteWriteGuard({
        grantId: GRANT_ID,
        grants: state([grant()]),
        boundUserId: USER,
        revokedContexts: new Set([CTX])
      })
    ).toEqual({ ok: false, reason: 'revoked' })
  })

  it('同一 grantId 有多条 ctx 时，任一条异常即整体拒绝（防御性）', () => {
    expect(
      evaluateRemoteWriteGuard({
        grantId: GRANT_ID,
        grants: state([
          grant(),
          grant({ grantCtx: 'gc_b', boundUserId: 'user-2' })
        ]),
        boundUserId: USER,
        revokedContexts: new Set()
      })
    ).toEqual({ ok: false, reason: 'user_mismatch' })
  })

  it('重连后新 ctx（旧 ctx 已移除 + 新撤销集合）→ 按新快照判定', () => {
    expect(
      evaluateRemoteWriteGuard({
        grantId: GRANT_ID,
        grants: state([grant({ grantCtx: 'gc_new', epoch: 2 })]),
        boundUserId: USER,
        revokedContexts: new Set([CTX]) // 旧 ctx 仍在撤销集合，但已不在 grants 表
      })
    ).toEqual({ ok: true })
  })
})
