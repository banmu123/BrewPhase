import SwiftData
import XCTest
@testable import BrewPhase

/// 品饮记录的删除能力与图片链路：
/// 来源判定（Desktop 只读）、删除后出站墓碑信号、图片文件生命周期、
/// 无图时退回占位而不是破图。
@MainActor
final class CoffeeLogDeleteTests: XCTestCase {

    private var defaults: UserDefaults!
    private var suiteName = ""
    private var store: InMemoryCredentialStore!
    private var container: ModelContainer!
    private var context: ModelContext!

    override func setUpWithError() throws {
        suiteName = "CoffeeLogDeleteTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
        store = InMemoryCredentialStore()
        container = try ModelContainer(
            for: BrewPhaseSchema.schema,
            configurations: [ModelConfiguration(schema: BrewPhaseSchema.schema, isStoredInMemoryOnly: true)]
        )
        context = container.mainContext
    }

    override func tearDown() {
        if let defaults { defaults.removePersistentDomain(forName: suiteName) }
        defaults = nil
        store = nil
        context = nil
        container = nil
    }

    private func seedPaired(deviceId: String = "device-1") {
        store.set("192.168.1.24", forKey: "desktop.host")
        store.set("47821", forKey: "desktop.port")
        store.set("token-abc", forKey: "desktop.token")
        store.set(deviceId, forKey: "desktop.deviceId")
        store.set("Studio Mac", forKey: "desktop.deviceName")
        store.set("fingerprint-hex", forKey: "desktop.certFingerprint")
    }

    private func manager() -> SyncManager {
        SyncManager(defaults: defaults, credentials: store)
    }

