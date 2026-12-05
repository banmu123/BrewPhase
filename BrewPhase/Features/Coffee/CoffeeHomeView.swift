import SwiftData
import SwiftUI

/// 咖啡 —— 一级页面之一。页面骨架与 Records 一致：标题 + 加号、常驻搜索、
/// 单行筛选、两列瀑布流；**冲煮保留为瀑布流之后的独立业务区域**。
///
/// Bean / CoffeeLog / Brew 是三种不同业务：豆子管理、生活品饮、自己的冲煮
/// 过程。瀑布流只混合前两者；Brew 永远留在「最近冲煮」区域与 Bean 详情的
/// 「开始冲煮」入口里，不参与筛选、不混进品饮卡片。
struct CoffeeHomeView: View {

    var navigation = SpaceNavigation()

    @Environment(\.modelContext) private var context
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Query(sort: \Bean.createdAt, order: .reverse) private var beans: [Bean]
    @Query(sort: \Brew.date, order: .reverse) private var brews: [Brew]
    @Query private var rules: [PhaseRule]
    @Query(sort: \CoffeeLog.tastedAt, order: .reverse) private var coffeeLogs: [CoffeeLog]

    @AppStorage(PrefKey.defaultMethod) private var defaultMethod: String = "V60"
    @AppStorage(PrefKey.defaultDoseG) private var defaultDoseG: Double = 15
    @AppStorage(PrefKey.defaultWaterG) private var defaultWaterG: Double = 240
    @AppStorage(PrefKey.defaultWaterTemp) private var defaultWaterTemp: Double = 92

    @State private var planner = MasonryColumnPlanner(interItemSpacing: Metric.Space.sm)
    @State private var dataSource = CoffeeDataSource()
    @State private var searchText = ""
    @State private var filter: CoffeeFilter = .all
    @State private var columnWidth: CGFloat = 0
    @State private var droppedLogID: UUID?

    @State private var detailBean: Bean?
    @State private var detailLog: CoffeeLog?
    @State private var logPendingDelete: CoffeeLog?
    @State private var deleteError: String?
    @State private var isAddingBean = false
    @State private var isEditingLog = false
    @State private var showsAddChoices = false
    @State private var brewingBean: Bean?
    @State private var isLoggingBrew = false
    @State private var editingBrew: Brew?

    private static let topAnchor = "coffee-top"

    private var currentQuery: CoffeeQuery {
        CoffeeQuery(searchText: searchText, filter: filter)
    }

    private var book: PhaseRuleBook { PhaseRuleBook.make(stored: rules) }

    private var defaults: BrewDefaults {
        BrewDefaults(method: defaultMethod, doseG: defaultDoseG,
                     waterG: defaultWaterG, waterTemp: defaultWaterTemp)
    }

