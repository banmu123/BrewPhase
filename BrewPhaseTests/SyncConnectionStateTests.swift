import SwiftData
import XCTest
@testable import BrewPhase

/// 连接状态与解除配对生命周期：
/// 状态来自凭据、解除配对 local-first、远端失败不回滚本地、旧任务不覆盖状态。
@MainActor
final class SyncConnectionStateTests: XCTestCase {

    private var defaults: UserDefaults!
    private var suiteName = ""
    private var store: InMemoryCredentialStore!
    private var container: ModelContainer!

    override func setUpWithError() throws {
        suiteName = "SyncConnectionStateTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
        store = InMemoryCredentialStore()
        container = try ModelContainer(
            for: BrewPhaseSchema.schema,
            configurations: [ModelConfiguration(schema: BrewPhaseSchema.schema, isStoredInMemoryOnly: true)]
        )
    }

    override func tearDown() {
        if let defaults { defaults.removePersistentDomain(forName: suiteName) }
        defaults = nil
        store = nil
        container = nil
    }

    private func seedPaired(deviceName: String = "Studio Mac") {
        store.set("192.168.1.24", forKey: "desktop.host")
        store.set("47821", forKey: "desktop.port")
        store.set("token-abc", forKey: "desktop.token")
        store.set("device-1", forKey: "desktop.deviceId")
        store.set(deviceName, forKey: "desktop.deviceName")
        store.set("fingerprint-hex", forKey: "desktop.certFingerprint")
    }

    private func manager() -> SyncManager {
        SyncManager(defaults: defaults, credentials: store)
    }

    // MARK: - 状态来源

    func testMissingCredentialsMeansUnpaired() {
        XCTAssertEqual(manager().connection, .unpaired)
        // 缺 token 也不算配对成功。
        store.set("192.168.1.24", forKey: "desktop.host")
        store.set("47821", forKey: "desktop.port")
        XCTAssertEqual(manager().connection, .unpaired)
    }

    func testConnectionIsDerivedFromCredentials() {
        seedPaired()
        let connection = manager().connection
        XCTAssertEqual(connection, .paired(PairedDesktop(
            host: "192.168.1.24", port: 47821,
            deviceId: "device-1", deviceName: "Studio Mac"
        )))
        XCTAssertEqual(connection.desktop?.endpoint, "192.168.1.24:47821")
        XCTAssertTrue(connection.isPaired)
    }

    func testRefreshPicksUpExternalCredentialChanges() {
        let sync = manager()
        XCTAssertEqual(sync.connection, .unpaired)
        seedPaired()
        sync.refreshConnectionState()
        XCTAssertTrue(sync.connection.isPaired)
    }

    // MARK: - 解除配对 local-first

    func testLocalCredentialsClearBeforeRemoteFinishes() async {
        seedPaired()
        let sync = manager()
        var release: CheckedContinuation<Void, Never>?
        sync.remoteUnpairHook = { _, _ in
            await withCheckedContinuation { release = $0 }
            return []
        }

        let task = Task { await sync.unpair(wipeRemote: false) }
        // 等远端步骤真正挂起（说明本地清理已经完成）。
        var spins = 0
        while release == nil, spins < 10_000 {
            spins += 1
            await Task.yield()
        }
        XCTAssertNotNil(release, "远端步骤应已开始")

        // 远端还挂着，本地必须已经断开。
        XCTAssertEqual(sync.connection, .unpaired)
        XCTAssertTrue(store.values.isEmpty, "本地凭据必须立即清理")
        XCTAssertNil(sync.pairedDevice())

        release?.resume()
        _ = await task.value
    }

    func testRemoteFailureKeepsLocalUnpairedAndReportsNote() async {
        seedPaired()
        let sync = manager()
        sync.remoteUnpairHook = { _, _ in
            [L("本机已解除配对，但 Mac 上可能仍保留这台设备的授权：timeout。")]
        }
        let outcome = await sync.unpair(wipeRemote: false)
        XCTAssertEqual(sync.connection, .unpaired)
        XCTAssertTrue(store.values.isEmpty)
        guard case .incomplete(let notes) = outcome else {
            return XCTFail("远端失败必须如实返回 notes")
        }
        XCTAssertEqual(notes.count, 1)
    }