    private func makeImage() -> UIImage {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 16))
        return renderer.image { ctx in
            UIColor.brown.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 24, height: 16))
        }
    }

    // MARK: - 来源判定

    func testUnpairedLogIsNotDesktopOwned() {
        // 未配对：即使 defaults 里残留别的设备的入站状态，也不能当成只读。
        var state = CoffeeLogInboundState.empty(desktopDeviceId: "device-1")
        let id = UUID()
        state.desktopOwnedIDs = [id.uuidString]
        CoffeeLogInboundStore.save(state, defaults: defaults)

        XCTAssertFalse(manager().isDesktopOwned(id))
        XCTAssertTrue(manager().desktopOwnedCoffeeLogIDs().isEmpty)
    }

    func testDesktopOwnedIDsComeFromInboundState() {
        seedPaired()
        let id = UUID()
        var state = CoffeeLogInboundState.empty(desktopDeviceId: "device-1")
        state.desktopOwnedIDs = [id.uuidString]
        CoffeeLogInboundStore.save(state, defaults: defaults)

        let manager = manager()
        XCTAssertTrue(manager.isDesktopOwned(id))
        XCTAssertEqual(manager.desktopOwnedCoffeeLogIDs(), [id.uuidString])
        // 别的记录不受影响。
        XCTAssertFalse(manager.isDesktopOwned(UUID()))
    }

    func testInboundStateFromAnotherDesktopIsIgnored() {
        seedPaired(deviceId: "device-2")
        let id = UUID()
        var state = CoffeeLogInboundState.empty(desktopDeviceId: "device-1")
        state.desktopOwnedIDs = [id.uuidString]
        CoffeeLogInboundStore.save(state, defaults: defaults)

        // 换了台 Mac：旧入站状态失效，记录按「本机」处理（可删）。
        XCTAssertFalse(manager().isDesktopOwned(id))
    }

    // MARK: - 删除后的出站信号

    func testDeletingLocalLogRemovesItFromCurrentIDs() throws {
        let log = CoffeeLog(name: "埃塞俄比亚手冲")
        context.insert(log)
        try context.save()
        let id = log.id.uuidString

        var builder = SyncSnapshotBuilder(context: context)
        let before = try XCTUnwrap(builder.coffeeLogBatches().first)
        XCTAssertTrue(before.currentIDs.contains(id))
        XCTAssertTrue(before.upserts.contains { $0.id == id })

        context.delete(log)
        try context.save()

        builder = SyncSnapshotBuilder(context: context)
        let after = try XCTUnwrap(builder.coffeeLogBatches().first)
        // 缺失即「本地已删除」：SyncManager 会据此生成带基线指纹的墓碑。
        XCTAssertFalse(after.currentIDs.contains(id))
        XCTAssertFalse(after.upserts.contains { $0.id == id })
    }

    func testDesktopOwnedLogStaysInCurrentIDsAndNeverUpserts() throws {
        let log = CoffeeLog(name: "Mac 上记的那杯")
        context.insert(log)
        try context.save()
        let id = log.id.uuidString

        var builder = SyncSnapshotBuilder(context: context)
        builder.excludedCoffeeLogIDs = [id]
        let batch = try XCTUnwrap(builder.coffeeLogBatches().first)

        // 不出站…
        XCTAssertFalse(batch.upserts.contains { $0.id == id })
        // …但必须留在 currentIDs：否则会被误判成「本地已删除」而回推墓碑。
        XCTAssertTrue(batch.currentIDs.contains(id))
    }

    func testDeletingOneLogLeavesOtherRecordsAlone() throws {
        let keep = CoffeeLog(name: "留下的一杯")
        let drop = CoffeeLog(name: "要删的一杯")
        context.insert(keep)
        context.insert(drop)
        try context.save()

        context.delete(drop)
        try context.save()

        let builder = SyncSnapshotBuilder(context: context)
        let batch = try XCTUnwrap(builder.coffeeLogBatches().first)
        XCTAssertTrue(batch.currentIDs.contains(keep.id.uuidString))
        XCTAssertFalse(batch.currentIDs.contains(drop.id.uuidString))
        XCTAssertEqual(try context.fetchCount(FetchDescriptor<CoffeeLog>()), 1)
    }

    // MARK: - 图片

    func testDeletingLogRemovesItsImageFile() throws {
        let name = try ImageStore.shared.save(makeImage())
        let displayURL = ImageStore.shared.url(for: name)
        XCTAssertTrue(FileManager.default.fileExists(atPath: displayURL.path))

        let log = CoffeeLog(name: "带图的一杯", imagePath: name)
        context.insert(log)
        try context.save()

        // 与构建删除路径一致的顺序：先删库（save 成功），再删文件。
        let imagePath = log.imagePath
        context.delete(log)
        try context.save()
        ImageStore.shared.delete(imagePath)

        XCTAssertFalse(FileManager.default.fileExists(atPath: displayURL.path))
        XCTAssertNil(ImageStore.shared.image(named: name))
        XCTAssertNil(ImageStore.shared.imageDimensions(named: name))
    }

    func testMissingImageFallsBackToPlaceholderInsteadOfBrokenImage() {
        // 详情页与卡片的判断依据：拿不到 UIImage 就走占位分支。
        XCTAssertNil(ImageStore.shared.image(named: nil))
        XCTAssertNil(ImageStore.shared.image(named: ""))
        XCTAssertNil(ImageStore.shared.image(named: "not-there-\(UUID().uuidString).jpg"))
        XCTAssertNil(ImageStore.shared.imageDimensions(named: "not-there.jpg"))
    }

    func testSavedImageIsReadableWithAspectRatio() throws {
        let name = try ImageStore.shared.save(makeImage())
        defer { ImageStore.shared.delete(name) }

        XCTAssertNotNil(ImageStore.shared.image(named: name, thumbnail: false))
        let dimensions = try XCTUnwrap(ImageStore.shared.imageDimensions(named: name))
        // 24×16 → 1.5，详情页按这个比例预留高度。
        XCTAssertEqual(dimensions.aspectRatio ?? 0, 1.5, accuracy: 0.001)
    }
}
