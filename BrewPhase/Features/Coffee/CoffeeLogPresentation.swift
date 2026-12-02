import Foundation

/// 品饮卡片的展示规则（纯函数，UI 测试可验证）。
///
/// 改版后 Coffee 首页由瀑布流承载 Bean 与 CoffeeLog，旧的「最近品饮」
/// 列表区块已被筛选 + Masonry 取代；这里只保留卡片仍需要的判断。
enum CoffeeLogPresentation {
    /// 卡片是否展示地点（空白视为未填，不显示「· 」这种悬空分隔符）。
    static func showsPlace(_ placeName: String) -> Bool {
        !placeName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