    // MARK: - Body

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    header.id(Self.topAnchor)
                    searchField.padding(.top, 12)
                    filterBar.padding(.top, 10)
                    content.padding(.top, 16)
                    brewSection.padding(.top, Metric.Space.xxl)
                }
                .padding(.horizontal, Metric.gutter)
                .padding(.top, 6)
                .padding(.bottom, Metric.sectionGap)
            }
            .background(Palette.paper)
            .safeAreaInset(edge: .top, spacing: 0) {
                SpaceSwitcherBar(current: .coffee, navigation: navigation)
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(item: $detailBean) { bean in
                BeanDetailView(bean: bean)
            }
            .navigationDestination(item: $detailLog) { log in
                CoffeeLogDetailView(log: log) { _ in
                    reconcileAfterReturn()
                }
            }
            .sheet(isPresented: $isAddingBean) {
                BeanEditorView(mode: .create)
            }
            .sheet(isPresented: $isEditingLog, onDismiss: {
                reconcileAfterReturn()
            }) {
                CoffeeLogEditorView { log in
                    insertNewLog(log)
                }
            }
            .confirmationDialog(L("添加内容"), isPresented: $showsAddChoices, titleVisibility: .visible) {
                Button(L("记录一杯")) { isEditingLog = true }
                Button(L("添加咖啡豆")) { isAddingBean = true }
                Button(L("取消"), role: .cancel) {}
            }
            // 长按卡片的删除意图：与详情页共用同一套「先删库、成功后才删图片」。
            .confirmationDialog(
                L("删除这条记录？"),
                isPresented: Binding(
                    get: { logPendingDelete != nil },
                    set: { if !$0 { logPendingDelete = nil } }
                ),
                titleVisibility: .visible,
                presenting: logPendingDelete
            ) { log in
                Button(L("删除"), role: .destructive) {
                    deleteLog(log)
                    logPendingDelete = nil
                }
                Button(L("取消"), role: .cancel) { logPendingDelete = nil }
            } message: { log in
                Text(L("「%@」会从这台 iPhone 上移除；已配对时会同步删除 Mac 上的同一条记录。",
                       log.name))
            }
            .alert(L("没能删除"), isPresented: Binding(
                get: { deleteError != nil },
                set: { if !$0 { deleteError = nil } }
            )) {
                Button(L("好"), role: .cancel) { deleteError = nil }
            } message: {
                Text(deleteError ?? "")
            }
            .sheet(item: $brewingBean) { bean in
                QuickBrewLogView(bean: bean)
            }
            .sheet(isPresented: $isLoggingBrew) {
                QuickBrewLogView(bean: nil)
            }
            .sheet(item: $editingBrew) { brew in
                if let bean = brew.bean {
                    BrewEditorView(bean: bean, existing: brew)
                }
            }
            // 筛选是离散的一次点击：立即重建，不能出现「已选新筛选、还显示
            // 旧卡片」的空窗。搜索是连续输入，才需要防抖。
            .task(id: filter) { reloadForCurrentQuery() }
            .task(id: searchText) {
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled else { return }
                reloadForCurrentQuery()
            }
        }
    }

    // MARK: - 头部 / 搜索 / 筛选（与 Records 同骨架）

    private var header: some View {
        HStack(alignment: .center, spacing: 10) {
            Text(L("咖啡"))
                .font(TypeScale.display)
                .foregroundStyle(Palette.ink)

            Spacer(minLength: 0)

            Button { handleAddTap() } label: {
                Image(systemName: "plus")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Palette.card)
                    .frame(width: 36, height: 36)
                    .background(Circle().fill(Palette.espresso))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("添加内容"))
        }
        .padding(.top, 10)
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Palette.inkFaint)
            TextField(L("搜索豆子、品饮记录"), text: $searchText)
                .font(TypeScale.body)
                .foregroundStyle(Palette.ink)
                .submitLabel(.search)
            if !searchText.isEmpty {
                Button { searchText = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 14))
                        .foregroundStyle(Palette.inkFaint)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(Capsule(style: .continuous).fill(Palette.card))
        .overlay(Capsule(style: .continuous).strokeBorder(Palette.hairline, lineWidth: 0.8))
    }

    private var filterBar: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 7) {
                ForEach(CoffeeFilter.allCases, id: \.self) { item in
                    FilterChip(title: item.title, isOn: filter == item) {
                        withAnimation(Motion.quick) { filter = item }
                    }
                }
            }
            .padding(.vertical, 1)
        }
        .scrollIndicators(.hidden)
        .scrollClipDisabled()
    }

    // MARK: - 内容

    @ViewBuilder
    private var content: some View {
        if !dataSource.items.isEmpty {
            CoffeeMasonryView(
                planner: $planner,
                dataSource: dataSource,
                reduceMotion: reduceMotion,
                droppedItemID: droppedLogID,
                onMeasure: { id, height in measure(id: id, height: height) },
                onOpenBean: { detailBean = $0 },
                onOpenLog: { detailLog = $0 },
                onWidthChange: { adjustToWidth($0) },
                desktopOwnedIDs: desktopOwnedIDs,
                onDeleteLog: { logPendingDelete = $0 }
            )
        } else {
            emptyState
        }
    }

    @ViewBuilder
    private var emptyState: some View {
        if currentQuery.isActive {
            VStack(spacing: 10) {
                Text(L("没有匹配的内容。"))
                    .font(TypeScale.callout)
                    .foregroundStyle(Palette.inkSoft)
                if !searchText.trimmed.isEmpty {
                    Button { searchText = "" } label: {
                        Text(L("清除搜索")).font(TypeScale.callout).foregroundStyle(Palette.roast)
                    }
                    .buttonStyle(.plain)
                }
                if filter != .all {
                    Button { filter = .all } label: {
                        Text(L("返回全部")).font(TypeScale.callout).foregroundStyle(Palette.roast)
                    }
                    .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 60)
        } else {
            switch filter {
            case .beans:
                EmptyStateView(
                    symbol: "square.stack.3d.up",
                    title: "还没有咖啡豆",
                    message: "把第一包豆带进来，看着风味一天天打开。",
                    actionLabel: "添加咖啡豆",
                    action: { isAddingBean = true }
                )
                .padding(.top, 28)
            case .coffeeLogs:
                EmptyStateView(
                    symbol: "cup.and.saucer",
                    title: "还没有品饮记录",
                    message: "把今天喝到的这一杯，记录下来。",
                    actionLabel: "记录一杯",
                    action: { isEditingLog = true }
                )
                .padding(.top, 28)
            case .all:
                EmptyStateView(
                    symbol: "cup.and.saucer",
                    title: "咖啡还空着",
                    message: "添加一包豆，或记下今天喝到的一杯。",
                    actionLabel: "记录一杯",
                    action: { isEditingLog = true }
                )
                .padding(.top, 28)
            }
        }
    }

    // MARK: - 布局协调

    private func layoutItem(for item: CoffeeItem) -> MasonryLayoutItem {
        let path: String?
        switch item {
        case .bean(let bean): path = bean.imagePath
        case .coffeeLog(let log): path = log.imagePath
        }
        let dimensions = ImageStore.shared.imageDimensions(named: path)
        let ratio = dimensions?.aspectRatio ?? 0.75
        let width = effectiveColumnWidth
        let imageHeight = min(width / max(ratio, 0.25), width * 2)
        let estimated = imageHeight + 108 // 图片之外的文字区（名称/类型/日期/预览）
        return MasonryLayoutItem(id: item.layoutID, height: estimated)
    }

    private var effectiveColumnWidth: CGFloat { columnWidth > 0 ? columnWidth : 170 }

    /// Desktop 来源的品饮记录：只读。入站状态是唯一判据，界面只消费结论。
    private var desktopOwnedIDs: Set<String> {
        SyncManager.shared.desktopOwnedCoffeeLogIDs()
    }

    private func reloadForCurrentQuery() {
        dataSource.reload(beans: beans, logs: coffeeLogs, query: currentQuery)
        planner.rebuild(with: dataSource.items.map(layoutItem))
    }

    private func measure(id: UUID, height: CGFloat) {
        if let current = planner.height(of: id), abs(current - height) > 0.75 {
            planner.updateHeight(of: id, to: height)
        }
    }

    private func adjustToWidth(_ width: CGFloat) {
        let newColumnWidth = max(0, (width - CGFloat(Metric.Space.sm)) / 2)
        guard abs(newColumnWidth - columnWidth) > 0.5 else { return }
        columnWidth = newColumnWidth
        planner.rebuild(with: dataSource.items.map(layoutItem))
    }

    /// 新记录进列表顶部：不匹配当前查询（例如正在「咖啡豆」筛选）就不插入；
    /// 已有卡片一列都不重排，只给这一条下落。
    private func insertNewLog(_ log: CoffeeLog) {
        guard dataSource.insertNewest(log) else { return }
        withAnimation(reduceMotion ? nil : Motion.glide) {
            planner.insertNewest(layoutItem(for: .coffeeLog(log)))
            droppedLogID = log.id
        }
        // 动画结束后清掉标记：之后再重建/重绘不会重播。
        Task {
            try? await Task.sleep(for: .milliseconds(900))
            if droppedLogID == log.id { droppedLogID = nil }
        }
    }

    private func reconcileAfterReturn() {
        let before = Set(dataSource.items.map(\.layoutID))
        dataSource.removeStale()
        let after = Set(dataSource.items.map(\.layoutID))
        for id in before.subtracting(after) { planner.remove(id: id) }
    }

    /// 本机记录的删除：**先删库，保存成功后**才删图片文件。
    /// 失败就 rollback 并如实报错，绝不留下「界面没了、库里还在」的假删除。
    private func deleteLog(_ log: CoffeeLog) {
        let imagePath = log.imagePath
        let layoutID = CoffeeItem.coffeeLog(log).layoutID
        context.delete(log)
        do {
            try context.save()
        } catch {
            context.rollback()
            deleteError = L("没能删除，请再试一次")
            return
        }
        ImageStore.shared.delete(imagePath)
        // 立刻撤下卡片，不等 @Query 下一轮刷新。
        dataSource.remove(at: layoutID)
        planner.remove(id: layoutID)
    }

    // MARK: - 加号

    private func handleAddTap() {
        switch filter {
        case .all: showsAddChoices = true
        case .beans: isAddingBean = true
        case .coffeeLogs: isEditingLog = true
        }
    }

    // MARK: - 冲煮（独立业务区，完整保留）

    private var brewSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            Hairline()
            HStack(alignment: .firstTextBaseline, spacing: Metric.Space.xs) {
                SectionLabel(title: "最近冲煮")
                Spacer(minLength: 0)
                NavigationLink { BrewHistoryView() } label: {
                    HStack(spacing: 3) {
                        Text(L("全部冲煮")).font(TypeScale.caption)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                    }
                    .foregroundStyle(Palette.roast)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.top, Metric.Space.md)

            if brews.isEmpty {
                Text(L("还没有冲煮记录。冲完随手记一笔，这里会长起来。"))
                    .font(TypeScale.callout)
                    .foregroundStyle(Palette.inkFaint)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.vertical, 14)
                logAnotherBrew
            } else {
                let recent = Array(brews.prefix(2))
                ForEach(Array(recent.enumerated()), id: \.element.id) { index, brew in
                    Button { editingBrew = brew } label: { brewRow(brew) }
                        .buttonStyle(.plain)
                    if index != recent.count - 1 { CardDivider() }
                }
                logAnotherBrew
            }
        }
    }

    private var logAnotherBrew: some View {
        Button { isLoggingBrew = true } label: {
            HStack(spacing: 6) {
                Image(systemName: "plus").font(.system(size: 11, weight: .semibold))
                Text(L("记一杯")).font(TypeScale.callout.weight(.medium))
            }
            .foregroundStyle(Palette.roast)
            .padding(.vertical, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func brewRow(_ brew: Brew) -> some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(brew.method.trimmed.isEmpty
                         ? LocalizedStringKey("冲煮")
                         : .alreadyLocalized(brew.method))
                        .font(TypeScale.bodyMedium)
                        .foregroundStyle(Palette.ink)
                    Spacer(minLength: 8)
                    Text(verbatim: Fmt.short(brew.date, calendar: DateMath.calendar))
                        .font(TypeScale.dataSmall)
                        .foregroundStyle(Palette.inkFaint)
                }
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    if let beanName = brew.bean?.displayName, !beanName.isEmpty {
                        Text(LocalizedStringKey.alreadyLocalized(beanName))
                            .font(TypeScale.caption)
                            .foregroundStyle(Palette.inkSoft)
                            .lineLimit(1)
                    }
                    if brew.coffeeG > 0 {
                        Text(verbatim: Fmt.doseLine(coffeeG: brew.coffeeG, waterG: brew.waterG))
                            .font(TypeScale.numeral)
                            .foregroundStyle(Palette.inkFaint)
                    }
                    if let taste = brew.tasteLine {
                        Text(LocalizedStringKey.alreadyLocalized(taste))
                            .font(TypeScale.caption)
                            .foregroundStyle(Palette.inkFaint)
                            .lineLimit(1)
                    }
                }
            }
            Spacer(minLength: 6)
            if brew.score > 0 { StarRating(score: brew.score, size: 10) }
        }
        .padding(.vertical, 13)
        .contentShape(Rectangle())
    }
}
