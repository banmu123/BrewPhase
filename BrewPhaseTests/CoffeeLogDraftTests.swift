import SwiftData
import XCTest
@testable import BrewPhase

/// 「记录一杯」的保存规则：必填、trim、可选字段、落库可读。
/// 用 `CoffeeLogDraft`（View 与测试共用的同一套规则），不测私有 UI 方法。
@MainActor
final class CoffeeLogDraftTests: XCTestCase {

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

    func testEmptyNameCannotSave() {
        var draft = CoffeeLogDraft()
        XCTAssertFalse(draft.isValid)
        XCTAssertNil(draft.makeLog())

        draft.name = "   "
        XCTAssertFalse(draft.isValid, "只有空白也不能保存")
        XCTAssertNil(draft.makeLog())
    }

    func testNameIsTrimmed() throws {
        var draft = CoffeeLogDraft()
        draft.name = "  埃塞俄比亚手冲  "
        let log = try XCTUnwrap(draft.makeLog())
        XCTAssertEqual(log.name, "埃塞俄比亚手冲")
    }

    func testAllFieldsSurviveMakeLog() throws {
        var draft = CoffeeLogDraft()
        draft.name = "拿铁"
        draft.drinkType = .latte
        draft.placeName = "  武康路  "
        draft.tastedAt = Date(timeIntervalSince1970: 1_700_000_000)
        draft.flavorNotes = "  坚果、焦糖 "
        draft.notes = "  下午很安静 "
        draft.imagePath = "abc_thumb.jpg"

        let log = try XCTUnwrap(draft.makeLog())
        XCTAssertEqual(log.name, "拿铁")
        XCTAssertEqual(log.drinkTypeRaw, "latte")
        XCTAssertEqual(log.drinkType, .latte)
        XCTAssertEqual(log.placeName, "武康路")
        XCTAssertEqual(log.tastedAt, Date(timeIntervalSince1970: 1_700_000_000))
        XCTAssertEqual(log.flavorNotes, "坚果、焦糖")
        XCTAssertEqual(log.notes, "下午很安静")
        XCTAssertEqual(log.imagePath, "abc_thumb.jpg")
    }

    func testUnsetDrinkTypeIsEmptyString() throws {
        var draft = CoffeeLogDraft()
        draft.name = "随手一杯"
        draft.drinkType = nil
        let log = try XCTUnwrap(draft.makeLog())
        XCTAssertEqual(log.drinkTypeRaw, "")
        XCTAssertNil(log.drinkType)
    }

    func testSavedLogIsReadableFromSwiftData() throws {
        var draft = CoffeeLogDraft()
        draft.name = "可读性检查"
        draft.drinkType = .coldBrew
        let log = try XCTUnwrap(draft.makeLog())
        context.insert(log)
        try context.save()

        let fetched = try context.fetch(FetchDescriptor<CoffeeLog>())
        XCTAssertEqual(fetched.count, 1)
        XCTAssertEqual(fetched.first?.name, "可读性检查")
        XCTAssertEqual(fetched.first?.drinkType, .coldBrew)
        XCTAssertNotNil(fetched.first?.id)
    }

    func testFailedSaveLeavesNoGhostRecord() throws {
        var draft = CoffeeLogDraft()
        draft.name = "幽灵检查"
        let log = try XCTUnwrap(draft.makeLog())
        context.insert(log)
        // 不 save，直接 rollback：模拟保存失败。
        context.rollback()

        let fetched = try context.fetch(FetchDescriptor<CoffeeLog>())
        XCTAssertTrue(fetched.isEmpty, "保存失败不得留下未提交记录")
    }

    func testNewLocalLogEntersOutboundSnapshot() throws {
        var draft = CoffeeLogDraft()
        draft.name = "本地新建会同步"
        let log = try XCTUnwrap(draft.makeLog())
        context.insert(log)
        try context.save()

        // 本地新建不带任何 Desktop 来源标记：出站快照必须包含它。
        let builder = SyncSnapshotBuilder(context: context)
        let batch = try XCTUnwrap(builder.allBatches().first { $0.entityType == "coffeeLog" })
        XCTAssertEqual(batch.upserts.count, 1)
        XCTAssertTrue(batch.currentIDs.contains(log.id.uuidString))
    }

    func testDesktopOwnedLogStaysExcludedFromOutbound() throws {
        var draft = CoffeeLogDraft()
        draft.name = "桌面来的"
        let log = try XCTUnwrap(draft.makeLog())
        context.insert(log)
        try context.save()

        var builder = SyncSnapshotBuilder(context: context)
        builder.excludedCoffeeLogIDs = [log.id.uuidString]
        let batch = try XCTUnwrap(builder.allBatches().first { $0.entityType == "coffeeLog" })
        XCTAssertTrue(batch.upserts.isEmpty, "Desktop 来源不能回推")
        XCTAssertTrue(batch.currentIDs.contains(log.id.uuidString), "仍算本地存在，避免误判删除")
    }
}
