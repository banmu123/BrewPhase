import SwiftData
import SwiftUI

/// 全部品饮记录：从桌面端同步来的「在某处喝到的一杯」。
/// 第一阶段只读——没有新建 / 编辑 / 删除入口，避免 iOS 本地改动与桌面端来源打架。
struct CoffeeLogListView: View {

    @Query(sort: \CoffeeLog.tastedAt, order: .reverse) private var logs: [CoffeeLog]
    @State private var detail: CoffeeLog?

    var body: some View {
        ScrollView {
            if logs.isEmpty {
                EmptyStateView(
                    symbol: "cup.and.saucer.fill",
                    title: "还没有品饮记录",
                    message: "在 Mac 上记下的一杯咖啡，同步后会在这里出现。"
                )
                .padding(.horizontal, Metric.gutter)
                .padding(.top, 60)
            } else {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(logs.enumerated()), id: \.element.id) { index, log in
                        Button {
                            detail = log
                        } label: {
                            CoffeeLogRow(log: log)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.vertical, 13)
                        }
                        .buttonStyle(.plain)
                        if index != logs.count - 1 { CardDivider() }
                    }
                }
                .padding(.horizontal, Metric.gutter)
                .padding(.top, 4)
                .padding(.bottom, 40)
            }
        }
        .background(Palette.paper)
        .navigationTitle("品饮记录")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: $detail) { log in
            CoffeeLogDetailView(log: log)
        }
    }
}

/// 列表 / 首页共用的一行：名称 + 类型 + 地点 + 日期，图片未同步时用占位图标。
struct CoffeeLogRow: View {
    let log: CoffeeLog

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            ZStack {
                Circle().fill(Palette.espresso.opacity(0.10))
                Image(systemName: "cup.and.saucer")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(Palette.espresso)
            }
            .frame(width: 34, height: 34)

            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(LocalizedStringKey.alreadyLocalized(log.name))
                        .font(TypeScale.bodyMedium)
                        .foregroundStyle(Palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(verbatim: Fmt.short(log.tastedAt, calendar: DateMath.calendar))
                        .font(TypeScale.dataSmall)
                        .foregroundStyle(Palette.inkFaint)
                }
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    if let type = log.drinkType, !type.label.isEmpty {
                        Text(type.label)
                            .font(TypeScale.caption)
                            .foregroundStyle(Palette.inkSoft)
                    }
                    if CoffeeLogPresentation.showsPlace(log.placeName) {
                        Text(verbatim: "· \(log.placeName)")
                            .font(TypeScale.caption)
                            .foregroundStyle(Palette.inkFaint)
                            .lineLimit(1)
                    }
                }
            }
        }
        .contentShape(Rectangle())
    }
}
