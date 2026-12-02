import Foundation

/// Screens the app can be asked to open straight from a launch argument.
///
/// This exists so the UI can be inspected on a simulator without a UI-test
/// harness: `simctl launch` cannot tap, and hand-driving the app to reach the
/// detail page or an editor is the slowest possible way to find a layout bug.
///
/// It is inert in normal use — nothing reads it unless the process was launched
/// with `-BrewPhaseScreen`, which only `Tools/run.sh` ever passes. The sibling
/// app uses the same trick for the same reason.
enum DebugScreen: String, CaseIterable, Identifiable {
    case beanDetail
    case beanEditor
    case brewEditor
    case tasting
    /// The flavour timeline on its own, because on the detail page it sits below
    /// the fold and cannot be reached without scrolling.
    case tastingTimeline
    case rules
    case export
    /// The language row, which sits below the fold on the More screen and so
    /// cannot be screenshotted in place.
    case language
    /// 本地问答页。和 `language` 一样，它在更多页的折叠线以下，截不到。
    case ask
    /// 洞察页——V1 智能层的主界面，四张卡片各占一屏的一部分。
    case insights
    /// 30 秒快记。它是新闭环的入口，但入口在首页工具栏里，一屏截不全整个表单。
    case quickLog
    /// 诊断卡单独一屏。和 `tastingTimeline` 同一个理由：它在豆子页上位于折叠线以下，
    /// 而这张卡是这一次交付最需要看清楚的一块界面。
    case brewDiagnosis
    /// 打不开本地数据库时的恢复页。它不在任何正常的视图树里——最外层就被拦下了
    /// （见 `BrewPhaseApp`），所以它需要自己的入口才能被截图。
    case persistenceRecovery
    /// 「调整剩余量」弹层。它平时是详情页上的一个 sheet，模拟器点不到；
    /// 而这轮重新写过的提示文案（剩余量 > 总量时）需要真看一眼。
    case stockAdjust
    /// 「高级设置 → 本地智能」：向量模型、检索条数、重建索引住的那一层。
    /// 平时在更多页的第三层，截不到。
    case askAdvanced
    /// 预计风味窗口单独一屏：它在豆子页的折叠线以下，而这批要检查它的
    /// 视觉权重是否真的低于阶段卡。
    case flavorPrediction
    /// 统一添加面板：四类载体的选择卡。模拟器点不到 + 号，面板要能被截图。
    case addSheet
    /// 新建画布。
    case canvasEditor
    /// 画布工作区本身。列表到工作区要一次点击，而 `simctl` 点不了——
    /// 「退出再进来节点还在不在」这条路只能靠它进得去。
    case canvasWorkspace
    /// 某一类记录的新增页（默认到访，字段最多的一种）。
    case recordEditor
    /// 「记录一杯」表单。它是 Coffee 页加号的二级入口，`simctl` 点不到，
    /// 而字段排布与照片控件需要被真看一眼。
    case coffeeLogEditor
    /// 一条品饮记录的详情页：检查图片是否按原始比例显示、删除入口在不在。
    case coffeeLogDetail
    /// 标签管理：改名、删除、新建。
    case tagManager
    /// 一条已有记录的详情页。
    case recordDetail
    /// 一条链接记录的详情页。用来检查卡片、封面、播放器与降级状态。
    case linkDetail
    /// 全屏播放器本身。它是一个 fullScreenCover，正常只能从详情页点出来。
    case playerFullscreen
    /// 桌面同步页。模拟器点不进「更多 → 数据 → 桌面同步」，而已配对 /
    /// 首次确认这两种状态还要求 Keychain 里真的有凭据——只能由启动参数摆放。
    case desktopSync
    case desktopSyncPairing
    case desktopSyncError
    case desktopSyncFirstSync
    case desktopSyncPaired

    var id: String { rawValue }
}

extension DebugScreen {
    /// 需要一份展示用设备信息才能渲染的两种状态。
    var needsPairedDevice: Bool {
        self == .desktopSyncFirstSync || self == .desktopSyncPaired
    }

