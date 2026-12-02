import Foundation
import SwiftData

/**
 * CoffeeLog 入站状态（Desktop → iOS 专用，**不能复用** `sync.baseline.v1`）。
 *
 * 出站基线记的是「iOS 本地内容推给桌面端后桌端确认的指纹」；入站状态记的是
 * 「桌面端本地内容拉到 iOS 后 iOS 确认的指纹 + 游标 + 来源标记」。两者用途
 * 完全相反，混用会让一条记录被当成「两端都改过」的假冲突。
 */
struct CoffeeLogInboundState: Codable {
    var desktopDeviceId: String
    /// Desktop 全局 change_log.seq 游标。
    var cursor: Int64
    /// entityId → 上次成功拉取（并已落库）的远端指纹。删除保护的依据。
    var remoteFingerprints: [String: String]
    /// 从 Desktop 拉取的记录 ID：出站快照必须排除它们，防止回环。
    var desktopOwnedIDs: [String]
    /// 有冲突、等待用户处理的 ID（当前版本只持久化与计数，不提供裁决 UI）。
    var pendingConflictIDs: [String]

    static func empty(desktopDeviceId: String) -> CoffeeLogInboundState {
        CoffeeLogInboundState(
            desktopDeviceId: desktopDeviceId,
            cursor: 0,
            remoteFingerprints: [:],
            desktopOwnedIDs: [],
            pendingConflictIDs: []
        )
    }
}

/// UserDefaults 存储：与 Keychain 凭据一起在配对 / 解除配对时清理。
enum CoffeeLogInboundStore {
    private static let key = "sync.coffeeLog.inbound.v1"

    static func load(defaults: UserDefaults = .standard, desktopDeviceId: String) -> CoffeeLogInboundState {
        guard let data = defaults.data(forKey: key),
              let state = try? JSONDecoder().decode(CoffeeLogInboundState.self, from: data),
              state.desktopDeviceId == desktopDeviceId else {
            // 换了一台 Desktop（deviceId 变化）或首次同步：重新初始化入站状态。
            return .empty(desktopDeviceId: desktopDeviceId)
        }
        return state
    }

    static func save(_ state: CoffeeLogInboundState, defaults: UserDefaults = .standard) {
        guard let data = try? JSONEncoder().encode(state) else { return }
        defaults.set(data, forKey: key)
    }

    static func clear(defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: key)
    }
}

/// CoffeeLog 入站应用器：把桌面端投影后的变更合并进 SwiftData。
///
/// 不把网络 JSON 直接写进模型：指纹按同一投影（imagePath = nil）重算，
/// 四态分支在这里集中，View / SyncManager 只消费结果。
@MainActor
struct CoffeeLogIngest {
    struct IngestResult {
        var applied = 0
        var deleted = 0
        var skipped = 0
        var conflicts = 0
        var failures: [String] = []
    }

    /// 与 SyncSnapshotBuilder.coffeeLogBatches 同字段序；imagePath 入站恒为 nil，
    /// 因此本地指纹与桌面端投影指纹逐字节一致。
    static func fingerprint(
        name: String,
        drinkType: String,
        placeName: String,
        tastedAt: Date,
        flavorNotes: String,
        notes: String,
        imagePath: String?
    ) -> String {
        SyncFingerprint.of(SyncFingerprint.canonical([
            name, drinkType, placeName, epochMillis(tastedAt), flavorNotes, notes, imagePath
        ]))
    }

    static func fingerprint(of log: CoffeeLog) -> String {
        fingerprint(
            name: log.name,
            drinkType: log.drinkTypeRaw,
            placeName: log.placeName,
            tastedAt: log.tastedAt,
            flavorNotes: log.flavorNotes,
            notes: log.notes,
            imagePath: log.imagePath
        )
    }

    private static func date(fromEpochMillis value: Int64) -> Date {
        // 桌面端恒发毫秒；防御秒值（与 epochMillis 的 ×1000 对称）。
        let seconds = value < 100_000_000_000 ? Double(value) : Double(value) / 1000
        return Date(timeIntervalSince1970: seconds)
    }

