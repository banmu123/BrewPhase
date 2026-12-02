import SwiftData
import XCTest
@testable import BrewPhase

/// Coffee 数据展示层：两类实体的筛选、搜索、混合排序与去重。
/// 全部离屏验证（内存容器），不依赖界面。
@MainActor
final class CoffeeDataSourceTests: XCTestCase {

    private var container: ModelContainer!
    private var context: ModelContext!

    override func setUpWithError() throws {
        container = try ModelContainer(
            for: BrewPhaseSchema.schema,
            configurations: [ModelConfiguration(schema: BrewPhaseSchema.schema, isStoredInMemoryOnly: true)]
        )
        context = container.mainContext
    }

    override func tearDown() {
        context = nil
        container = nil
    }

    // MARK: - Fixtures

    @discardableResult
    private func bean(
        _ name: String,
        roaster: String = "",
        origin: String = "",
        process: String = "",
        notes: String = "",
        createdAt: Date = Date()
    ) throws -> Bean {
        let value = Bean(name: name, roaster: roaster, origin: origin, process: process, notes: notes)
        value.createdAt = createdAt
        context.insert(value)
        try context.save()
        return value
    }

    @discardableResult
    private func log(
        _ name: String,
        drinkType: CoffeeDrinkType? = .pourOver,
        place: String = "",
        flavor: String = "",
        notes: String = "",
        tastedAt: Date = Date()
    ) throws -> CoffeeLog {
        let value = CoffeeLog(
            name: name, drinkType: drinkType, placeName: place,
            tastedAt: tastedAt, flavorNotes: flavor, notes: notes
        )
        context.insert(value)
        try context.save()
        return value
    }

    private func reload(_ query: CoffeeQuery = CoffeeQuery()) {
        let beans = (try? context.fetch(FetchDescriptor<Bean>())) ?? []
        let logs = (try? context.fetch(FetchDescriptor<CoffeeLog>())) ?? []
        dataSource.reload(beans: beans, logs: logs, query: query)
    }

    private var dataSource = CoffeeDataSource()

    // MARK: - 筛选

    func testAllShowsBothKinds() throws {
        try bean("耶加雪菲")
        try log("街角拿铁")
        reload()
        XCTAssertEqual(dataSource.items.count, 2)
        XCTAssertTrue(dataSource.items.contains { if case .bean = $0 { return true }; return false })
        XCTAssertTrue(dataSource.items.contains { if case .coffeeLog = $0 { return true }; return false })
    }

    func testBeansFilterExcludesLogs() throws {
        try bean("耶加雪菲")
        try log("街角拿铁")
        reload(CoffeeQuery(filter: .beans))
        XCTAssertEqual(dataSource.items.count, 1)
        XCTAssertTrue(dataSource.items.allSatisfy { if case .bean = $0 { return true }; return false })
    }

    func testCoffeeLogsFilterExcludesBeans() throws {
        try bean("耶加雪菲")
        try log("街角拿铁")
        reload(CoffeeQuery(filter: .coffeeLogs))
        XCTAssertEqual(dataSource.items.count, 1)
        XCTAssertTrue(dataSource.items.allSatisfy { if case .coffeeLog = $0 { return true }; return false })
    }

    // MARK: - 搜索

    func testSearchMatchesBeanFields() throws {
        try bean("耶加雪菲", roaster: "北欧烘焙", origin: "埃塞俄比亚", process: "水洗", notes: "花香")
        for keyword in ["耶加", "北欧", "埃塞", "水洗", "花香"] {
            reload(CoffeeQuery(searchText: keyword))
            XCTAssertEqual(dataSource.items.count, 1, "豆子字段应命中：\(keyword)")
        }
    }

    func testSearchMatchesLogFields() throws {
        try log("街角拿铁", drinkType: .latte, place: "武康路", flavor: "坚果焦糖", notes: "下午很安静")
        for keyword in ["街角", "拿铁", "武康", "坚果", "安静"] {
            reload(CoffeeQuery(searchText: keyword))
            XCTAssertEqual(dataSource.items.count, 1, "品饮字段应命中：\(keyword)")
        }
    }