    /// 首次同步确认本来是「刚配对成功」的瞬时状态，退出页面就没了。
    var showsFirstSyncConfirmation: Bool {
        self == .desktopSyncFirstSync
    }
}

/// 只为截图提供的**展示用**设备信息。
///
/// 本机用 `CODE_SIGNING_ALLOWED=NO` 构建，模拟器上的 `SecItemAdd` 因缺
/// application-identifier entitlement 会失败，Keychain 写不进占位凭据。
/// 所以这两种状态改由页面在 View 层读取这里的值：不写 Keychain、不碰
/// `SyncManager`，也不发起任何网络请求。正常启动时全部为 nil。
enum SyncInspection {
    /// `-BrewPhaseSyncInspection yes`：让首页状态行也渲染成已配对样子
    /// （不弹任何页面，与 `-BrewPhaseScreen` 的桌面同步场景互补）。
    private static var requested: Bool {
        DebugLaunch.screen?.needsPairedDevice == true
            || DebugLaunch.value(for: "-BrewPhaseSyncInspection") == "yes"
    }

    static var placeholderDevice: (host: String, port: Int, deviceId: String, token: String)? {
        guard requested else { return nil }
        return ("192.168.1.24", 15721, "inspection-device", "UI-INSPECTION-ONLY")
    }

    static var deviceName: String? {
        guard requested else { return nil }
        return "Studio MacBook Pro"
    }

    /// 统一连接状态用的展示设备（不含 token）。
    static var placeholderDesktop: PairedDesktop? {
        guard let device = placeholderDevice else { return nil }
        return PairedDesktop(
            host: device.host,
            port: device.port,
            deviceId: device.deviceId,
            deviceName: deviceName ?? ""
        )
    }
}

enum DebugLaunch {

    // fileprivate：同文件的 `SyncInspection` 也要解析 launch arguments。
    // `internal` 部分：Gravity Cards 的调试注入（模拟器截图）也要读启动参数。
    static func value(for flag: String) -> String? {
        let args = ProcessInfo.processInfo.arguments
        guard let index = args.firstIndex(of: flag), args.indices.contains(index + 1) else { return nil }
        let value = args[index + 1]
        return value.hasPrefix("-") ? nil : value
    }

    /// `-BrewPhaseScreen beanDetail`
    static var screen: DebugScreen? {
        guard let raw = value(for: "-BrewPhaseScreen") else { return nil }
        return DebugScreen(rawValue: raw)
    }

    /// `-BrewPhaseCoffeeLogIndex 1`
    ///
    /// 详情页截图要能分别看「有图」和「无图」两种形态，而 simctl 点不到卡片。
    /// 默认第 0 条（最近的一条）；传 1 就是第二近的那条。
    static var coffeeLogIndex: Int {
        guard let raw = value(for: "-BrewPhaseCoffeeLogIndex"), let index = Int(raw), index >= 0 else {
            return 0
        }
        return index
    }

    /// `-BrewPhaseTab coffee|records|canvas`
    static var tab: AppTab? {
        switch value(for: "-BrewPhaseTab") {
        case "coffee", "cellar": return .coffee
        case "records": return .records
        case "canvas": return .canvas
        default: return nil
        }
    }

    /// `-BrewPhaseSearch "耶加"` — 首页搜索框预填。
    ///
    /// 理由和 `screen` 一样：`simctl launch` 不能打字，搜索结果列表只有在真的
    /// 有一串查询词时才存在。它只影响首页的初始输入，不跳过任何过滤逻辑。
    static var searchQuery: String? {
        value(for: "-BrewPhaseSearch")
    }

    /// `-BrewPhaseAsk "这包豆什么时候开封的？"`
    ///
    /// 让问答页一打开就自动问这一句。存在的原因和 `screen` 一样：`simctl launch`
    /// 不能点击，而整条检索与生成链路只有在真的问过一次之后才有东西可看。
    /// 它也让「换一个 LLM provider 之后回答变成什么样」可以截图对比。
    static var askQuestion: String? {
        value(for: "-BrewPhaseAsk")
    }

