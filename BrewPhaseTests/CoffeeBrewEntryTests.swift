import SwiftData
import XCTest
@testable import BrewPhase

/// 冲煮入口的回归守卫。
///
/// 这组用例不渲染界面（项目没有 UI 测试目标），而是守两件容易在改版中被
/// 误删的事实：
/// 1. Coffee 首页的「最近冲煮 / 全部冲煮 / 记一杯（无豆）」与
///    Bean 详情的「记一杯（带 bean）」入口仍然在源码里；
/// 2. Coffee 数据层只承载 Bean 与 CoffeeLog，Brew 不会被混进来。
/// 这是**源码契约测试**，不是 UI 测试——报告里会如实标注。
@MainActor
final class CoffeeBrewEntryTests: XCTestCase {

    private func source(_ relative: String) throws -> String {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        return try String(contentsOf: root.appendingPathComponent(relative), encoding: .utf8)
    }

    func testCoffeeHomeKeepsBrewEntries() throws {
        let code = try source("BrewPhase/Features/Coffee/CoffeeHomeView.swift")
        XCTAssertTrue(code.contains("最近冲煮"), "Coffee 首页必须保留最近冲煮区域")
        XCTAssertTrue(code.contains("全部冲煮"), "必须有完整冲煮历史入口")
        XCTAssertTrue(code.contains("BrewHistoryView()"), "全部冲煮要进入现有历史页")
        XCTAssertTrue(code.contains("QuickBrewLogView(bean: nil)"), "无豆冲煮入口必须保留")
        XCTAssertTrue(code.contains("记一杯"), "记一杯入口必须保留")
        XCTAssertTrue(code.contains("QuickBrewLogView(bean: bean)"), "带豆冲煮入口必须保留")
    }

    func testBeanDetailKeepsStartBrewing() throws {
        let code = try source("BrewPhase/Features/Bean/BeanDetailView.swift")
        XCTAssertTrue(code.contains("QuickBrewLogView(bean: bean)"), "豆子详情必须能带着当前豆开始冲煮")
        XCTAssertTrue(code.contains("isQuickLogging = true"), "必须保留触发快记的动作")
    }

    func testCoffeeDataSourceOnlyCarriesBeansAndLogs() throws {
        let container = try ModelContainer(
            for: BrewPhaseSchema.schema,
            configurations: [ModelConfiguration(schema: BrewPhaseSchema.schema, isStoredInMemoryOnly: true)]
        )
        let context = container.mainContext
        let bean = Bean(name: "测试豆")
        let log = CoffeeLog(name: "测试品饮")
        context.insert(bean)
        context.insert(log)
        // 一条 Brew 存在，但它不属于 Coffee 内容层的输入。
        context.insert(Brew(date: Date(), method: "V60", bean: bean))
        try context.save()

        let source = CoffeeDataSource()
        source.reload(
            beans: try context.fetch(FetchDescriptor<Bean>()),
            logs: try context.fetch(FetchDescriptor<CoffeeLog>()),
            query: CoffeeQuery()
        )
        XCTAssertEqual(source.items.count, 2, "Brew 不得混入 Coffee 瀑布流")
        for item in source.items {
            switch item {
            case .bean, .coffeeLog: break
            }
        }
    }
}
