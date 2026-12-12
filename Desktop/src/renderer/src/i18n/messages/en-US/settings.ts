/**
 * Remote access (Remote MCP). Deliberately conservative wording: we do not
 * promise "cannot be compromised"; we only state what is actually true —
 * local final veto, and best-effort auditing.
 */
export const remote = {
  title: 'Remote access',
  lead: 'Let a cloud AI (such as ChatGPT) read records, beans and canvases on this computer through BrewPhase Cloud. Off by default; when off, no connection is ever opened.',
  toggle: 'Allow remote access',
  toggleOnHint: 'On. The cloud AI can call 8 read-only tools.',
  toggleOffHint: 'Off. No outbound connection is made.',
  enable: 'Resume connection',
  disable: 'Turn off',
  confirmTitle: 'Confirm the scope before enabling',
  confirmBody: 'Once enabled, the AI clients you authorised on the cloud can read:',
  confirmReadonly: 'Read only. Remote access provides no writing, deletion, command execution or file reading, and never copies your data to the cloud.',
  confirm: 'Enable',
  cancel: 'Cancel',
  state: 'Connection',
  states: {
    idle: 'Not connected',
    connecting: 'Connecting',
    handshaking: 'Handshaking',
    online: 'Connected',
    draining: 'Draining',
    backoff: 'Waiting to reconnect',
    blocked: 'Blocked (needs attention)'
  },
  device: 'Device',
  notPaired: 'Not paired',
  boundUser: 'Bound user',
  noUser: 'Not bound',
  serviceable: 'Serviceable',
  yes: 'Yes',
  no: 'No',
  reasons: {
    remote_disabled: 'switch is off',
    user_mismatch: 'signed-in account differs from the bound user',
    db_unavailable: 'local database is not ready',
    services_unavailable: 'local services are not ready',
    shutting_down: 'shutting down',
    blocked: 'needs attention (blocked)'
  },
  lastActive: 'Last active',
  never: '—',
  blockedTitle: 'Remote access is blocked',
  unbind: 'Unbind and pair again',
  /** Safety panel (status + turn-off entry, shown to enabled users while the full panel is hidden). */
  safetyLead:
    'Remote access is currently on. Review its status here and turn it off; when off, no outbound connection is made.',
  /** Switch persist failure: the only state where memory says off but disk says on. */
  /** P2-B2B-5.3C.1: remote write control plane (kill switch) — four states. */
  controlTitle: 'Remote write status',
  // P2-B2B-5.5A: wording is governed by REMOTE_MCP_WRITE_REVOCATION_CONTRACT.md.
  // "fully stopped" is forbidden here — 5.4 proved a transaction that already
  // passed its local authorization check can COMMIT after Cloud is DISABLED.
  controlEnabled: 'Remote write is enabled: new operations can be issued a write lease.',
  controlDraining:
    'Stopping new write authorizations. Operations that already received a lease may still complete.',
  controlDrainingNote:
    'If a device is offline or its process is suspended, the result may take longer to confirm.',
  controlDisabled: 'Issuing new write authorizations has stopped.',
  controlDisabledNote:
    'The server-side lease window has closed, but an operation that already passed its local authorization check may still commit after the device resumes.',
  controlUnknown:
    'Remote write status cannot be confirmed right now (offline or the query failed). This does not mean remote write is stopped.',
  controlOutstanding: (count: number) => `In flight: ${count}`,
  controlGeneration: (value: number) => `State generation: ${value}`,
  controlLastSync: (at: string) => `Last synced: ${at}`,
  controlNeverSynced: 'Never synced successfully',
  controlReasonUnavailable: 'Not connected to Cloud, or the request failed',
  controlReasonUnauthorized: 'Device authorization is no longer valid',
  controlReasonMalformed: 'Cloud returned an incomplete payload',
  controlReasonTimeout: 'The query timed out',
  /** P2-B2B-5.5A: versioned risk acknowledgement before enabling. */
  contractCalloutTitle: 'Confirm the revocation limits before enabling',
  contractCalloutBody:
    'Revocation stops new authorizations; it cannot instantly undo a write that is already in progress. Please read and confirm before enabling.',
  contractCalloutAction: 'Review and confirm',
  contractTitle: 'Remote write revocation limits',
  contractIntro:
    'Read each item. These are the real capability boundaries of the system, not a disclaimer.',
  contractPoint1:
    'Remote writes use a time-limited execution lease, and every write needs your confirmation on this device.',
  contractPoint2:
    'The kill switch only stops **new** leases; it does not withdraw a lease that was already issued.',
  contractPoint3:
    'A device can be suspended after it passed the authorization check (sleep, stall, suspended process).',
  contractPoint4:
    'After it resumes, the old transaction may still commit — even when Cloud already reports DISABLED.',
  contractPoint5:
    'DISABLED therefore does not provide an immediate, absolute revocation guarantee.',
  contractPoint6:
    'If a write times out, do not simply repeat it: call get_write_status to learn the business outcome first.',
  contractCheckbox: 'I have read and understand these limits',
  contractAccept: 'Accept and enable remote access',
  contractCancel: 'Cancel',
  contractVersionNote: (version: number) => `Acknowledged version: v${version}`,
  contractAccountNote: 'The record is bound to the account signed in on this device.',
  contractAcceptedNote: 'You have acknowledged the current revocation limits.',
  contractRevoke: 'Withdraw and pause remote access',
  contractSaveFailed: 'The acknowledgement could not be saved. Check disk/permissions and retry.',
  switchPersistTitle: 'The switch state may not have been saved',
  switchPersistDisableBody:
    'Remote access is off for this run, but the off state could not be written to the local config. After restarting the app it may come back on — if so, turn it off here again.',
  switchPersistEnableBody:
    'The on state could not be written to the local config, so remote access stays off. Check the local disk / permissions and try again.',
  /** R2K4: user-facing explanations for pause reasons (fixed order user → session → security). */
  loginRequired: 'Sign in to your CommitBrew account before trusting this device.',
  loginPending: 'Signing in — wait until the account is ready before trusting this device.',
  pauseSectionTitle: 'Advanced security',
  pauseSectionLead: 'While any of these reasons is active, no remote connection is established.',
  pauseReasonUser: 'You paused all connections',
  pauseReasonSession: 'Your account session has ended',
  pauseReasonSecurity: 'This device needs re-verification',
  pauseResumeHint: '“Resume connection” only clears your own pause; session and security states need re-login or re-trusting the device.',
  deviceSection: 'My devices',
  /** state.json startup diagnostics (fail-closed already prevents connections; this explains why). */
  stateProblemTitle: 'Remote access configuration problem',
  stateProblemCorruptBody:
    'The local remote access config (state.json) is corrupt and is treated as off: no connection is made. Resolve the disk / file issue before enabling it again.',
  stateProblemUnreadableBody:
    'The local remote access config (state.json) cannot be read and is treated as off: no connection is made. Check file permissions.',
  grants: 'Authorised clients',
  noGrants: 'No AI client is authorised right now.',
  noScopes: 'no scopes',
  auditWarning: 'The last {count} remote calls could not be written to the audit log',
  auditWarningBody: 'The calls themselves still returned normally.',
  auditLastFailure: 'Last failure:',
  auditHonesty: 'The counter only covers this run and resets on restart; records that failed to write are not backfilled.',
  register: 'Pair a new device',
  diagnose: 'Diagnostics',
  forget: 'Forget this device',
  pendingTitle: 'Pending device',
  pendingLead:
    'This computer has not connected to BrewPhase Cloud before. It will be bound to the account below once you confirm.',
  pendingDevice: 'Device',
  pendingPlatform: 'Platform',
  pendingCode: 'Confirmation code',
  pendingExpires: 'Valid until',
  pendingAccount: 'Will be bound to',
  pendingAccountUnknown: 'the signed-in account',
  pendingCodeHint:
    'The code is only used for this one manual confirmation: it is never written to disk, uploaded, or logged.',
  pendingTrustHint: 'If you did not start this pairing, choose "Cancel this pairing".',
  confirmDevice: 'Trust this device',
  cancelPairing: 'Cancel this pairing',
  confirmingDevice: 'Confirming…',
  claimingCredentials: 'Confirmed. Claiming the device credential…',
  savingCredential: 'Saving the credential…',
  retryClaim: 'Retry claiming the credential',
  cancellingPairing: 'Cancelling…',
  pairingDone: 'Paired. The device credential is encrypted and stored.',
  pairingRevoked: 'Pairing cancelled; the pending device was revoked on the cloud.',
  pairingRevokePending:
    'Cancelled locally; the pending device could not be revoked and will expire on its own.',
  /** "Pair a new device" must be disabled while a pairing or a device exists. */
  pairingInProgress: 'A device pairing is already in progress. Confirm or cancel it first.',
  alreadyPaired:
    'This computer is already paired. To pair again, choose "Forget this device" first.',
  confirmFailures: {
    unauthorized: 'Your session has expired. Sign in to the Cloud account again.',
    invalid_code: 'That code is not correct. Check it and retry (too many failures invalidates the device).',
    expired: 'This pairing has expired. Start "Pair a new device" again.',
    not_found: 'This device does not exist or belongs to another account. Check that you signed in with the same account.',
    device_state: 'The device cannot be confirmed in its current state (it may be revoked). Pair it again.',
    rate_limited: 'Too many attempts. Try again in a moment.',
    account_changed: 'The account changed during confirmation, so this pairing was discarded.',
    network: 'Network unavailable. Check your connection and retry; the device is still waiting for confirmation.',
    invalid_response: 'The server returned an unexpected response. Try again later.',
    claim_pending:
      'The device is confirmed but its credential has not been claimed yet. Retry in a moment — the pairing is still valid.',
    claim_network:
      'The device is confirmed, but claiming the credential hit a network error. Check your connection and retry — the pairing is still valid.',
    credentials_already_issued:
      'The credential was issued in the cloud but never reached this computer (a credential can only be claimed once). To avoid leaving an unusable device behind, an attempt was made to revoke it — start "Pair a new device" again.',
    credential_save_failed:
      'The system secure storage could not write the credential. To avoid leaving an unusable device behind, an attempt was made to revoke it — check your keychain and pair again.',
    credential_cleanup_failed:
      'The credential could not be stored, and the device could not be revoked in the cloud either. Delete this device from the Cloud device list manually, then pair again.',
    superseded: 'This pairing was cancelled, replaced, or discarded because the account changed.'
  },
  socket: 'Socket',
  inflight: 'In flight',
  cache: 'Result cache',
  lastClose: 'Last close',
  lastError: 'Last error',
  noError: 'None',
  reconnectAttempt: 'Reconnect attempts',
  lastErrorHint: 'Why the most recent connection attempt failed; cleared after a successful handshake.',
  scopeLabels: {
    records: 'records and notes',
    tags: 'tags',
    coffee: 'beans, brews and tastings',
    canvas: 'canvases and notes'
  }
}

