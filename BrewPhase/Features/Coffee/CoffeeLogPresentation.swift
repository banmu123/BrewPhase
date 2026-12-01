import Foundation

/// 咖啡页「最近品饮」的展示规则（纯函数，UI 测试可验证）。
///
/// 关键边界：这段 UI **独立于豆仓**——`beans.isEmpty` 时也必须显示，
/// 否则桌面端同步来的品饮记录会被豆仓空态挡住，用户以为根本没同步成功。
enum CoffeeLogPresentation {
    /// 首页只露最近两条，完整列表进独立页面。
    static let recentLimit = 2

    /// 区块恒显示（有数据显示记录，没数据显示空态提示）。与 beanCount 无关。
    static func showsRecentSection(beanCount: Int, logCount: Int) -> Bool { true }

    /// 取最近 N 条；@Query 已按 tastedAt 倒序，这里只做截断，不改顺序。
    static func recent(_ logs: [CoffeeLog]) -> [CoffeeLog] {
        Array(logs.prefix(recentLimit))
    }

    /// 列表行是否展示地点（空白视为未填，不显示「· 」这种悬空分隔符）。
    static func showsPlace(_ placeName: String) -> Bool {
        !placeName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