    /// 应用一页变更。**调用方必须在返回后 `context.save()` 成功再提交 state/cursor。**
    func apply(
        _ changes: [SyncNetworkClient.CoffeeLogPullChange],
        context: ModelContext,
        state: inout CoffeeLogInboundState
    ) -> IngestResult {
        var result = IngestResult()
        let existing = (try? context.fetch(FetchDescriptor<CoffeeLog>())) ?? []
        var byID: [String: CoffeeLog] = [:]
        for log in existing { byID[log.id.uuidString] = log }

        for change in changes {
            guard change.entityType == "coffeeLog" else { continue }
            let id = change.entityId

            if change.operation == "delete" {
                guard let log = byID[id] else {
                    result.skipped += 1
                    state.remoteFingerprints.removeValue(forKey: id)
                    state.desktopOwnedIDs.removeAll { $0 == id }
                    state.pendingConflictIDs.removeAll { $0 == id }
                    continue
                }
                let localFingerprint = Self.fingerprint(of: log)
                let lastRemote = state.remoteFingerprints[id]
                if let lastRemote, localFingerprint == lastRemote {
                    context.delete(log)
                    byID.removeValue(forKey: id)
                    result.deleted += 1
                } else {
                    // 无基线，或 iOS 本地改过：不能盲目删除。
                    if !state.pendingConflictIDs.contains(id) { state.pendingConflictIDs.append(id) }
                    result.conflicts += 1
                }
                state.remoteFingerprints.removeValue(forKey: id)
                state.desktopOwnedIDs.removeAll { $0 == id }
                continue
            }

            guard change.operation == "upsert",
                  let payload = change.payload,
                  let remoteID = UUID(uuidString: payload.id),
                  !payload.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                result.failures.append("\(id): 无效 upsert 载荷")
                continue
            }
            // 投影：无论桌面端本地有没有图片，iOS 都不保存 Desktop 文件路径。
            let projectedImagePath: String? = nil
            let remoteFingerprint = Self.fingerprint(
                name: payload.name,
                drinkType: payload.drinkType,
                placeName: payload.placeName,
                tastedAt: Self.date(fromEpochMillis: payload.tastedAt),
                flavorNotes: payload.flavorNotes,
                notes: payload.notes,
                imagePath: projectedImagePath
            )

            if let log = byID[id] {
                let localFingerprint = Self.fingerprint(of: log)
                if localFingerprint == remoteFingerprint {
                    // 幂等：内容已一致。仍要补上来源标记与基线（例如旧版本创建的同 ID 记录）。
                    if !state.desktopOwnedIDs.contains(id) { state.desktopOwnedIDs.append(id) }
                    state.remoteFingerprints[id] = remoteFingerprint
                    result.skipped += 1
                    continue
                }
                let isDesktopOwned = state.desktopOwnedIDs.contains(id)
                let lastRemote = state.remoteFingerprints[id]
                if isDesktopOwned && lastRemote == localFingerprint {
                    // Desktop 来源且 iOS 未改：应用远端更新。
                    log.name = payload.name
                    log.drinkTypeRaw = payload.drinkType
                    log.placeName = payload.placeName
                    log.tastedAt = Self.date(fromEpochMillis: payload.tastedAt)
                    log.flavorNotes = payload.flavorNotes
                    log.notes = payload.notes
                    log.imagePath = projectedImagePath
                    log.updatedAt = Date()
                    state.remoteFingerprints[id] = remoteFingerprint
                    result.applied += 1
                } else {
                    // iOS 本地创建且未同步过，或 iOS 本地改过：保留本地，记冲突。
                    if !state.pendingConflictIDs.contains(id) { state.pendingConflictIDs.append(id) }
                    result.conflicts += 1
                }
            } else {
                // Desktop 独有记录首次到达：直接插入，不判冲突。
                let log = CoffeeLog(
                    name: payload.name,
                    drinkType: CoffeeDrinkType(rawValue: payload.drinkType),
                    placeName: payload.placeName,
                    tastedAt: Self.date(fromEpochMillis: payload.tastedAt),
                    flavorNotes: payload.flavorNotes,
                    notes: payload.notes,
                    imagePath: projectedImagePath
                )
                log.id = remoteID
                log.createdAt = Self.date(fromEpochMillis: payload.createdAt)
                context.insert(log)
                byID[id] = log
                state.remoteFingerprints[id] = remoteFingerprint
                if !state.desktopOwnedIDs.contains(id) { state.desktopOwnedIDs.append(id) }
                result.applied += 1
            }
        }
        return result
    }
}
