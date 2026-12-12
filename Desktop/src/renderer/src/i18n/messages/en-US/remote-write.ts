/** Remote write approval card (P2-A / P2-B1.1). */
export const remoteWrite = {
  title: 'Remote write request',
  intro:
    'Sent by an authorized AI client. Nothing is written to this Mac until you choose Allow write.',
  sourceClient: 'Client',
  sourceGrant: 'Grant',
  expiresLabel: 'Time left',
  approve: 'Allow write',
  reject: 'Reject',
  later: 'Decide later',
  pendingMore: (count: number) => `${count} more waiting`,
  warningLabel: 'Heads-up',
  expired: 'This request has expired and can no longer run.',
  privacyNote:
    'Cloud technically handles request parameters and returned content while forwarding. This is not end-to-end encrypted, and data does not stay only on this Mac.',
  review: {
    title: 'One more check',
    lead: 'About to write to the local database on this Mac:',
    detail: (headline: string, target: string) => `${headline} · ${target}`,
    confirm: 'Write it',
    back: 'Back'
  },
  result: {
    executed: 'Written.',
    alreadyApplied: 'The data already matched the target state; nothing was changed this time.',
    replayed: 'This request already succeeded earlier; nothing was written again.',
    rejected: 'Rejected. No data was written.',
    refused: 'This write did not run.'
  },
  /**
   * P2-B2B-4.3: terminal failure state. No countdown, no confirm button —
   * this request is over. The reason reuses `errors.*`.
   */
  terminal: {
    title: 'This request has ended',
    lead: 'Nothing was written.',
    hint: 'This request will not run again. Ask the AI to start a new one.',
    close: 'Close',
    unknown: 'The outcome of this request is unknown; it may have been written. Verify before retrying.',
    verifyHint: 'Check the read-only status and the actual data first; do not retry the write until it is verified.'
  },
  expiredCard: {
    title: 'This request has expired',
    lead: 'Nothing was written.',
    hint: 'Ask the AI to start a new request.'
  },
  inProgress: {
    title: 'This request is running',
    lead: 'Hang on; the result will appear here when it finishes.'
  },
  /** P2-B2B-3.2: the proposal was invalidated (not an execution failure). */
  invalidated: {
    title: 'This request is no longer valid',
    lead: 'Nothing was written.',
    close: 'Close',
    reasons: {
      remote_write_disabled: 'Remote write has been turned off on the server.',
      grant_revoked: 'The grant behind this request has been revoked.',
      device_revoked: 'This device is no longer authorized.',
      account_changed: 'The account was signed out or switched.',
      expired: 'The request expired.'
    }
  },
  errors: {
    staleRecord: 'This record changed since the request was made. Ask the AI to re-read it. Nothing was overwritten.',
    notFound: 'The target of this request no longer exists.',
    expired: 'This request expired. Ask the AI to send it again.',
    grantRevoked: 'The grant was revoked, so nothing was written.',
    rejected: 'This request was rejected.',
    notPending: 'This request is no longer waiting for approval.',
    payloadUnavailable: 'The request content is no longer available (the app may have restarted). Ask the AI to resend it.',
    alreadyExecuting: 'This request is already running. Please wait.',
    outcomeUnknown: 'The previous run has an unknown outcome and may have written data. Have the AI re-read before retrying.',
    proposalConflict: 'This request conflicts with an existing record and was not run.',
    validationError: 'The parameters failed validation. Nothing was written.',
    missingReference: 'A referenced record or tag does not exist. Nothing was written.',
    executionFailed: 'The write failed. No changes were made.',
    remoteWriteDisabled:
      'Remote write is turned off on the server. Nothing was executed; ask the AI client to retry later.',
    authorizationUnavailable:
      'Authorization could not be confirmed (the link is down or the policy has not synced). Nothing was executed; reconnect this Mac to Cloud and retry.',
    leaseRequired: 'No online execution lease was obtained. Nothing was written; reconnect to Cloud and retry.',
    leaseInvalid: 'The execution lease does not match this proposal or grant version. Nothing was written; start a new request.',
    leaseExpired: 'The execution lease expired. Nothing was written; confirm again.',
    unknown: 'Something unexpected happened. Nothing was written.'
  }
}