    /// `-BrewPhaseAskMore "那用 V60 呢？" -BrewPhaseAskMore "水温呢？"`（可重复）
    ///
    /// 第一个问题之后的**追问**，按顺序一条条问，每条都等上一条答完。
    ///
    /// 为什么必须真的有这个入口：多轮上下文（指代解析、继承、换豆子清理）只有
    /// 在第二轮以后才存在，而 `simctl launch` 不能点击输入框。没有它，就只能靠
    /// 单元测试证明多轮是对的，界面上那张「正在讨论」的提示条截不到真图。
    static var askFollowUps: [String] {
        let args = ProcessInfo.processInfo.arguments
        var questions: [String] = []
        for (index, argument) in args.enumerated() where argument == "-BrewPhaseAskMore" {
            guard args.indices.contains(index + 1) else { continue }
            let value = args[index + 1]
            guard !value.hasPrefix("-") else { continue }
            questions.append(value)
        }
        return questions
    }

    /// `-BrewPhaseScreen persistenceRecovery` 时让 App 直接以「容器打不开」的姿态启动。
    ///
    /// 理由和上面几个入口一样：模拟器上的存储是好的，真正的打开失败没法人为制造，
    /// 恢复页需要这条专用开关才能被看到。它只改变启动状态——不删任何文件、
    /// 不动数据库。
    static var recoveryDemo: Bool {
        screen == .persistenceRecovery
    }

    /// `-BrewPhaseQuickLogDemo yes`
    ///
    /// 让 30 秒快记一打开就记下「一杯不太好的咖啡」（酸高、甜低、口感薄）并直接
    /// 停在结果页。存在的理由和 `-BrewPhaseAsk` 一样：`simctl launch` 不能点击，
    /// 而「记完立刻看到本次分析与下一杯建议」这条路只有真记下一杯才有东西可看。
    /// 它只在演示库里写一条记录，正常使用里是 nil。
    static var quickLogDemo: Bool {
        value(for: "-BrewPhaseQuickLogDemo") == "yes"
    }

    /// `-BrewPhaseQuickLogExpand params|flavor|all`
    ///
    /// 「更多参数」和「风味标签」默认都是折着的，而模拟器不能点击——这两个折叠区
    /// 展开之后长什么样，只有先替用户展开、再滚到它跟前才看得到。
    static var quickLogFocus: String? {
        value(for: "-BrewPhaseQuickLogExpand")
    }

    /// `-BrewPhaseBean <豆名>`
    ///
    /// 让需要「某一包豆」的调试屏（详情页、冲煮 / 风味编辑器、库存调整）打开
    /// 指定的那包，而不是默认挑今天最该喝的那包。有几个场景只有特定的豆子身上
    /// 才看得到：没有冲煮记录的、已经喝完的、没有烘焙日期的。
    static var beanName: String? {
        value(for: "-BrewPhaseBean")
    }

    /// `-BrewPhaseBeanAction finish|restore`
    ///
    /// 打开详情页后对聚焦的那包豆执行一次「标记喝完 / 恢复在喝」。菜单本身是弹层、
    /// 截不到图，所以这条路的验收靠动作发生**之后**页面变成什么样：状态词、
    /// 剩余量、主要行动按钮。
    static var beanAction: String? {
        value(for: "-BrewPhaseBeanAction")
    }

    /// `-BrewPhaseStockOvershoot yes`
    ///
    /// 让「调整剩余量」以上限超过总量的状态打开：「保存后总量会调整为 …」这句
    /// 提示只在那个分支上出现，正常演示数据里造不出来。
    static var stockOvershoot: Bool {
        value(for: "-BrewPhaseStockOvershoot") == "yes"
    }

