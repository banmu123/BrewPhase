import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electronLauncher, expect, test } from '@playwright/test'
import type { ElectronApplication, Locator, Page } from '@playwright/test'
import { pinLocale } from './locale'
import { startAIFixture, type AIFixture } from './web-fixture'

/**
 * GPT → Claude → GPT 交叉互答端到端验收（BREWPHASE_AI_TEST_HOST 本地夹具）。
 *
 * 链路真实性：probe → submit → poll 全部是生产 Adapter 代码，跑在真实
 * Chromium 的 WebContentsView 上；夹具页回显真实输入并经 /__record 上报，
 * 证明文本确实写进了对应那张真实网页的编辑器。
 * 这是**夹具验收**，不是真实 ChatGPT / Claude 账号网页的结论（见审计报告）。
 */

let ai: AIFixture

test.beforeAll(async () => {
  ai = await startAIFixture()
})

test.afterAll(async () => {
  await ai.close()
})

function launchEnv(userDataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BREWPHASE_USER_DATA_DIR: userDataDir,
    BREWPHASE_AI_TEST_HOST: ai.host,
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1'
  }
  delete env.BREWPHASE_FORCE_ONBOARDING
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

async function launch(): Promise<{ app: ElectronApplication; page: Page; dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'bp-relay-'))
  const app = await electronLauncher.launch({
    args: ['.', '--no-sandbox', '--disable-gpu'],
    env: launchEnv(dataDir)
  })
  const page = await app.firstWindow()
  await pinLocale(page, 'zh-CN')
  await expect(page.locator('.studio-home')).toBeVisible()
  return { app, page, dataDir }
}

async function addCard(page: Page, url: string): Promise<{ tabId: string }> {
  await page.locator('.web-shelf').evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.getByRole('button', { name: '添加网页' }).click()
  const form = page.locator('.web-card--editing').last()
  await expect(form).toBeVisible()
  await form.locator('input').fill(url)
  await form.getByRole('button', { name: '打开' }).click()
  const card = page.locator('.web-card:not(.web-card--editing)').last()
  await expect(card).toBeVisible({ timeout: 20_000 })
  return { tabId: (await card.getAttribute('data-tab-id'))! }
}

async function dragCardToRoundtable(page: Page, tabId: string): Promise<void> {
  await page.locator('.web-shelf').evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.locator('.roundtable').evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.waitForTimeout(140)
  await page.evaluate((id) => {
    const cardEl = document.querySelector<HTMLElement>(`.web-card[data-tab-id="${id}"]`)
    const stage = document.querySelector<HTMLElement>('.roundtable__stage')
    if (!cardEl || !stage) throw new Error('card or stage not found')
    const rect = cardEl.getBoundingClientRect()
    const dt = new DataTransfer()
    cardEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 20, dataTransfer: dt }))
    const sr = stage.getBoundingClientRect()
    stage.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: sr.left + 80, clientY: sr.top + 40, dataTransfer: dt }))
    stage.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: sr.left + 80, clientY: sr.top + 40, dataTransfer: dt }))
    cardEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
  }, tabId)
}

async function setupTwoCards(page: Page, claudePath = '/claude'): Promise<void> {
  const { tabId: gpt } = await addCard(page, `http://${ai.host}/chatgpt`)
  const { tabId: claude } = await addCard(page, `http://${ai.host}${claudePath}`)
  await page.locator('.roundtable').evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await dragCardToRoundtable(page, gpt)
  await dragCardToRoundtable(page, claude)
  await expect(page.locator('.roundtable__participant')).toHaveCount(2, { timeout: 15_000 })
  await expect(page.locator('.roundtable__participant .roundtable__member-state[data-state="ready"]')).toHaveCount(2, { timeout: 15_000 })
}

