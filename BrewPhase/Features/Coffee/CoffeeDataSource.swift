import Foundation
import SwiftData

/// Coffee 内容区的一种实体。**类型与 id 一起构成身份**：Bean 与 CoffeeLog
/// 各有自己的 UUID，裸 UUID 不足以判断是哪一类；布局身份用 `layoutID`（UUID），
/// 类型区分只认这里的枚举 case，不靠猜。
enum CoffeeItem: Identifiable {
    case bean(Bean)
    case coffeeLog(CoffeeLog)

    /// 交给 MasonryColumnPlanner 的稳定布局身份。
    var layoutID: UUID {
        switch self {
        case .bean(let bean): return bean.id
        case .coffeeLog(let log): return log.id
        }
    }

    var id: UUID { layoutID }

    /// 时间轴排序键：Bean 用创建时间，CoffeeLog 用品饮时间。
    var sortDate: Date {
        switch self {
        case .bean(let bean): return bean.createdAt
        case .coffeeLog(let log): return log.tastedAt
        }
    }
}

/// Coffee 的筛选：冲煮不是第四种筛选类型，它有自己的独立区域。
enum CoffeeFilter: String, CaseIterable, Sendable {
    case all
    case beans
    case coffeeLogs

    var title: String {
        switch self {
        case .all: return L("全部")
        case .beans: return L("咖啡豆")
        case .coffeeLogs: return L("品饮记录")
        }
    }
}

/// 一次生效中的 Coffee 查询：搜索词 + 实体筛选。
/// `matches` 是纯函数（内存镜像），新记录保存后判断要不要进当前列表靠它。
struct CoffeeQuery: Equatable, Sendable {
    var searchText = ""
    var filter: CoffeeFilter = .all

    var isActive: Bool {
        !searchText.trimmed.isEmpty || filter != .all
    }

    private var keyword: String { searchText.trimmed.lowercased() }

    func matches(_ item: CoffeeItem) -> Bool {
        switch filter {
        case .all: break
        case .beans: if case .coffeeLog = item { return false }
        case .coffeeLogs: if case .bean = item { return false }
        }
        guard !keyword.isEmpty else { return true }
        switch item {
        case .bean(let bean):
            return Self.beanHaystack(bean).contains { $0.lowercased().contains(keyword) }
        case .coffeeLog(let log):
            return Self.logHaystack(log).contains { $0.lowercased().contains(keyword) }
        }
    }

    /// Bean 可搜索字段：名称、烘焙商、产地、处理法、备注。
    static func beanHaystack(_ bean: Bean) -> [String] {
        [bean.name, bean.roaster, bean.origin, bean.process, bean.notes]
    }

    /// CoffeeLog 可搜索字段：名称、饮品类型、咖啡厅、风味描述、个人感受。
    /// 类型同时匹配稳定英文键与本地化标签，两种语言都能搜到。
    static func logHaystack(_ log: CoffeeLog) -> [String] {
        var fields = [log.name, log.drinkTypeRaw, log.placeName,
                      log.flavorNotes, log.notes]
        if let type = log.drinkType { fields.append(type.label) }
        return fields
    }
}

/// Coffee 的数据展示层：把 Bean 与 CoffeeLog 两类实体合成一条时间轴，
/// 按查询筛选、排序，并提供稳定的 `layoutID → CoffeeItem` 查询给 Masonry。
///
/// 不复用 `RecordsDataSource`：那是 Record 单实体的分页取数，这里两类实体
/// 都量小（豆子几十包、品饮几十条），一次取全量再内存筛选即可，没必要引入
/// 两套分页游标。布局列归属仍交给 `MasonryColumnPlanner`，两者职责不重叠。
@MainActor
@Observable
final class CoffeeDataSource {

    private(set) var items: [CoffeeItem] = []
    private(set) var query = CoffeeQuery()

    /// 布局身份 → 带类型的实体。视图查卡片只经这里，杜绝「按 UUID 猜类型」。
    private var byLayoutID: [UUID: CoffeeItem] = [:]

    func item(with layoutID: UUID) -> CoffeeItem? { byLayoutID[layoutID] }

    /// 重建：相同输入必然得到相同顺序。时间倒序，同时间以 id 字符串稳定兜底，
    /// 再以类型顺序兜底（Bean 先于 CoffeeLog），保证纯属同一毫秒时也不抖。
    func reload(beans: [Bean], logs: [CoffeeLog], query: CoffeeQuery) {
        self.query = query
        let all = beans.map(CoffeeItem.bean) + logs.map(CoffeeItem.coffeeLog)
        let filtered = all.filter { query.matches($0) }
        let ordered = filtered.sorted { lhs, rhs in
            if lhs.sortDate != rhs.sortDate { return lhs.sortDate > rhs.sortDate }
            let leftID = lhs.layoutID.uuidString
            let rightID = rhs.layoutID.uuidString
            if leftID != rightID { return leftID > rightID }
            return Self.typeRank(lhs) > Self.typeRank(rhs)
        }
        items = ordered
        byLayoutID = Dictionary(uniqueKeysWithValues: ordered.map { ($0.layoutID, $0) })
    }

    /// 顶部插入一条刚保存的 CoffeeLog：匹配当前查询才进，去重按 layoutID。
    /// 返回是否真的插入了（调用方据此决定是否播下落动画）。
    @discardableResult
    func insertNewest(_ log: CoffeeLog) -> Bool {
        let item = CoffeeItem.coffeeLog(log)
        guard query.matches(item), byLayoutID[item.layoutID] == nil else { return false }
        items.insert(item, at: 0)
        byLayoutID[item.layoutID] = item
        return true
    }

    /// 立即撤下一条（删除后调用）：不等 @Query 下一轮刷新，
    /// 避免列表里留一张点不开的残影。
    func remove(at layoutID: UUID) {
        items.removeAll { $0.layoutID == layoutID }
        byLayoutID.removeValue(forKey: layoutID)
    }

    /// 从详情页返回后撤下已失效的项（被删或不再匹配查询）。
    /// 存活性必须显式判断：已 delete + save 的 @Model 仍留在内存数组里，
    /// 只查 `matches` 会把它当成有效项继续展示。
    func removeStale() {
        let valid = items.filter { Self.isAlive($0) && query.matches($0) }
        guard valid.count != items.count else { return }
        let removed = Set(items.map(\.layoutID)).subtracting(valid.map(\.layoutID))
        items = valid
        for id in removed { byLayoutID.removeValue(forKey: id) }
    }

    /// 实体是否仍挂在某个上下文里；删除并保存后 `modelContext` 变 nil。
    private static func isAlive(_ item: CoffeeItem) -> Bool {
        switch item {
        case .bean(let bean): return bean.modelContext != nil
        case .coffeeLog(let log): return log.modelContext != nil
        }
    }

    private static func typeRank(_ item: CoffeeItem) -> Int {
        switch item {
        case .bean: return 1
        case .coffeeLog: return 0
        }
    }
}
