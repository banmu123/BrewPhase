import SwiftUI

/// Coffee 内容区的两列瀑布流：与 Records 同一套页面骨架与列规划器。
/// 列归属只由 `MasonryColumnPlanner` 决定；卡片自然高度，`onMeasure`
/// 把实测回传给 Planner 修正，换列闪动不会发生。
struct CoffeeMasonryView: View {

    @Binding var planner: MasonryColumnPlanner
    let dataSource: CoffeeDataSource
    var reduceMotion = false
    /// 刚保存、正在下落的卡片；其余卡片保持 identity，不重播动画。
    var droppedItemID: UUID?
    var onMeasure: (UUID, CGFloat) -> Void
    var onOpenBean: (Bean) -> Void
    var onOpenLog: (CoffeeLog) -> Void
    var onWidthChange: (CGFloat) -> Void
    /// Desktop 来源的记录 ID：只读，不给删除菜单，卡片上标「Mac」。
    var desktopOwnedIDs: Set<String> = []
    /// 本机记录的删除意图（长按菜单）；二次确认由调用方负责。
    var onDeleteLog: ((CoffeeLog) -> Void)?

    var body: some View {
        HStack(alignment: .top, spacing: Metric.Space.sm) {
            column(.left)
            column(.right)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width in
            onWidthChange(width)
        }
    }

    private func column(_ side: MasonryColumn) -> some View {
        LazyVStack(spacing: Metric.Space.sm) {
            ForEach(planner.items(in: side), id: \.id) { item in
                card(for: item)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                        onMeasure(item.id, height)
                    }
                    .transition(insertionTransition(for: item.id))
                    // 下落中的那张卡要在同列其他卡之上，避免被挤在中间。
                    .zIndex(item.id == droppedItemID ? 1 : 0)
            }
        }
        .frame(maxWidth: .infinity, alignment: .top)
    }

    /// 只有刚落下的那一条拿下落 transition，其余 identity——从详情返回、
    /// 筛选重建都不会重播。Reduce Motion 下退成纯淡入，没有位移。
    private func insertionTransition(for id: UUID) -> AnyTransition {
        guard id == droppedItemID else { return .identity }
        let motion = InsertionMotion.make(reduceMotion: reduceMotion)
        if motion.isOpacityOnly {
            return .asymmetric(insertion: .opacity, removal: .identity)
        }
        return .asymmetric(
            insertion: .modifier(
                active: DropFromAbove(offset: motion.offset, opacity: 0),
                identity: DropFromAbove(offset: 0, opacity: 1)
            ),
            removal: .identity
        )
    }

    @ViewBuilder
    private func card(for item: MasonryLayoutItem) -> some View {
        if let coffeeItem = dataSource.item(with: item.id) {
            switch coffeeItem {
            case .bean(let bean):
                Button { onOpenBean(bean) } label: {
                    BeanCard(bean: bean)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(bean.name.trimmed.isEmpty ? L("咖啡豆") : bean.name)
            case .coffeeLog(let log):
                coffeeLogCard(log)
            }
        }
    }

    /// 品饮卡片：本机记录带长按删除；Desktop 来源只读，连菜单都不给——
    /// 空的 contextMenu 仍会吞掉长按手势，反而更像「坏了」。
    @ViewBuilder
    private func coffeeLogCard(_ log: CoffeeLog) -> some View {
        let isDesktopOwned = desktopOwnedIDs.contains(log.id.uuidString)
        let card = Button { onOpenLog(log) } label: {
            CoffeeLogCard(log: log, isFromDesktop: isDesktopOwned)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(log.name.trimmed.isEmpty ? L("品饮记录") : log.name)

        if isDesktopOwned {
            card
        } else if let onDeleteLog {
            card.contextMenu {
                Button(role: .destructive) { onDeleteLog(log) } label: {
                    Label(L("删除这条记录"), systemImage: "trash")
                }
            }
        } else {
            card
        }
    }
}

/// 新卡片下落的那一段位移与透明度：终点即卡片最终位置，
/// 所以「抬起 → 落回原位」就是全部动作，不缩放、不旋转。
/// 与 Records 的同名 modifier 语义一致，但各自私有——两处布局互不依赖。
private struct DropFromAbove: ViewModifier {
    let offset: CGFloat
    let opacity: Double

    func body(content: Content) -> some View {
        content
            .offset(y: offset)
            .opacity(opacity)
    }
}