    func testWipeFailureStillReturnsNotesAndLocalStaysUnpaired() async {
        seedPaired()
        let sync = manager()
        // 模拟 wipe 失败但 revoke 仍被尝试：hook 只汇报 wipe 的失败。
        sync.remoteUnpairHook = { _, wipe in
            XCTAssertTrue(wipe)
            return [L("Mac 上的同步内容没能清空：timeout")]
        }
        let outcome = await sync.unpair(wipeRemote: true)
        XCTAssertEqual(sync.connection, .unpaired)
        guard case .incomplete = outcome else { return XCTFail("应返回不完整结果") }
    }

    func testUnpairDoesNotDeleteLocalCoffeeData() async throws {
        seedPaired()
        let context = container.mainContext
        context.insert(CoffeeLog(name: "不应被删掉"))
        try context.save()

        let sync = manager()
        sync.remoteUnpairHook = { _, _ in [] }
        _ = await sync.unpair(wipeRemote: false)

        let logs = try context.fetch(FetchDescriptor<CoffeeLog>())
        XCTAssertEqual(logs.count, 1, "解除配对只清凭据，不动本地咖啡数据")
    }

    func testInboundAndBaselineClearedOnUnpair() async {
        seedPaired()
        defaults.set(["coffeeLog": ["id-1": "fp"]], forKey: "sync.baseline.v1")
        defaults.set(Date(), forKey: "sync.lastSyncAt")
        var inbound = CoffeeLogInboundState.empty(desktopDeviceId: "device-1")
        inbound.cursor = 42
        CoffeeLogInboundStore.save(inbound, defaults: defaults)

        let sync = manager()
        sync.remoteUnpairHook = { _, _ in [] }
        _ = await sync.unpair(wipeRemote: false)

        // baseline 以「空字典」表达清空（与实现一致），不是移除键。
        XCTAssertEqual(defaults.dictionary(forKey: "sync.baseline.v1")?.isEmpty, true)
        XCTAssertNil(defaults.object(forKey: "sync.lastSyncAt"))
        XCTAssertEqual(
            CoffeeLogInboundStore.load(defaults: defaults, desktopDeviceId: "device-1").cursor, 0
        )
    }

    // MARK: - 旧任务与再次配对

    func testSyncAfterUnpairDoesNotFlipStateBack() async {
        seedPaired()
        let sync = manager()
        sync.remoteUnpairHook = { _, _ in [] }
        _ = await sync.unpair(wipeRemote: false)

        await sync.syncNow(context: container.mainContext)
        XCTAssertEqual(sync.connection, .unpaired)
        XCTAssertEqual(sync.phase, .idle, "未配对时不得显示同步失败/完成")
    }

    func testRepairRestoresPairedState() {
        let sync = manager()
        XCTAssertEqual(sync.connection, .unpaired)
        seedPaired(deviceName: "Second Mac")
        sync.refreshConnectionState()
        XCTAssertEqual(sync.connection.desktop?.deviceName, "Second Mac")
    }

    // MARK: - 诊断

    func testNoReachableDesktopDescriptionListsEveryHost() {
        let attempts = [
            PairingHostAttempt(host: "192.168.1.10", port: 47821,
                               outcome: L("连接超时"), elapsedMs: 2500, selected: false),
            PairingHostAttempt(host: "10.0.0.5", port: 47821,
                               outcome: L("TLS 证书指纹校验未通过"), elapsedMs: 120, selected: false)
        ]
        let message = SyncError.noReachableDesktop(attempts).errorDescription ?? ""
        XCTAssertTrue(message.contains("192.168.1.10:47821"))
        XCTAssertTrue(message.contains("10.0.0.5:47821"))
        XCTAssertTrue(message.contains("2500 ms"))
    }

    func testConnectionErrorMapping() {
        XCTAssertEqual(
            SyncManager.describeConnectionError(URLError(.timedOut)), L("连接超时")
        )
        XCTAssertEqual(
            SyncManager.describeConnectionError(URLError(.cannotConnectToHost)),
            L("端口无法连接（服务未运行或被防火墙拦截）")
        )
        XCTAssertEqual(
            SyncManager.describeConnectionError(URLError(.serverCertificateUntrusted)),
            L("TLS 证书指纹校验未通过")
        )
    }
}