    /// `-BrewPhaseBeanEditorExpand yes`
    ///
    /// 豆子编辑器的「更多信息」默认折着，而模拟器不能点击——展开之后的长英文
    /// 标签（Roaster / Process / Channel…）在固定宽标题列旁边长什么样，只有先
    /// 替用户展开才截得到。
    static var beanEditorExpand: Bool {
        value(for: "-BrewPhaseBeanEditorExpand") == "yes"
    }

    /// `-BrewPhaseRecordCarrier image`
    ///
    /// 打开记录编辑器时用哪种载体。图片与视频的编辑器只有「选完媒体」才有东西
    /// 可看，而模拟器点不到相册——至少先把四种载体的空状态各截一张。
    static var recordCarrier: RecordCarrier? {
        guard let raw = value(for: "-BrewPhaseRecordCarrier") else { return nil }
        return RecordCarrier(rawValue: raw)
    }

    /// `-BrewPhaseLinkURL https://…`
    ///
    /// 打开链接编辑器时预填这个地址。模拟器不能粘贴，而「粘贴之后识别出平台、
    /// 抓到标题和封面」这条路只有地址真的在里面才会走。
    static var linkURL: String? {
        value(for: "-BrewPhaseLinkURL")
    }

    /// `-BrewPhaseLinkProvider bilibili`
    ///
    /// `linkDetail` 打开哪一家平台的链接记录。演示数据里四家都有。
    static var linkProvider: LinkProvider? {
        guard let raw = value(for: "-BrewPhaseLinkProvider") else { return nil }
        return LinkProvider(rawValue: raw)
    }

    /// `-BrewPhaseForceAutoplay yes`
    ///
    /// 仅用于验证「播放器真的能播」。iOS 默认要求一次用户手势才允许出声，
    /// 而 `simctl` 点不了屏幕；这个开关会同时放开手势限制并给播放地址补上
    /// autoplay，好让模拟器里截到一帧真实画面。**正常运行时它永远是 false。**
    static var forceAutoplay: Bool {
        value(for: "-BrewPhaseForceAutoplay") == "yes"
    }

    /// `-BrewPhaseRecordTag 视频`
    ///
    /// 记录页一打开就按这个标签筛选。模拟器不能滚动，靠它把折叠线以下的卡片
    /// （B 站、X）移到第一屏，也顺便验证筛选条真的在工作。
    static var recordTagName: String? {
        value(for: "-BrewPhaseRecordTag")
    }

    /// `-BrewPhaseAutoPlay yes`
    ///
    /// 详情页一打开就加载播放器。**只用于截图**：正常路径必须由用户点一下，
    /// 列表与详情打开时都不会自动创建 WebView。
    static var autoPlay: Bool {
        value(for: "-BrewPhaseAutoPlay") == "yes"
    }

    /// `-BrewPhaseCardIndex 4`
    ///
    /// 首页的卡片堆叠停在第 N 包豆上，而不是第一包。模拟器不能滑动，而
    /// 「停在中间一包 / 最后一包」时的层叠、页码和箭头禁用状态只有停在那里
    /// 才看得到——这也是唯一能确认层叠不是只在第一张上碰巧对齐的办法。
    static var cardIndex: Int? {
        guard let raw = value(for: "-BrewPhaseCardIndex"), let index = Int(raw) else { return nil }
        return max(0, index)
    }

    /// 让首次同步确认页能被截图。正常启动时恒为 `false`，不改变配对流程。
    static var showsSyncFirstSyncConfirmation: Bool {
        screen?.showsFirstSyncConfirmation == true
    }

    /// 「正在配对」是扫码后的瞬时状态，模拟器扫不了码，只能预置。
    static var showsSyncPairing: Bool {
        screen == .desktopSyncPairing
    }

    /// 「配对失败」同理；这是展示用文案，业务错误仍由 SyncManager 抛出。
    static var syncInspectionError: String? {
        screen == .desktopSyncError
            ? L("无法连接桌面端，请确认两台设备在同一个局域网。")
            : nil
    }
}
