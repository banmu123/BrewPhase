import SwiftData
import XCTest
@testable import BrewPhase

/// 咖啡页「最近品饮」展示规则：纯函数覆盖 beans 为空 / 空态 / 最近两条 / 详情字段。
/// 与 BeanDeckTests 同一哲学——视图只把这些判断变成布局，测试守住判断本身。
@MainActor
final class CoffeeLogPresentationTests: XCTestCase {

    private func makeLog(name: String, place: String = "") throws -> (ModelContainer, CoffeeLog) {
        let schema = BrewPhaseSchema.schema
        let container = try ModelContainer(
            for: schema,
            configurations: [ModelConfiguration(schema: schema, isStoredInMemoryOnly: true)]
        )
        let log = CoffeeLog(name: name, placeName: place)
        container.mainContext.insert(log)
        try container.mainContext.save()
        return (container, log)
    }

    func testRecentSectionShowsEvenWhenBeansAreEmpty() {
        XCTAssertTrue(
            CoffeeLogPresentation.showsRecentSection(beanCount: 0, logCount: 1),
            "beans 为空时也必须显示品饮区块，否则桌面同步来的记录被隐藏"
        )
        XCTAssertTrue(CoffeeLogPresentation.showsRecentSection(beanCount: 0, logCount: 0),
                      "空态提示同样要显示，让用户知道这个入口存在")
    }

    func testEmptyStateHasNoRecentRows() {
        XCTAssertTrue(CoffeeLogPresentation.recent([]).isEmpty)
    }

    func testRecentShowsAtMostTwoNewest() throws {
        let (container, newest) = try makeLog(name: "最新")
        defer { _ = container }
        let context = container.mainContext
        let first = CoffeeLog(name: "较早")
        let second = CoffeeLog(name: "更早")
        let third = CoffeeLog(name: "最早")
        context.insert(first); context.insert(second); context.insert(third)
        try context.save()
        let logs = [newest, first, second, third]
        let recent = CoffeeLogPresentation.recent(logs)
        XCTAssertEqual(recent.count, CoffeeLogPresentation.recentLimit)
        XCTAssertEqual(recent.first?.name, "最新")
    }

    func testDetailFieldsSurviveRoundTrip() throws {
        let (container, log) = try makeLog(name: "埃塞俄比亚手冲", place: "某咖啡馆")
        defer { _ = container }
        log.drinkType = .pourOver
        log.flavorNotes = "柑橘、花香"
        log.notes = "口感干净"
        try container.mainContext.save()
        XCTAssertEqual(log.name, "埃塞俄比亚手冲")
        XCTAssertEqual(log.drinkType?.rawValue, "pourOver")
        XCTAssertEqual(log.placeName, "某咖啡馆")
        XCTAssertEqual(log.flavorNotes, "柑橘、花香")
        XCTAssertEqual(log.notes, "口感干净")
        XCTAssertTrue(CoffeeLogPresentation.showsPlace(log.placeName))
    }

    func testBlankPlaceIsNotShown() {
        XCTAssertFalse(CoffeeLogPresentation.showsPlace("   "))
        XCTAssertFalse(CoffeeLogPresentation.showsPlace(""))
    }

    func testLocalizationKeysExistInBothLanguages() throws {
        let keys = ["最近品饮", "品饮记录", "还没有品饮记录",
                    "在 Mac 上记下的一杯咖啡，同步后会在这里出现。", "地点", "笔记"]
        // 测试宿主 bundle 不含主 App 的 lproj；直接从源码树读（此测试只在仓库内跑）。
        let projectRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()   // BrewPhaseTests/
            .deletingLastPathComponent()   // 仓库根
        for bundleName in ["en", "zh-Hans"] {
            let file = projectRoot
                .appendingPathComponent("BrewPhase")
                .appendingPathComponent("\(bundleName).lproj")
                .appendingPathComponent("Localizable.strings")
            guard let dict = NSDictionary(contentsOfFile: file.path) as? [String: String] else {
                XCTFail("缺少 \(bundleName) 本地化文件：\(file.path)")
                continue
            }
            for key in keys {
                XCTAssertNotNil(dict[key], "\(bundleName) 缺少键：\(key)")
            }
        }
    }
}