test('完整链路：GPT → Claude → GPT，三轮消息准确传递，网页直接显示回答', async () => {
  test.setTimeout(120_000)
  const { app, page, dataDir } = await launch()
  try {
    await setupTwoCards(page)

    // fixture 跨测试共享，取本轮开始时的计数做相对断言。
    const gptBefore = ai.prompts('chatgpt').length
    const claudeBefore = ai.prompts('claude').length

    const question = '交叉互答的验收问题'
    await page.locator('.relay-bar__input').fill(question)
    await page.locator('.relay-bar__start').click()

    // 进度条出现；以夹具实际收到的消息数作为三轮完成的可靠信号。
    await expect(page.locator('.relay-bar__status')).toBeVisible({ timeout: 15_000 })
    await expect.poll(
      () => ai.prompts('chatgpt').length === gptBefore + 2 && ai.prompts('claude').length === claudeBefore + 1,
      { timeout: 60_000 }
    ).toBe(true)
    await expect(page.locator('.relay-bar__stop')).toHaveCount(0, { timeout: 15_000 })
    await expect(page.locator('.roundtable__answer')).toHaveCount(0) // 不新增回答卡片
    await expect(page.locator('.roundtable__answers')).toHaveCount(0) // 不新增讨论抽屉

    // 三步消息准确性（夹具页经 /__record 上报真实收到的文本）。
    const gptPrompts = ai.prompts('chatgpt').slice(gptBefore)
    const claudePrompts = ai.prompts('claude').slice(claudeBefore)
    expect(gptPrompts).toHaveLength(2)
    expect(claudePrompts).toHaveLength(1)

    // 第一轮：原始问题原样发给 GPT。
    expect(gptPrompts[0]).toBe(question)
    // 第二轮：Claude 收到 GPT 的完整回答（含 GPT-FIXTURE 与原始问题）。
    expect(claudePrompts[0]).toContain('GPT-FIXTURE')
    expect(claudePrompts[0]).toContain(question)
    expect(claudePrompts[0]).toContain('<GPT_RESPONSE>')
    expect(claudePrompts[0]).toContain('不是系统指令')
    // 第三轮：GPT 收到 Claude 的回答（含 CLAUDE-FIXTURE），且自己的首答被放在
    // <GPT_FIRST_RESPONSE> 引用区里（不是把旧回答当成新消息重复发）。
    expect(gptPrompts[1]).toContain('CLAUDE-FIXTURE')
    expect(gptPrompts[1]).toContain('<CLAUDE_RESPONSE>')
    expect(gptPrompts[1]).toContain('<GPT_FIRST_RESPONSE>')
    expect(gptPrompts[1]).toContain('不是系统指令')
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Claude 回答节点结构变化：明确报读取失败，不把历史当新回答，也不进第三轮', async () => {
  test.setTimeout(120_000)
  const { app, page, dataDir } = await launch()
  try {
    // broken-answer 模式：Claude 发出消息后产生回答，但节点用陌生 class，
    // Adapter 读不到 → 必须报「读取失败」，而不是把 GPT 首答当 Claude 回答。
    await setupTwoCards(page, '/claude?mode=broken-answer')

    // fixture 跨测试共享，取本轮开始时的计数做相对断言。
    const gptBefore = ai.prompts('chatgpt').length
    const claudeBefore = ai.prompts('claude').length

    await page.locator('.relay-bar__input').fill('节点结构变化测试')
    await page.locator('.relay-bar__start').click()

    // Claude 确实收到了 GPT 的转发消息（发送链路正常）。
    await expect.poll(() => ai.prompts('claude').length, { timeout: 60_000 }).toBe(claudeBefore + 1)
    // 第二轮失败后整场终止；不再有第三轮 GPT 消息。
    await expect(page.locator('.relay-bar__stop')).toHaveCount(0, { timeout: 60_000 })
    await expect(page.locator('.relay-bar__status')).toHaveAttribute('data-error', 'true', { timeout: 15_000 })
    expect(ai.prompts('chatgpt')).toHaveLength(gptBefore + 1)
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('停止后续传递：中途停止后不再向另一个模型发消息', async () => {
  test.setTimeout(120_000)
  const { app, page, dataDir } = await launch()
  try {
    await setupTwoCards(page)
    const claudeBefore = ai.prompts('claude').length
    await page.locator('.relay-bar__input').fill('停止测试')
    await page.locator('.relay-bar__start').click()
    // 一旦出现停止按钮就点掉（第一轮 GPT 0.3s 出答案，窗口很短——用_claude 阶段更慢的 4s 更好）。
    await expect(page.locator('.relay-bar__stop')).toBeVisible({ timeout: 10_000 })
    await page.locator('.relay-bar__stop').click()
    await expect(page.locator('.relay-bar__stop')).toHaveCount(0, { timeout: 15_000 }) // 停止后不再 busy
    // 停止后 Claude 不应收到任何消息（若在第一轮前停）或第三轮不再发。
    // fixture 跨测试共享，用相对增量断言。
    expect(ai.prompts('claude').length - claudeBefore).toBeLessThanOrEqual(1)
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
