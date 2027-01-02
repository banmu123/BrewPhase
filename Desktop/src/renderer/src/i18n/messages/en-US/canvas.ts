/** Canvas module wording — keep in sync with zh-CN/canvas.ts. */
export const canvas = {
  title: 'Canvas',
  subtitle: 'Connect & create',

  untitledCanvas: 'Untitled canvas',
  untitledRecord: 'Untitled record',
  untitledVideo: 'Untitled video',
  untitledLink: 'Untitled link',
  newCanvasName: 'New canvas',
  updatedAt: (date: string) => `Updated ${date}`,
  gallerySubtitle: (count: number) => `Your creative spaces · ${count} canvas${count === 1 ? '' : 'es'}`,

  gallery: {
    newCanvas: 'New canvas',
    loading: 'Loading canvases…',
    emptyTitle: 'No canvases yet.',
    emptyBody: 'A canvas is a space you name yourself — gather things from your records and connect them to create.',
    rename: 'Rename',
    deleteCanvas: 'Delete canvas',
    renameNamed: (name: string) => `Rename ${name}`,
    deleteNamed: (name: string) => `Delete ${name}`
  },

  workspace: {
    back: 'Back to gallery',
    switchCanvas: 'Switch canvas',
    myCanvases: 'My Canvases',
    newCanvas: 'New',
    focusMode: 'Focus mode',
    focus: 'Focus',
    noCanvas: 'No canvas yet. Go back to the gallery and create one to start.',
    loading: 'Loading canvas…',
    loadFailed: "Couldn't load this canvas.",
    reload: 'Reload',
    noteHint: 'Click the canvas to place a note',
    closePanel: 'Close panel'
  },

  zoom: {
    controls: 'Canvas zoom',
    out: 'Zoom out',
    in: 'Zoom in',
    fit: 'Fit all content',
    fitTitle: 'Fit all (0)',
    fitLabel: 'Fit',
    reset: 'Back to 100%',
    resetTitle: '100% (1)'
  },

  layout: {
    menuLabel: 'Canvas layout',
    tidy: 'Auto Arrange',
    restore: 'Restore Auto Layout',
    historyLabel: 'History actions',
    undo: 'Undo',
    redo: 'Redo',
    undoTitle: 'Undo (⌘Z / Ctrl+Z)',
    redoTitle: 'Redo (⇧⌘Z / Ctrl+Shift+Z / Ctrl+Y)',
    undoLast: 'Undo last action',
    status: (movable: number, pinned: number) => `${movable} nodes to arrange · ${pinned} pinned to skip`,
    computing: 'Computing layout…',
    confirmTidy: 'Confirm Auto Arrange?',
    confirmRestore: 'Confirm Restore Auto Layout?',
    plannedCount: (count: number) => `${count} nodes planned to move`,
    skippedPinned: (count: number) => `${count} pinned nodes skipped in this plan`,
    unchangedCount: (count: number) => `${count} already at target position`,
    unpinOption: 'Unpin pinned nodes and re-layout',
    unpinHint: (count: number) => `Will clear manual pinning on ${count} nodes and include them in layout`,
    keepPinnedNote: 'Manual pins are kept by default',
    protectedNote: 'Notes, strokes, edges, annotations, records, and Journey events/relations stay untouched',
    undoAvailable: 'Can be undone once in this session',
    confirm: 'Confirm',
    cancel: 'Cancel',
    noChange: 'Nothing to move',
    success: (count: number) => `Arranged ${count} nodes`,
    successUnpin: (count: number, unpinned: number) => `Arranged ${count} nodes, unpinned ${unpinned}`,
    failed: (reason: string) => `Layout failed: ${reason}`,
    stale: 'Canvas changed since the preview; regenerate the layout preview',
    regenerate: 'Regenerate preview',
    undoSuccess: 'Undid last action',
    undoFailed: 'Canvas changed; cannot safely undo',
    redoSuccess: 'Redid last action',
    redoFailed: 'Canvas changed; cannot safely redo',
    dismiss: 'Dismiss'
  },

  activity: {
    title: 'AI Activity',
    empty: 'No AI actions yet. Ask an AI to organize this canvas via MCP — its steps will show up here.',
    collapsedHint: (count: number) => `AI actions ×${count}`,
    summaryAdded: (count: number) => `${count} records added`,
    summaryLinked: (count: number) => `${count} links created`,
    summaryMoved: (count: number) => `${count} nodes moved`,
    summaryRemoved: (count: number) => `${count} links removed`,
    summaryNotes: (count: number) => `${count} notes created`,
    nodeAdded: (title: string) => `Added "${title}"`,
    edgeCreated: (type: string) => `Created "${type}" link`,
    edgeRemoved: () => 'Removed a link',
    nodesArranged: (count: number) => `Rearranged ${count} nodes`,
    noteCreated: (title: string) => `Added note "${title}"`,
    nodeAnnotated: () => 'Updated a node note',
    statusOk: 'done',
    locate: 'Locate'
  },

  carrier: {
    all: 'All',
    image: 'Image',
    video: 'Video',
    link: 'Link',
    text: 'Text'
  },

  picker: {
    title: 'Add records',
    subtitle: 'Pick something from your collection',
    searchPlaceholder: 'Search title, note, source, author…',
    alreadyOnCanvas: ' · On canvas',
    selected: ' · Selected',
    loading: 'Loading…',
    loadingMore: 'Loading more…',
    empty: 'No matching records.',
    clearSearch: 'Clear search',
    addCount: (count: number) => `Add ${count}`,
    batchPartial: (added: number, names: string[], failed: number, error: string) =>
      `Added ${added}${names.length ? ` (${names.join(', ')})` : ''}; ${failed} failed to add: ${error}`
  },

  journey: {
    section: 'Agent Journey',
    sectionHint: 'A complete execution record — drops onto the canvas as a flow group',
    add: 'Add to canvas',
    added: 'Already on canvas',
    empty: 'No Agent Journey yet.',
    emptyHint: 'Agents create journeys while running multi-step tasks.',
    // P6: Inspector "Workspace Evidence" section title (body copy reuses records.journey.evidence)
    evidenceSection: 'Workspace evidence',
    // P6: no evidence captured / this event has no captured evidence (distinct from load failure)
    evidenceNone: 'No workspace evidence was captured for this journey (legacy record or observation off).',
    evidenceEventNone: 'No workspace evidence was captured for this event.',
    status: {
      created: 'Created',
      running: 'Running',
      paused: 'Paused',
      completed: 'Completed',
      failed: 'Failed',
      cancelled: 'Cancelled',
      abandoned: 'Abandoned'
    },
    collapse: 'Collapse group',
    expand: 'Expand group',
    removeFromCanvas: 'Remove from canvas',
    removeFromCanvasHint: 'Only removes the placement — the journey, its notes and links stay.',
    eventCount: (count: number) => `${count} events`,
    // Batch 6.3.3.4: Inspector journey manual-pin state and unpin entries.
    pinnedBadge: 'Pinned',
    pinnedSummary: (group: boolean, count: number) =>
      group && count > 0
        ? `Group and ${count} events pinned`
        : group
          ? 'Group pinned'
          : `${count} events pinned`,
    unpinEvent: 'Unpin',
    unpinJourney: 'Unpin whole journey',
    unpinPending: 'Unpinning…',
    unpinConfirmTitle: 'Unpin the whole journey?',
    unpinConfirmScope: (group: boolean, count: number) =>
      group && count > 0
        ? `This releases the group and ${count} events from manual pinning; positions stay unchanged and can be undone from the canvas toolbar.`
        : group
          ? 'This releases the group from manual pinning; positions stay unchanged and can be undone from the canvas toolbar.'
          : `This releases ${count} events from manual pinning; positions stay unchanged and can be undone from the canvas toolbar.`,
    unpinDone: 'Unpinned.',
    unpinDoneUnsynced: 'Unpin was executed, but the canvas data refresh is not confirmed yet.',
    unpinUnchanged: 'This content was not pinned.',
    unpinBusy: 'Another canvas operation is in progress. Please try again later.',
    unpinStale: (reason: string) =>
      `Canvas data changed, so this was not applied against the old state; latest data has been reloaded: ${reason}`,
    unpinInvalidExpected: (reason: string) => `Unexpected data, cannot unpin: ${reason}`,
    unpinError: (reason: string) => `Unpin failed: ${reason}`,
    linkedCount: (count: number) => `${count} links`,
    linkToRecord: 'Link to record',
    linkType: {
      references: 'references',
      supports: 'supports',
      produces: 'produces',
      validates: 'validates',
      related_to: 'related to'
    },
    linkPickRecord: 'Pick a target record',
    linkCreate: 'Create link',
    linkRemove: 'Delete link',
    linkEmpty: 'No links yet.',
    noteLabel: 'My note',
    notePlaceholder: 'Your own experience, reminders or critique — never rewrites the agent record.',
    noteJourneyLevel: 'Note on the whole journey',
    noteEventLevel: 'Note on this node',
    noteSave: 'Save note',
    noteDelete: 'Delete note',
    noteEmpty: 'No notes yet.',
    notesCount: (count: number) => `${count} notes`,
    timeline: 'Execution timeline',
    sequence: (value: number) => `#${value}`,
    eventType: {
      user_input: 'User request',
      plan: 'Plan',
      decision: 'Decision',
      execution: 'Execution',
      observation: 'Observation',
      revision: 'Revision',
      verification: 'Verification',
      outcome: 'Outcome',
      user_annotation: 'User note'
    },
    eventStatus: {
      planned: 'Planned',
      running: 'Running',
      completed: 'Completed',
      failed: 'Failed',
      skipped: 'Skipped',
      cancelled: 'Cancelled'
    },
    edgeType: {
      depends_on: 'depends on',
      branch_from: 'branches from',
      revises: 'revises',
      retries: 'retries'
    },
    addRecordTarget: 'Add the record to this canvas first',
    selectEventFirst: 'Select an event node first',
    detailTitle: 'Journey detail',
    goal: 'Goal',
    outcome: 'Outcome',
    source: (name: string) => `Source: ${name}`,
    createdAt: (value: string) => `Created: ${value}`,
    updatedAt: (value: string) => `Updated: ${value}`,
    edgeEmpty: 'No business relation on this node.',
    eventMissing: 'Event removed',
    linkCreated: 'Link created',
    legendTitle: 'Connector legend',
    legendSequence: 'Time order: step 1 → step 2 (display only, never stored)',
    legendEdge: 'Agent business relation: depends on / branches / revises / retries',
    legendRecord: 'Cross-record link: to a regular Record on this canvas',
    openInRecords: 'View in Records'
  },

  inspector: {
    title: 'Selected item',
    overline: 'Selected',
    play: '▶ Play',
    stopPlay: '⏸ Stop',
    annotationLabel: 'Canvas note',
    annotationPlaceholder: "Belongs to this canvas only — the record itself stays unchanged.",
    editAnnotation: 'Edit canvas note',
    remove: 'Remove from canvas',
    removeHint: 'This only removes the reference; the original record stays in your library.',
    annotationQuote: (text: string) => `“${text}”`
  },

  contextMenu: {
    openRecord: 'Open original record',
    openSource: 'Open original source'
  },

  link: {
    dragHint: 'Drag from a dot on the node edge to another node to link them',
    dropHint: 'Release over another node to create the link',
    edgeHint: 'Edge selected: click the ✕ next to the label or press Delete to remove it',
    labelTitle: 'What is the relationship between these two records?',
    labelHint: 'The label appears on the edge and states why the two records are related (max 64 characters).',
    labelPlaceholder: 'e.g. same-source',
    defaultLabel: 'related'
  },

  player: {
    videoTitle: 'Video playback',
    loadFailed: 'Video failed to load.',
    openInBrowser: 'Open in browser',
    fallbackWarning: 'The embedded player is unavailable and may not play. Open in browser instead.',
    stop: 'Stop playback',
    stopTitle: 'Stop playback (Esc)'
  },

  dialog: {
    createTitle: 'New canvas',
    renameTitle: 'Rename canvas',
    deleteTitle: 'Delete this canvas?',
    deleteBody: "Nodes, notes, and strokes on this canvas will be removed too. Source records aren't affected, and deletion can't be undone.",
    namePlaceholder: 'What to call this canvas',
    confirmDelete: 'Delete'
  },

  tools: {
    selectHint: 'Select (V)',
    handHint: 'Hand (H / Space)',
    penHint: 'Pen (P)',
    eraserHint: 'Erase by stroke (E)',
    noteHint: 'Click canvas to place a note (N)',
    penColor: (color: string) => `Pen color ${color}`
  },

  toolbar: {
    note: 'Note',
    newNoteTitle: 'New note (N)',
    image: 'Image',
    importImageTitle: 'Import image',
    record: 'Record',
    addRecordTitle: 'Add record'
  },

  save: {
    saved: 'Saved',
    failed: 'Save failed'
  },

  note: {
    defaultTitle: 'Note',
    defaultBody: 'Double-click to edit this thought.',
    titlePlaceholder: 'Title',
    bodyPlaceholder: 'Write something…',
    colorLabel: (color: string) => `Note color ${color}`,
    delete: 'Delete note',
    done: 'Done'
  },

  textCard: {
    noBody: '(No body text)'
  },

  empty: {
    overline: 'Start with a small move',
    addRecord: 'Add a record',
    addImage: 'Import an image',
    addNote: 'Create a note',
    draw: 'Draw a stroke'
  }
}
