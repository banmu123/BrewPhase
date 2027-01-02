/**
 * Canvas 模块文案（集合页、工作区、工具栏、便签、选择器、快捷键提示）。
 * 新增条目必须同时更新 en-US/canvas.ts。
 */
export const canvas = {
  title: '画布',
  subtitle: '连接与创作',

  untitledCanvas: '未命名画布',
  untitledRecord: '未命名记录',
  untitledVideo: '未命名视频',
  untitledLink: '未命名链接',
  newCanvasName: '新的画布',
  updatedAt: (date: string) => `${date} 更新`,
  gallerySubtitle: (count: number) => `你的创作空间 · ${count} 块`,

  gallery: {
    newCanvas: '新建画布',
    loading: '正在读取画布…',
    emptyTitle: '还没有画布。',
    emptyBody: '画布是一个自己命名的空间，把记录里的东西放在一起连接与创造。',
    rename: '重命名',
    deleteCanvas: '删除画布',
    renameNamed: (name: string) => `重命名 ${name}`,
    deleteNamed: (name: string) => `删除 ${name}`
  },

  workspace: {
    back: '返回画布集合',
    switchCanvas: '切换画布',
    myCanvases: '我的画布',
    newCanvas: '新建',
    focusMode: '沉浸模式',
    focus: '沉浸',
    noCanvas: '还没有画布。返回集合新建一块开始。',
    loading: '正在读取画布…',
    loadFailed: '画布内容没能读出来。',
    reload: '重新加载',
    noteHint: '在画布上点一下，放一张便签',
    closePanel: '关闭面板'
  },

  zoom: {
    controls: '画布缩放',
    out: '缩小',
    in: '放大',
    fit: '适配全部内容',
    fitTitle: '适配全部内容 (0)',
    fitLabel: '适配',
    reset: '回到 100%',
    resetTitle: '100% (1)'
  },

  layout: {
    menuLabel: '画布布局',
    tidy: '自动整理',
    restore: '恢复自动布局',
    historyLabel: '历史操作',
    undo: '撤销',
    redo: '重做',
    undoTitle: '撤销 (⌘Z / Ctrl+Z)',
    redoTitle: '重做 (⇧⌘Z / Ctrl+Shift+Z / Ctrl+Y)',
    undoLast: '撤销上一步',
    status: (movable: number, pinned: number) => `可整理 ${movable} 个节点 · 固定跳过 ${pinned} 个`,
    computing: '正在计算布局…',
    confirmTidy: '确认自动整理？',
    confirmRestore: '确认恢复自动布局？',
    plannedCount: (count: number) => `准备移动 ${count} 个节点`,
    skippedPinned: (count: number) => `本次跳过固定节点 ${count} 个`,
    unchangedCount: (count: number) => `已位于目标位置 ${count} 个`,
    unpinOption: '解除固定并重新布局',
    unpinHint: (count: number) => `将解除 ${count} 个节点的手动固定状态，并重新纳入自动布局`,
    keepPinnedNote: '默认不会擅自解除任何手动固定',
    protectedNote: '便签、笔迹、连线、节点备注、记录与 Journey 原始事件及业务关系均保持原位',
    undoAvailable: '本次会话内可撤销一次',
    confirm: '确认执行',
    cancel: '取消',
    noChange: '布局已无需移动',
    success: (count: number) => `已整理 ${count} 个节点`,
    successUnpin: (count: number, unpinned: number) => `已整理 ${count} 个节点，解除固定 ${unpinned} 个`,
    failed: (reason: string) => `布局执行失败：${reason}`,
    stale: '画布已发生变化，旧预览已过期，请重新生成预览',
    regenerate: '重新生成预览',
    undoSuccess: '已撤销上一步操作',
    undoFailed: '画布已被修改，无法安全撤销',
    redoSuccess: '已重做上一步操作',
    redoFailed: '画布已被修改，无法安全重做',
    dismiss: '关闭'
  },

  activity: {
    title: 'AI 整理记录',
    empty: '还没有 AI 操作。通过 MCP 让 AI 整理画布后，这里会记录它做了什么。',
    collapsedHint: (count: number) => `AI 操作 ×${count}`,
    summaryAdded: (count: number) => `新增 ${count} 个记录`,
    summaryLinked: (count: number) => `建立 ${count} 条关联`,
    summaryMoved: (count: number) => `调整 ${count} 个节点`,
    summaryRemoved: (count: number) => `移除 ${count} 条关联`,
    summaryNotes: (count: number) => `新建 ${count} 张便签`,
    nodeAdded: (title: string) => `已添加「${title}」`,
    edgeCreated: (type: string) => `建立「${type}」关联`,
    edgeRemoved: () => '移除一条关联',
    nodesArranged: (count: number) => `已重新排列 ${count} 个记录节点`,
    noteCreated: (title: string) => `已添加便签「${title}」`,
    nodeAnnotated: () => '已更新节点备注',
    statusOk: '成功',
    locate: '定位'
  },

  carrier: {
    all: '全部',
    image: '图片',
    video: '视频',
    link: '链接',
    text: '文字'
  },

  picker: {
    title: '添加记录',
    subtitle: '从你的收藏中挑选内容',
    searchPlaceholder: '搜索标题、备注、来源、作者…',
    alreadyOnCanvas: ' · 已在画布',
    selected: ' · 已选择',
    loading: '正在读取…',
    loadingMore: '正在加载更多…',
    empty: '没有匹配的记录。',
    clearSearch: '清除搜索',
    addCount: (count: number) => `加入 ${count} 项`,
    batchPartial: (added: number, names: string[], failed: number, error: string) =>
      `已加入 ${added} 项${names.length ? `（${names.join('、')}）` : ''}；${failed} 项加入失败：${error}`
  },

  journey: {
    section: 'Agent Journey',
    sectionHint: '一次完整执行记录，放进画布会展开成流程图',
    add: '加入画布',
    added: '已在画布',
    empty: '还没有 Agent Journey。',
    emptyHint: 'Agent 执行多步骤任务时会自动沉淀成 Journey。',
    // P6：Inspector 的 Workspace Evidence 区域标题（正文文案复用 records.journey.evidence）
    evidenceSection: '工作区证据',
    // P6：没有捕获到证据 / 该事件未采集证据（与「读取失败」明确区分）
    evidenceNone: '这条 Journey 没有采集工作区证据（旧记录或未启用观察）。',
    evidenceEventNone: '本事件没有采集到工作区证据。',
    status: {
      created: '已创建',
      running: '进行中',
      paused: '已暂停',
      completed: '已完成',
      failed: '已失败',
      cancelled: '已取消',
      abandoned: '已放弃'
    },
    collapse: '折叠分组',
    expand: '展开分组',
    removeFromCanvas: '从画布移除',
    removeFromCanvasHint: '只移除画布上的摆位，Journey 本身与笔记、关系都还在。',
    eventCount: (count: number) => `${count} 个事件`,
    // Batch 6.3.3.4：Inspector Journey 手动固定状态与解除固定（Unpin）入口。
    pinnedBadge: '已固定',
    pinnedSummary: (group: boolean, count: number) =>
      group && count > 0
        ? `分组与 ${count} 个事件已固定`
        : group
          ? '分组已固定'
          : `${count} 个事件已固定`,
    unpinEvent: '解除固定',
    unpinJourney: '解除整组固定',
    unpinPending: '正在解除固定…',
    unpinConfirmTitle: '解除整组固定？',
    unpinConfirmScope: (group: boolean, count: number) =>
      group && count > 0
        ? `将解除分组与 ${count} 个事件的手动固定；位置不变，可随时在画布工具栏撤销。`
        : group
          ? '将解除分组的手动固定；位置不变，可随时在画布工具栏撤销。'
          : `将解除 ${count} 个事件的手动固定；位置不变，可随时在画布工具栏撤销。`,
    unpinDone: '已解除固定。',
    unpinDoneUnsynced: '已解除固定，但画布数据刷新尚未确认。',
    unpinUnchanged: '该内容本就没有固定。',
    unpinBusy: '其他画布操作进行中，请稍后再试。',
    unpinStale: (reason: string) =>
      `画布数据已变化，本次未按旧状态提交，已重新读取最新数据：${reason}`,
    unpinInvalidExpected: (reason: string) => `数据异常，无法解除固定：${reason}`,
    unpinError: (reason: string) => `解除固定失败：${reason}`,
    linkedCount: (count: number) => `${count} 条关联`,
    linkToRecord: '连接到记录',
    linkType: {
      references: '参考',
      supports: '支持',
      produces: '产生',
      validates: '验证',
      related_to: '相关'
    },
    linkPickRecord: '选择目标记录',
    linkCreate: '建立连接',
    linkRemove: '删除连接',
    linkEmpty: '还没有建立连接。',
    noteLabel: '我的笔记',
    notePlaceholder: '写下你的经验、提醒或评价——只属于你，不会改写 Agent 的原始记录。',
    noteJourneyLevel: '整条 Journey 的笔记',
    noteEventLevel: '这个节点的笔记',
    noteSave: '保存笔记',
    noteDelete: '删除笔记',
    noteEmpty: '还没有笔记。',
    notesCount: (count: number) => `${count} 条笔记`,
    timeline: '执行时间线',
    sequence: (value: number) => `#${value}`,
    eventType: {
      user_input: '用户需求',
      plan: '计划',
      decision: '决策',
      execution: '执行',
      observation: '观察',
      revision: '修订',
      verification: '验证',
      outcome: '结果',
      user_annotation: '用户补充'
    },
    eventStatus: {
      planned: '待执行',
      running: '执行中',
      completed: '已完成',
      failed: '已失败',
      skipped: '已跳过',
      cancelled: '已取消'
    },
    edgeType: {
      depends_on: '依赖',
      branch_from: '分支',
      revises: '修订',
      retries: '重试'
    },
    addRecordTarget: '添加记录到画布后再连接',
    selectEventFirst: '先选中一个事件节点',
    detailTitle: 'Journey 详情',
    goal: '目标',
    outcome: '最终结果',
    source: (name: string) => `来源：${name}`,
    createdAt: (value: string) => `创建：${value}`,
    updatedAt: (value: string) => `更新：${value}`,
    edgeEmpty: '这个节点没有业务关系。',
    eventMissing: '事件已删除',
    linkCreated: '已建立连接',
    legendTitle: '连线图例',
    legendSequence: '时间顺序：第 1 步 → 第 2 步（只展示，不入库）',
    legendEdge: 'Agent 业务关系：依赖 / 分支 / 修订 / 重试',
    legendRecord: '跨记录关联：连到画布上的普通 Record',
    openInRecords: '在记录中查看'
  },

  inspector: {
    title: '选中内容',
    overline: '已选中',
    play: '▶ 播放',
    stopPlay: '⏸ 停止播放',
    annotationLabel: '画布备注',
    annotationPlaceholder: '只属于这块画布，不会改动记录本身。',
    editAnnotation: '编辑画布备注',
    remove: '从画布移除',
    removeHint: '只解除引用，原始记录还在记录库里。',
    annotationQuote: (text: string) => `「${text}」`
  },

  contextMenu: {
    openRecord: '打开原记录',
    openSource: '打开原始来源'
  },

  link: {
    dragHint: '按住节点边缘的圆点，拖到另一个节点即可连线',
    dropHint: '松手放到目标节点上，建立这条连线',
    edgeHint: '已选中连线：点标签旁的 ✕ 或按 Delete 删除',
    labelTitle: '这两个记录是什么关系？',
    labelHint: '标签会显示在连线上，说明两个记录为什么相关（最多 64 字符）。',
    labelPlaceholder: '例如 same-source',
    defaultLabel: 'related'
  },

  player: {
    videoTitle: '视频播放',
    loadFailed: '视频加载失败。',
    openInBrowser: '在浏览器打开',
    fallbackWarning: '内嵌播放器未就绪，可能无法播放；可改用浏览器打开。',
    stop: '停止播放',
    stopTitle: '停止播放 (Esc)'
  },

  dialog: {
    createTitle: '新建画布',
    renameTitle: '重命名画布',
    deleteTitle: '删除这块画布？',
    deleteBody: '画布上的节点、便签和笔迹会一起消失；原始记录不受影响，删除后不可恢复。',
    namePlaceholder: '画布叫什么',
    confirmDelete: '确认删除'
  },

  tools: {
    selectHint: '选择 (V)',
    handHint: '抓手 (H / Space)',
    penHint: '画笔 (P)',
    eraserHint: '按笔画擦除 (E)',
    noteHint: '点画布放便签 (N)',
    penColor: (color: string) => `画笔颜色 ${color}`
  },

  toolbar: {
    note: '便签',
    newNoteTitle: '新建便签 (N)',
    image: '图片',
    importImageTitle: '导入图片',
    record: '记录',
    addRecordTitle: '添加记录'
  },

  save: {
    saved: '已保存',
    failed: '保存失败'
  },

  note: {
    defaultTitle: '便签',
    defaultBody: '双击编辑这条想法。',
    titlePlaceholder: '标题',
    bodyPlaceholder: '写点什么…',
    colorLabel: (color: string) => `便签颜色 ${color}`,
    delete: '删除便签',
    done: '完成'
  },

  textCard: {
    noBody: '（没有正文）'
  },

  empty: {
    overline: '从一个小动作开始',
    addRecord: '添加一条记录',
    addImage: '导入一张图片',
    addNote: '创建一张便签',
    draw: '随手画一笔'
  }
}
