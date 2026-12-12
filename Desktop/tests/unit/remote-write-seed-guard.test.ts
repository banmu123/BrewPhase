import { describe, expect, it, vi } from 'vitest'
import {
  SEED_SCENARIOS,
  defaultUserDataDir,
  evaluateSeedGuard,
  seedRemoteWrite,
  type SeedGuardInput
} from '../../src/main/dev/remote-write-seed'

/**
 * Seed 四道门的单元测试。
 *
 * 这些用例守的是「**绝不在真实用户库上造提案**」这条线：打包版、缺隔离声明、
 * 默认数据目录、临时目录之外、路径解析不了——任一条命中都必须拒绝，且拒绝时
 * 不能碰任何服务（`seedRemoteWrite` 的拒绝分支不调用 propose）。
 */

const TEMP = '/tmp'
const ISOLATED = '/tmp/brewphase-seed-test/ud'
const DEFAULT_DIR = '/Users/someone/Library/Application Support/BrewPhase'

function input(overrides: Partial<SeedGuardInput> = {}): SeedGuardInput {
  return {
    isPackaged: false,
    scenario: 'create_record',
    isolationFlag: '1',
    userDataDir: ISOLATED,
    defaultUserDataDir: DEFAULT_DIR,
    tempRoots: [TEMP],
    realpath: (path) => path,
    ...overrides
  }
}

describe('Seed 门 1：打包版', () => {
  it('打包版一律拒绝，即便其余条件全部满足', () => {
    const decision = evaluateSeedGuard(input({ isPackaged: true }))
    expect(decision).toEqual({ ok: false, reason: 'packaged-build' })
  })
})

describe('Seed 门 2：场景白名单', () => {
  it('未设置场景 → 拒绝', () => {
    expect(evaluateSeedGuard(input({ scenario: undefined }))).toEqual({
      ok: false,
      reason: 'missing-scenario'
    })
  })

  it('不在白名单的场景 → 拒绝', () => {
    expect(evaluateSeedGuard(input({ scenario: 'delete_everything' }))).toEqual({
      ok: false,
      reason: 'unknown-scenario'
    })
  })

  it('白话名单内的每个场景都能通过（防止白名单与实现漂移）', () => {
    for (const scenario of SEED_SCENARIOS) {
      expect(evaluateSeedGuard(input({ scenario })).ok).toBe(true)
    }
  })
})

describe('Seed 门 3：隔离声明', () => {
  it('没有 BREWPHASE_TEST_ISOLATION=1 → 拒绝', () => {
    expect(evaluateSeedGuard(input({ isolationFlag: undefined }))).toEqual({
      ok: false,
      reason: 'missing-isolation-flag'
    })
    expect(evaluateSeedGuard(input({ isolationFlag: '0' }))).toEqual({
      ok: false,
      reason: 'missing-isolation-flag'
    })
    expect(evaluateSeedGuard(input({ isolationFlag: 'true' }))).toEqual({
      ok: false,
      reason: 'missing-isolation-flag'
    })
  })
})

describe('Seed 门 4：数据目录必须真的隔离', () => {
  it('缺少 userData 目录 → 拒绝', () => {
    expect(evaluateSeedGuard(input({ userDataDir: undefined }))).toEqual({
      ok: false,
      reason: 'missing-user-data-dir'
    })
  })

  it('相对路径 → 拒绝', () => {
    expect(evaluateSeedGuard(input({ userDataDir: 'brewphase-desktop' }))).toEqual({
      ok: false,
      reason: 'relative-user-data-dir'
    })
  })

  it('默认用户数据目录 → 拒绝', () => {
    expect(
      evaluateSeedGuard(
        input({ userDataDir: DEFAULT_DIR, realpath: (path) => path })
      )
    ).toEqual({ ok: false, reason: 'outside-temp-root' })
  })

  it('临时目录之外（例如 App Support）→ 拒绝', () => {
    expect(
      evaluateSeedGuard(input({ userDataDir: '/Users/someone/brewphase-test' }))
    ).toEqual({ ok: false, reason: 'outside-temp-root' })
  })

  it('恰好等于默认目录（且默认目录在临时目录下）→ 拒绝', () => {
    expect(
      evaluateSeedGuard(
        input({ userDataDir: '/tmp/some-ud', defaultUserDataDir: '/tmp/some-ud' })
      )
    ).toEqual({ ok: false, reason: 'default-user-data-dir' })
  })

  it('多个临时根：命中任一即可（macOS 的 /tmp 与 /var/folders）', () => {
    const decision = evaluateSeedGuard(
      input({ userDataDir: '/private/tmp/r2k17-a', tempRoots: ['/var/folders/xx', '/private/tmp'] })
    )
    expect(decision.ok).toBe(true)
  })

  it('临时目录本身太宽，不算隔离 → 拒绝', () => {
    expect(evaluateSeedGuard(input({ userDataDir: '/tmp' }))).toEqual({
      ok: false,
      reason: 'outside-temp-root'
    })
  })

  it('软链解析后跑到临时目录外 → 拒绝（realpath 生效）', () => {
    const decision = evaluateSeedGuard(
      input({
        userDataDir: '/tmp/looks-isolated',
        realpath: (path) =>
          path === '/tmp/looks-isolated' ? DEFAULT_DIR : path
      })
    )
    expect(decision).toEqual({ ok: false, reason: 'outside-temp-root' })
  })

  it('目录不存在 / 解析失败 → 拒绝', () => {
    const decision = evaluateSeedGuard(
      input({
        realpath: () => {
          throw new Error('ENOENT')
        }
      })
    )
    expect(decision).toEqual({ ok: false, reason: 'unresolvable-user-data-dir' })
  })

  it('合法隔离目录 → 通过，并回传解析后的目录', () => {
    const decision = evaluateSeedGuard(input())
    expect(decision.ok).toBe(true)
    if (decision.ok) {
      expect(decision.scenario).toBe('create_record')
      expect(decision.resolvedDir).toBe('/tmp/brewphase-seed-test/ud')
    }
  })

  it('默认目录辅助函数与 appData/appName 一致', () => {
    expect(defaultUserDataDir('/Users/x/Library/Application Support', 'BrewPhase')).toBe(
      '/Users/x/Library/Application Support/BrewPhase'
    )
  })
})

describe('Seed 执行：拒绝路径不触达任何服务', () => {
  it('判定失败时不调用 propose，也不碰 records', () => {
    const propose = vi.fn()
    const createFromDraft = vi.fn()
    const outcome = seedRemoteWrite(
      { ok: false, reason: 'outside-temp-root' },
      {
        remoteWrite: { propose } as never,
        records: { createFromDraft } as never
      }
    )
    expect(outcome).toEqual({ ran: false, reason: 'outside-temp-root', proposals: [] })
    expect(propose).not.toHaveBeenCalled()
    expect(createFromDraft).not.toHaveBeenCalled()
  })
})