/** Settings shell: secondary navigation and the General page. */
export const settings = {
  title: 'Settings',
  subtitle: 'Manage the app, data and connections',
  nav: {
    general: 'General',
    account: 'Account & connections',
    sync: 'Device sync',
    browser: 'Browser',
    chrome: 'Chrome extension',
    mcp: 'AI connections',
    workspace: 'Local workspaces'
  },
  general: {
    title: 'General',
    subtitle: 'Appearance, language, app and local data',
    appearance: 'Appearance',
    appearanceHint:
      'System follows your macOS / Windows appearance. Choosing Light or Dark keeps it fixed.',
    appearanceName: {
      system: 'System',
      light: 'Light',
      dark: 'Dark'
    },
    language: 'Language',
    languageHint: 'Applies immediately across the whole app and is remembered.',
    languageName: {
      'zh-CN': '简体中文',
      'en-US': 'English'
    },
    appInfo: 'Application',
    version: 'Version',
    schemaVersion: 'Database schema',
    syncProtocol: 'Sync protocol',
    platform: 'Platform',
    localData: 'Local data',
    localDataNote:
      "All data lives in this Mac's SQLite database and media folder — no upload, no account, no network required.",
    dataDir: 'Data folder',
    dataDirHint:
      'The database and media files live here. Caches, language preference and sign-in state do not.',
    dataDirChange: 'Change location…',
    dataDirMoving: 'Moving…',
    dataDirReset: 'Use default location',
    dataDirChangeTitle: 'Change where data is stored?',
    dataDirChangeBody:
      'BrewPhase will copy the database and media to the empty folder you pick, then restart. Unsaved input is lost; the original folder is left untouched.',
    dataDirResetTitle: 'Switch back to the default location?',
    dataDirResetBody:
      'The app will use the default data folder again. Data in the custom folder is not moved or deleted — you can clean it up manually later.',
    dataDirRestarting: 'Moved — restarting BrewPhase…',
    dataDirRestartNow: 'Restart now',
    dataDirFailed: 'The move did not finish',
    about: 'About BrewPhase',
    aboutText:
      'A local-first coffee journal and flavour analysis app: log every bag and watch its flavour move. Phase tracking, brew logs and personal patterns all stay on your device — fully usable offline.',
    notDone: 'Deliberately not in this version',
    notDoneItems: [
      'Bonjour auto-discovery (direct QR pairing already works)',
      'TLS transport encryption (sync is LAN HTTP with tokens/signatures)',
      'Two-way sync (currently mobile device → desktop only)',
      'MCP Bridge on Windows (Named Pipe permissions unverified)',
    ],
    update: {
      title: 'App updates',
      hint: 'BrewPhase checks once at startup and every 24 hours after that; you can also check manually. Downloading and installing only happen after you press “Update now”.',
      check: 'Check for updates',
      checking: 'Checking…',
      idle: 'No update check yet',
      upToDate: (version: string) => `You are up to date (${version})`,
      available: (version: string) => `Version ${version} is available`,
      checkFailed: 'Could not check for updates. Try again later.',
      unsupported: 'This build cannot update itself. Use the download page to install manually.',
      download: 'Update now',
      downloading: (percent: number) => `Downloading update… ${percent}%`,
      downloaded: 'Download complete. Preparing to install…',
      installing: 'Installing and restarting…',
      downloadFailed: 'The update download failed',
      retry: 'Retry',
      autoRestart: 'The app restarts automatically after updating. Save anything you are editing first.',
      open: 'Download page',
      lastChecked: (time: string) => `Last checked: ${time}`,
      badge: 'Update available'
    }
  },
  /** Settings → Browser: Chrome bookmark import wizard. */
  browser: {
    title: 'Browser',
    lead: 'Import bookmarks from Chrome on this computer and keep browsing them inside BrewPhase.',
    privacy:
      'Only Chrome’s Bookmarks and Local State are read: no cookies, passwords, extensions or history; Chrome files are never modified and nothing is uploaded.',
    detect: {
      title: 'Chrome',
      checking: 'Looking for Chrome…',
      found: (profiles: number) => `Chrome found · ${profiles} profile${profiles === 1 ? '' : 's'}`,
      notInstalled: 'Google Chrome was not found. Install it and scan again.',
      noProfiles: 'Chrome is installed, but no usable profile was found.',
      rescan: 'Scan again',
      profile: 'Profile',
      bookmarksPresent: 'Bookmarks file found',
      bookmarksMissing: 'No Bookmarks file',
      choose: 'Choose',
      chosen: 'Selected'
    },
    preview: {
      title: 'Preview',
      description: (name: string) => `Bookmarks from “${name}” will be imported; folder hierarchy is kept.`,
      bookmarks: 'Bookmarks',
      folders: 'Folders',
      rootCount: (bookmarks: number, folders: number) =>
        `${bookmarks} bookmark${bookmarks === 1 ? '' : 's'}${
          folders > 0 ? ` · ${folders} folder${folders === 1 ? '' : 's'}` : ''
        }`,
      skipped: 'Cannot import',
      skippedCount: (count: number) => `${count} item${count === 1 ? '' : 's'}`,
      skippedHint: 'Only http and https addresses are imported; javascript:, file:, chrome: and similar are skipped.',
      empty: 'This profile has no importable bookmarks.',
      action: 'Preview bookmarks',
      cancel: 'Cancel',
      confirm: 'Import these bookmarks'
    },
    result: {
      title: 'Import complete',
      added: (count: number) => `${count} added`,
      updated: (count: number) => `${count} updated`,
      skipped: (count: number) => `${count} skipped`,
      total: (count: number) => `${count} bookmarks in total`,
      again: 'Import again',
      open: 'View in browser'
    },
    error: {
      title: 'The import did not finish',
      'profile-not-found': 'That Chrome profile no longer exists.',
      'bookmarks-missing': 'This profile has no Bookmarks file.',
      unreadable: 'Could not read Bookmarks. If Chrome is running, quit Chrome and try again.',
      corrupt: 'Bookmarks is not valid JSON — Chrome may be writing it. Quit Chrome and try again.'
    }
  },
  chrome: {
    title: 'Chrome extension',
    subtitle: 'Browse in Chrome, bring the useful pages back',
    lead: 'Keep using Chrome with your existing sign-ins. Click the extension once to save the current page and your selected text to Records — no re-login, no switching browsers.',
    status: {
      title: 'Connection',
      bridge: 'BrewPhase local service',
      running: 'Running',
      stopped: 'Not running',
      host: 'Native Host',
      installed: 'Installed',
      missing: 'Not installed',
      connected: 'Connected',
      connection: 'Extension link',
      installedIdle: 'Installed, waiting for Chrome',
      invalid: 'Installation looks invalid',
      unknown: 'Unknown',
      lastSeen: (time: string) => `Last request: ${time}`,
      never: 'Last request: nothing from Chrome yet',
      registeredUnknown:
        'Registration state could not be read (system policy). Trust the live connection state instead.',
      selfTest: 'Test local service',
      selfTesting: 'Testing…',
      selfTestOk: 'Local service is healthy',
      selfTestFailed: (message: string) => `Local service error: ${message}`,
      extensionId: 'Extension ID',
      extensionMissing: 'Not generated',
      extensionHint: 'Desktop cannot read Chrome’s loaded extensions; check that the ID on chrome://extensions matches the one above.',
      appVersion: 'Host version'
    },
    actions: {
      install: 'Install / repair',
      recheck: 'Check again',
      uninstall: 'Remove integration',
      installing: 'Installing…',
      uninstalling: 'Removing…'
    },
    result: {
      installed: 'Native Host is registered. You can load the extension in Chrome now.',
      installedPartial:
        'Host files and manifest are in place; the system blocked the registry write. Trust the live “Connected” state instead.',
      removed: 'Registration and local host files were removed.',
      failed: (message: string) => `Could not finish: ${message}`
    },
    steps: {
      title: 'Load the extension in Chrome',
      open: 'Open chrome://extensions',
      devMode: 'Turn on Developer mode (top right)',
      load: 'Choose “Load unpacked” and select this folder:',
      pin: 'Pin BrewPhase to the toolbar. Open any page and click the icon to save.',
      directory: 'Extension folder',
      notBuilt: 'The extension has not been built yet. Run pnpm build in ChromeExtension first.',
      reload: 'After changing extension code, click reload on chrome://extensions.'
    },
    security: {
      title: 'Permissions and data boundary',
      body: 'The extension reads the active tab only when you click: title, URL, selected text and page description. It never reads cookies, passwords or other tabs, and never uploads anything.'
    }
  },

  workspace: {
    title: 'Local workspaces',
    subtitle: 'Register local project folders that AI cards can browse (read-only)',
    add: 'Add local project folder',
    addHint: 'Choose a folder in the system dialog; registering only records access and never modifies files.',
    empty: 'No local workspaces registered yet. Add one, then bind it from any AI card’s BrewPhase button.',
    pathLabel: 'Path',
    statusLabel: 'Status',
    available: 'Available',
    missing: 'Folder missing',
    rename: 'Rename',
    renamePrompt: 'New display name',
    remove: 'Remove access',
    removeConfirmTitle: 'Remove workspace access?',
    removeConfirmBody: (name: string) => `Only the registration is removed — the folder “${name}” and its files are not touched.`,
    boundCards: (n: number) => `${n} card${n === 1 ? '' : 's'} bound`,
    addFailed: 'Could not add this folder'
  },

  account: {
    title: 'Account & connections',
    subtitle: 'Sign in to BrewPhase Cloud for a cross-device identity',
    lead: 'Signing in only establishes a cloud identity. Beans, brews, tastings, records and canvases still live on this computer and are never uploaded automatically.',
    signedOut: 'Not signed in',
    signedOutHint: 'Every local feature works without an account, and the app starts normally when the cloud is unreachable.',
    loginWith: (provider: string) => `Continue with ${provider}`,
    pending: 'Waiting for the browser…',
    pendingHint: 'This page updates by itself once you finish. You can close the browser tab then.',
    pendingExpires: (text: string) => `This attempt is valid until ${text}`,
    cancel: 'Cancel sign-in',
    cancelling: 'Cancelling…',
    signedIn: 'Signed in',
    displayName: 'Name',
    provider: 'Sign-in method',
    providerName: {
      google: 'Google',
      github: 'GitHub'
    },
    accountId: 'Account ID',
    memberSince: 'Member since',
    displayNameFallback: '(no display name)',
    signOut: 'Sign out',
    signOutTitle: 'Sign out of the cloud account?',
    signOutBody: 'Only the credentials on this computer are removed. Beans, records, canvases and media are kept, and device sync is unaffected.',
    checking: 'Confirming the session with the server…',
    verifiedAt: (text: string) => `Last confirmed: ${text}`,
    notVerified: 'Not confirmed with the server since launch (still signed in while offline)',
    storageEncrypted: 'The session is encrypted at rest with the system secret store (safeStorage); no plaintext ever touches disk.',
    storageUnavailable: 'The system secret store is unavailable, so this session stays in memory and will not survive a restart.',
    cloudBase: 'Service address',
    localDataNote: 'Cloud account and device sync are separate credentials: signing in here never changes LAN pairing or sync tokens.',
    refresh: 'Refresh status',
    noticeTitle: 'The last attempt did not finish',
    notice: {
      cancelled: 'Sign-in was cancelled.',
      timeout: 'Timed out waiting for authorization. Please try again.',
      'provider-denied': 'Access was denied on the authorization page.',
      'invalid-state': 'The callback failed validation (state mismatch), so this attempt was discarded.',
      'exchange-failed': 'The authorization code could not be exchanged. Please try again.',
      'cloud-unreachable': 'The cloud service is unreachable. Check your network or the service address.',
      'cloud-timeout': 'The cloud service timed out.',
      'session-expired': 'The session expired. Please sign in again; local data is untouched.',
      'storage-unavailable': 'The system secret store is unavailable, so the session cannot be saved here.',
      'storage-failed': 'Stored credentials could not be read, so you are signed out.',
      'login-in-progress': 'Another sign-in is already waiting for authorization. Finish or cancel it first.',
      'browser-open-failed': 'The system browser could not be opened. Check your default browser.',
      unknown: 'Sign-in did not complete. Please try again.'
    }
  },
  remote
}
