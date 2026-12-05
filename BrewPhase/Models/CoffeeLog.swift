import Foundation
import SwiftData

/// 一条独立的「品饮记录」：在咖啡厅（或任何地方）喝到的一杯。
///
/// 与 `Bean` / `Brew` / `Tasting` **没有关系**：不挂豆子、不扣库存、不参与
/// 阶段计算。删除豆子或冲煮不会影响它；它也不出现在风味时间线上。
///
/// 字段名与桌面端 `coffeeLogSchema` 以及同步 payload 镜像（见
/// `SyncSnapshotBuilder.coffeeLogBatches`）。
///
/// iOS 侧现在有完整的展示与新增入口：Coffee 页的瀑布流卡片、只读详情
/// （`CoffeeLogDetailView`）与新增表单（`CoffeeLogEditorView`）。
/// 来源区分仍然重要：Desktop 拉取的记录由 `CoffeeLogInboundState.desktopOwnedIDs`
/// 标记、不参与出站回推；iOS 本地新建的记录走原有 iOS → Desktop 同步。
/// 详情与列表不改内容——只读保护由来源标记与入站状态共同保证。
@Model
final class CoffeeLog {

    var id: UUID = UUID()
    var name: String = ""
    /// 稳定英文键（`CoffeeDrinkType.rawValue`），空串 = 未填。
    var drinkTypeRaw: String = ""
    var placeName: String = ""
    var tastedAt: Date = Date()
    var flavorNotes: String = ""
    var notes: String = ""
    var imagePath: String?
    var createdAt: Date = Date()
    var updatedAt: Date = Date()

    init(
        name: String = "",
        drinkType: CoffeeDrinkType? = nil,
        placeName: String = "",
        tastedAt: Date = Date(),
        flavorNotes: String = "",
        notes: String = "",
        imagePath: String? = nil
    ) {
        self.id = UUID()
        self.name = name
        self.drinkTypeRaw = drinkType?.rawValue ?? ""
        self.placeName = placeName
        self.tastedAt = tastedAt
        self.flavorNotes = flavorNotes
        self.notes = notes
        self.imagePath = imagePath
        let now = Date()
        self.createdAt = now
        self.updatedAt = now
    }

    var drinkType: CoffeeDrinkType? {
        get { CoffeeDrinkType(rawValue: drinkTypeRaw) }
        set { drinkTypeRaw = newValue?.rawValue ?? "" }
    }
}

/// 饮品类型：原始值与桌面端 `COFFEE_DRINK_TYPES` 完全一致。
enum CoffeeDrinkType: String, Codable, CaseIterable, Sendable {
    case pourOver
    case americano
    case latte
    case cappuccino
    case coldBrew
    case other

    var label: String {
        switch self {
        case .pourOver: return L("手冲")
        case .americano: return L("美式")
        case .latte: return L("拿铁")
        case .cappuccino: return L("卡布奇诺")
        case .coldBrew: return L("冷萃")
        case .other: return L("其他")
        }
    }
}
