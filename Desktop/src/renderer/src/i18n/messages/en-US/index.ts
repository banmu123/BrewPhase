import type { Messages } from '../zh-CN'
import { browser } from './browser'
import { aiWorkspace } from './ai-workspace'
import { canvas } from './canvas'
import { coffee } from './coffee'
import { common } from './common'
import { direction } from './direction'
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
 * English dictionary. `satisfies Messages` makes a missing or misspelled key a
 * compile error instead of a runtime `undefined`.
 */
export const enUS = {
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
} satisfies Messages
