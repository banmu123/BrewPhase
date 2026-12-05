import SwiftUI

/// 咖啡豆的瀑布流卡片：图片按原始比例，下面自然跟上名称、产地/烘焙商、
/// 烘焙度与当前状态。只负责展示，点击行为由外层 Masonry 提供。
struct BeanCard: View {
    let bean: Bean

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            image
            VStack(alignment: .leading, spacing: 5) {
                Text(LocalizedStringKey.alreadyLocalized(displayName))
                    .font(TypeScale.bodyMedium)
                    .foregroundStyle(Palette.ink)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                if !subtitle.isEmpty {
                    Text(verbatim: subtitle)
                        .font(TypeScale.caption)
                        .foregroundStyle(Palette.inkSoft)
                        .lineLimit(1)
                }
                HStack(spacing: 6) {
                    Text(bean.roastLevel.label)
                    Text(verbatim: "·")
                    Text(bean.status.label)
                }
                .font(TypeScale.micro)
                .foregroundStyle(Palette.inkFaint)
                .lineLimit(1)
            }
        }
    }

    private var displayName: String {
        bean.name.trimmed.isEmpty ? L("未命名咖啡豆") : bean.name
    }

    private var subtitle: String {
        let parts = [bean.roaster, bean.origin].map { $0.trimmed }.filter { !$0.isEmpty }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private var image: some View {
        if ImageStore.shared.imageDimensions(named: bean.imagePath) != nil,
           let uiImage = ImageStore.shared.image(named: bean.imagePath, thumbnail: true) {
            Image(uiImage: uiImage)
                .resizable()
                .scaledToFit()
                .frame(maxWidth: .infinity)
                .clipShape(RoundedRectangle(cornerRadius: Metric.radiusSmall, style: .continuous))
        } else {
            // 没图就用安静的杯子占位，不显示破图。
            ZStack {
                Palette.well
                Image(systemName: "cup.and.saucer")
                    .font(.system(size: 30, weight: .light))
                    .foregroundStyle(Palette.latte)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 96)
            .clipShape(RoundedRectangle(cornerRadius: Metric.radiusSmall, style: .continuous))
        }
    }
}
