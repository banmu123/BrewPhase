import { aiWorkspace } from './ai-workspace'
import { canvas } from './canvas'
import { coffee } from './coffee'
import { common } from './common'
import { direction } from './direction'
import { browser } from './browser'
import { mcp } from './mcp'
import { navigation } from './navigation'
import { onboarding } from './onboarding'
import { remoteWrite } from './remote-write'
import { records } from './records'
import { settings } from './settings'
import { studio } from './studio'
import { sync } from './sync'
import { updateNotice } from './update-notice'
import { workspace } from './workspace'

/**
 * 简体中文字典 —— **类型基准**。`Messages` 由这份对象推断，
 * en-US 用 `satisfies Messages` 保证键集与函数签名完全一致。
 */
export const zhCN = {
  common,
  navigation,
  coffee,
  records,
  canvas,
  settings,
  sync,
  mcp,
  remoteWrite,
  onboarding,
  studio,
  browser,
  direction,
  aiWorkspace,
  workspace,
  updateNotice
}

export type Messages = typeof zhCN