    func testSearchIsTrimmedAndCaseInsensitive() throws {
        try bean("Ethiopia Yirgacheffe")
        reload(CoffeeQuery(searchText: "  ethiopia  "))
        XCTAssertEqual(dataSource.items.count, 1)
        reload(CoffeeQuery(searchText: "   "))
        XCTAssertEqual(dataSource.items.count, 1, "空白关键词不启用搜索")
    }

    func testSearchFindsBothEntityTypes() throws {
        try bean("花魁", notes: "草莓")
        try log("草莓拿铁", flavor: "草莓")
        reload(CoffeeQuery(searchText: "草莓"))
        XCTAssertEqual(dataSource.items.count, 2)
    }

    // MARK: - 排序与身份

    func testMixedSortIsNewestFirst() throws {
        let old = Date(timeIntervalSince1970: 1_700_000_000)
        let mid = Date(timeIntervalSince1970: 1_700_100_000)
        let new = Date(timeIntervalSince1970: 1_700_200_000)
        try bean("旧豆", createdAt: old)
        try log("中间那杯", tastedAt: mid)
        try bean("新豆", createdAt: new)

        reload()
        XCTAssertEqual(dataSource.items.map(\.sortDate), [new, mid, old])
    }

    func testTieIsStableById() throws {
        let same = Date(timeIntervalSince1970: 1_700_000_000)
        try bean("A", createdAt: same)
        try log("B", tastedAt: same)
        reload()
        let first = dataSource.items.map(\.layoutID)
        reload()
        let second = dataSource.items.map(\.layoutID)
        XCTAssertEqual(first, second, "同一时刻必须有稳定的第二排序")
    }

    func testLayoutIDResolvesToTypedItem() throws {
        let beanValue = try bean("耶加雪菲")
        let logValue = try log("拿铁")
        reload()
        guard case .bean(let resolved) = dataSource.item(with: beanValue.id) else {
            return XCTFail("Bean 的布局身份必须解析成 bean，而不是按 UUID 猜")
        }
        XCTAssertEqual(resolved.id, beanValue.id)
        guard case .coffeeLog(let resolvedLog) = dataSource.item(with: logValue.id) else {
            return XCTFail("CoffeeLog 的布局身份必须解析成 coffeeLog")
        }
        XCTAssertEqual(resolvedLog.id, logValue.id)
    }

    // MARK: - 插入与去重

    func testInsertNewestGoesToTopAndDoesNotDuplicate() throws {
        try log("旧的", tastedAt: Date(timeIntervalSince1970: 1_700_000_000))
        reload()
        let fresh = try log("新的", tastedAt: Date(timeIntervalSince1970: 1_700_500_000))
        XCTAssertTrue(dataSource.insertNewest(fresh))
        XCTAssertEqual(dataSource.items.count, 2)
        XCTAssertEqual(dataSource.items.first?.layoutID, fresh.id)
        XCTAssertFalse(dataSource.insertNewest(fresh), "同一条不得重复插入")
        XCTAssertEqual(dataSource.items.count, 2)
    }

    func testInsertIgnoresLogThatDoesNotMatchBeanFilter() throws {
        try bean("耶加雪菲")
        reload(CoffeeQuery(filter: .beans))
        let fresh = try log("拿铁")
        XCTAssertFalse(dataSource.insertNewest(fresh), "咖啡豆筛选下不应插入品饮记录")
        XCTAssertEqual(dataSource.items.count, 1)
    }

    func testRemoveStaleDropsDeletedItem() throws {
        let value = try log("会被删")
        reload()
        context.delete(value)
        try context.save()
        dataSource.removeStale()
        XCTAssertTrue(dataSource.items.isEmpty)
    }

    // MARK: - 空状态

    func testEmptyBeansWithLogsStillShowsLogs() throws {
        try log("只有品饮记录")
        reload()
        XCTAssertEqual(dataSource.items.count, 1, "beans 为空不能带走品饮记录")
    }
}
