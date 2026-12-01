import SwiftData
import SwiftUI

/// 单条品饮记录详情（只读）。第一阶段同步文字字段，图片留待下一阶段。
struct CoffeeLogDetailView: View {
    let log: CoffeeLog

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                // 图片尚未反向传输：不显示破图，用占位视觉表达「这杯有线上的记忆」。
                ZStack {
                    Rectangle().fill(Palette.espresso.opacity(0.08))
                    Image(systemName: "cup.and.saucer")
                        .font(.system(size: 38, weight: .light))
                        .foregroundStyle(Palette.espresso.opacity(0.55))
                }
                .frame(height: 160)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .padding(.horizontal, Metric.gutter)
                .padding(.top, 12)

                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(LocalizedStringKey.alreadyLocalized(log.name))
                            .font(TypeScale.display)
                            .foregroundStyle(Palette.ink)
                        HStack(spacing: 8) {
                            if let type = log.drinkType { Text(type.label) }
                            Text(verbatim: Fmt.short(log.tastedAt, calendar: DateMath.calendar))
                        }
                        .font(TypeScale.caption)
                        .foregroundStyle(Palette.inkFaint)
                    }

                    if !log.placeName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        detailBlock(title: "地点", body: log.placeName)
                    }
                    if !log.flavorNotes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        detailBlock(title: "风味", body: log.flavorNotes)
                    }
                    if !log.notes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        detailBlock(title: "笔记", body: log.notes)
                    }
                }
                .padding(.horizontal, Metric.gutter)
                .padding(.vertical, 22)
            }
        }
        .background(Palette.paper)
        .navigationTitle("品饮记录")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func detailBlock(title: String, body: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            SectionLabel(title: LocalizedStringKey(title))
            Text(LocalizedStringKey.alreadyLocalized(body))
                .font(TypeScale.callout)
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
