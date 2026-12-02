import SwiftData
import XCTest
@testable import BrewPhase

/**
 * CoffeeLog 入站（Desktop → iOS）语义测试。
 *
 * 覆盖四态 upsert、删除保护、幂等、游标与来源标记、DeviceId 变化重置、
 * 清除入站状态、以及「Desktop 来源记录不回推」的快照边界。
 * 用内存容器，不依赖 Keychain / 真实网络。
 */
@MainActor
final class CoffeeLogInboundTests: XCTestCase {

    private var container: ModelContainer!
    private var context: ModelContext!
    private var defaults: UserDefaults!
    private var suiteName = ""
    private let desktopID = "bp_desk_test_001"
    private let DAY: Int64 = 1_735_689_600_000

    override func setUpWithError() throws {
        container = try ModelContainer(
            for: BrewPhaseSchema.schema,
            configurations: [ModelConfiguration(schema: BrewPhaseSchema.schema, isStoredInMemoryOnly: true)]
        )
        context = container.mainContext
        suiteName = "CoffeeLogInboundTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
    }

    override func tearDown() {
        if let defaults { defaults.removePersistentDomain(forName: suiteName) }
        defaults = nil
        context = nil
        container = nil
    }

    // MARK: - Helpers

    private func makePayload(
        id: String,
        name: String,
        place: String = "",
        flavor: String = "",
        notes: String = "",
        imagePath: String? = nil
    ) -> SyncNetworkClient.CoffeeLogPullPayload {
        SyncNetworkClient.CoffeeLogPullPayload(
            id: id, name: name, drinkType: "pourOver", placeName: place,
            tastedAt: DAY, flavorNotes: flavor, notes: notes,
            imagePath: imagePath, createdAt: DAY
        )
    }

    private func upsert(
        seq: Int64,
        id: String,
        name: String,
        place: String = "",
        imagePath: String? = nil
    ) -> SyncNetworkClient.CoffeeLogPullChange {
        let payload = makePayload(id: id, name: name, place: place, imagePath: imagePath)
        let fp = CoffeeLogIngest.fingerprint(
            name: payload.name, drinkType: payload.drinkType, placeName: payload.placeName,
            tastedAt: Date(timeIntervalSince1970: Double(payload.tastedAt) / 1000),
            flavorNotes: payload.flavorNotes, notes: payload.notes, imagePath: nil
        )
        return SyncNetworkClient.CoffeeLogPullChange(
            seq: seq, entityType: "coffeeLog", entityId: id, operation: "upsert",
            revision: 1, fingerprint: fp, payload: payload
        )
    }

    private func delete(seq: Int64, id: String) -> SyncNetworkClient.CoffeeLogPullChange {
        SyncNetworkClient.CoffeeLogPullChange(
            seq: seq, entityType: "coffeeLog", entityId: id, operation: "delete",
            revision: 2, fingerprint: nil, payload: nil
        )
    }

    private func apply(
        _ changes: [SyncNetworkClient.CoffeeLogPullChange],
        state: inout CoffeeLogInboundState
    ) -> CoffeeLogIngest.IngestResult {
        let result = CoffeeLogIngest().apply(changes, context: context, state: &state)
        try? context.save()
        return result
    }

    private func log(withID id: String) -> CoffeeLog? {
        (try? context.fetch(FetchDescriptor<CoffeeLog>()))?.first { $0.id.uuidString == id }
    }

    // MARK: - 用例

    func testFirstPullInsertsDesktopOnlyRecord() throws {
        let id = UUID().uuidString
        var state = CoffeeLogInboundState.empty(desktopDeviceId: desktopID)
        let result = apply([upsert(seq: 1, id: id, name: "埃塞俄比亚手冲")], state: &state)
        XCTAssertEqual(result.applied, 1)
        XCTAssertNotNil(log(withID: id))
        XCTAssertTrue(state.desktopOwnedIDs.contains(id))
        XCTAssertNotNil(state.remoteFingerprints[id])
        XCTAssertNil(log(withID: id)?.imagePath, "桌面端图片不反向保存")
    }

    func testRepeatedPullIsIdempotent() throws {
        let id = UUID().uuidString
        var state = CoffeeLogInboundState.empty(desktopDeviceId: desktopID)
        let change = upsert(seq: 1, id: id, name: "拿铁")
        _ = apply([change], state: &state)
        let second = apply([change], state: &state)
        XCTAssertEqual(second.skipped, 1)
        XCTAssertEqual((try? context.fetchCount(FetchDescriptor<CoffeeLog>())) ?? 0, 1)
    }

    func testDesktopUpdateAppliesToUnmodifiedRecord() throws {
        let id = UUID().uuidString
        var state = CoffeeLogInboundState.empty(desktopDeviceId: desktopID)
        _ = apply([upsert(seq: 1, id: id, name: "原名")], state: &state)
        let result = apply([upsert(seq: 2, id: id, name: "桌面改名")], state: &state)
        XCTAssertEqual(result.applied, 1)
        XCTAssertEqual(log(withID: id)?.name, "桌面改名")
    }

