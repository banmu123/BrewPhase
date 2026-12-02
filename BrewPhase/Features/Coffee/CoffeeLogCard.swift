import SwiftUI

/// 品饮记录的瀑布流卡片：有图按比例展示，没有图用安静的杯子占位。
/// 名称 → 类型 → 咖啡厅 → 日期 → 风味预览，长文本限行，卡片高度自然。
struct CoffeeLogCard: View {
    let log: CoffeeLog
    /// 来自桌面端（只读）。给一个轻量标识，用户就不会疑惑「为什么这条删不掉」。
    var isFromDesktop = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            image
            VStack(alignment: .leading, spacing: 5) {
                Text(LocalizedStringKey.alreadyLocalized(displayName))
                    .font(TypeScale.bodyMedium)
                    .foregroundStyle(Palette.ink)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)

                HStack(spacing: 6) {
                    if let type = log.drinkType {
                        Text(type.label)
                            .foregroundStyle(Palette.roast)
                    }
                    Text(verbatim: Fmt.short(log.tastedAt, calendar: DateMath.calendar))
                        .foregroundStyle(Palette.inkFaint)
                    if isFromDesktop {
                        Spacer(minLength: 2)
                        desktopBadge
                    }
                }
                .font(TypeScale.micro)
                .lineLimit(1)

                if CoffeeLogPresentation.showsPlace(log.placeName) {
                    Text(verbatim: log.placeName)
                        .font(TypeScale.caption)
                        .foregroundStyle(Palette.inkSoft)
                        .lineLimit(1)
                }

                if !log.flavorNotes.trimmed.isEmpty {
                    Text(LocalizedStringKey.alreadyLocalized(log.flavorNotes))
                        .font(TypeScale.caption)
                        .foregroundStyle(Palette.inkFaint)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private var displayName: String {
        log.name.trimmed.isEmpty ? L("未命名品饮") : log.name
    }

    /// 「Mac」小标签：只用排版表达来源，不加图标、不抢视线。
    private var desktopBadge: some View {
        Text(verbatim: "Mac")
            .font(TypeScale.micro)
            .foregroundStyle(Palette.inkFaint)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Capsule(style: .continuous).fill(Palette.well))
    }

    @ViewBuilder
    private var image: some View {
        if ImageStore.shared.imageDimensions(named: log.imagePath) != nil,
           let uiImage = ImageStore.shared.image(named: log.imagePath, thumbnail: true) {
            Image(uiImage: uiImage)
                .resizable()
                .scaledToFit()
                .frame(maxWidth: .infinity)
                .clipShape(RoundedRectangle(cornerRadius: Metric.radiusSmall, style: .continuous))
        } else {
            ZStack {
                Palette.well
                Image(systemName: "cup.and.saucer.fill")
                    .font(.system(size: 28, weight: .light))
                    .foregroundStyle(Palette.latte)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 96)
            .clipShape(RoundedRectangle(cornerRadius: Metric.radiusSmall, style: .continuous))
        }
    }
}