    func testLocalEditIsNotSilentlyOverwritten() throws {
        let id = UUID().uuidString
        var state = CoffeeLogInboundState.empty(desktopDeviceId: desktopID)
        _ = apply([upsert(seq: 1, id: id, name: "原名")], state: &state)
        log(withID: id)?.name = "iOS 本地改名"
        try context.save()

        let result = apply([upsert(seq: 2, id: id, name: "桌面改名")], state: &state)
        XCTAssertEqual(result.conflicts, 1)
        XCTAssertEqual(log(withID: id)?.name, "iOS 本地改名")
        XCTAssertTrue(state.pendingConflictIDs.contains(id))
    }

    func testDesktopDeleteRemovesUnmodifiedRecord() throws {
        let id = UUID().uuidString
        var state = CoffeeLogInboundState.empty(desktopDeviceId: desktopID)
        _ = apply([upsert(seq: 1, id: id, name: "将被删")], state: &state)
        let result = apply([delete(seq: 2, id: id)], state: &state)
        XCTAssertEqual(result.deleted, 1)
        XCTAssertNil(log(withID: id))
        XCTAssertFalse(state.desktopOwnedIDs.contains(id))
        XCTAssertNil(state.remoteFingerprints[id])
    }

    func testDeleteConflictKeepsLocalRecord() throws {
        let id = UUID().uuidString
        var state = CoffeeLogInboundState.empty(desktopDeviceId: desktopID)
        _ = apply([upsert(seq: 1, id: id, name: "本地要留")], state: &state)
        log(withID: id)?.name = "我改过了"
        try context.save()

        let result = apply([delete(seq: 2, id: id)], state: &state)
        XCTAssertEqual(result.conflicts, 1)
        XCTAssertEqual(log(withID: id)?.name, "我改过了")
    }

    func testDeleteWithoutBaselineDoesNotRemoveLocalRecord() throws {
        let id = UUID().uuidString
        let local = CoffeeLog(name: "本地自建", drinkType: .latte)
        local.id = UUID(uuidString: id)!
        context.insert(local)
        try context.save()

        var state = CoffeeLogInboundState.empty(desktopDeviceId: desktopID)
        let result = apply([delete(seq: 1, id: id)], state: &state)
        XCTAssertEqual(result.conflicts, 1)
        XCTAssertNotNil(log(withID: id))
    }

    func testInboundStateRoundTripAndDesktopIDChangeReset() throws {
        var state = CoffeeLogInboundState.empty(desktopDeviceId: desktopID)
        state.cursor = 42
        CoffeeLogInboundStore.save(state, defaults: defaults)
        let loaded = CoffeeLogInboundStore.load(defaults: defaults, desktopDeviceId: desktopID)
        XCTAssertEqual(loaded.cursor, 42)

        let other = CoffeeLogInboundStore.load(defaults: defaults, desktopDeviceId: "bp_desk_other")
        XCTAssertEqual(other.cursor, 0, "换桌面端应重建入站状态")
        CoffeeLogInboundStore.clear(defaults: defaults)
        XCTAssertEqual(
            CoffeeLogInboundStore.load(defaults: defaults, desktopDeviceId: desktopID).cursor, 0
        )
    }

    func testDesktopOwnedRecordsExcludedFromOutboundSnapshot() throws {
        let id = UUID().uuidString
        var state = CoffeeLogInboundState.empty(desktopDeviceId: desktopID)
        _ = apply([upsert(seq: 1, id: id, name: "桌面来的")], state: &state)

        var builder = SyncSnapshotBuilder(context: context)
        builder.excludedCoffeeLogIDs = Set(state.desktopOwnedIDs)
        let batches = try builder.allBatches()
        let coffeeBatch = batches.first { $0.entityType == "coffeeLog" }
        XCTAssertEqual(coffeeBatch?.upserts.count, 0, "Desktop 来源不应回推")
        XCTAssertTrue(coffeeBatch?.currentIDs.contains(id) == true, "仍算本地存在，避免误判删除")
    }

    func testFingerprintMatchesDesktopGoldenVector() throws {
        // 桌面端 snapshot-importer.ts canonical/fingerprint 的真实输出：
        // canonical(['埃塞俄比亚手冲','pourOver','某咖啡馆',1735689600000,
        //            '柑橘、花香','口感干净',null]) 的 SHA-256。
        // 两端字段序任何一侧漂移，这条测试先红（避免拉取后被误判冲突）。
        let fp = CoffeeLogIngest.fingerprint(
            name: "埃塞俄比亚手冲",
            drinkType: "pourOver",
            placeName: "某咖啡馆",
            tastedAt: Date(timeIntervalSince1970: 1_735_689_600),
            flavorNotes: "柑橘、花香",
            notes: "口感干净",
            imagePath: nil
        )
        XCTAssertEqual(fp, "1cb507f6ad6729c4d7b1adf212e14f83a62087d6e4b9229cad01815e63166e6e")
    }

    func testiOSLocalRecordStillInOutboundSnapshot() throws {
        let local = CoffeeLog(name: "本地创建", drinkType: .latte)
        context.insert(local)
        try context.save()

        let builder = SyncSnapshotBuilder(context: context)
        let coffeeBatch = try builder.allBatches().first { $0.entityType == "coffeeLog" }
        XCTAssertEqual(coffeeBatch?.upserts.count, 1)
        XCTAssertEqual(coffeeBatch?.upserts.first?.payload["name"]?.stringValue, "本地创建")
    }
}

private extension AnyCodableValue {
    var stringValue: String? {
        if case let .string(value) = self { return value }
        return nil
    }
}
