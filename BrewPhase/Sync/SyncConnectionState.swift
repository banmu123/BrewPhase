import Foundation

/// 已配对桌面的**非敏感**展示信息。
/// Token 永远不进这里——Keychain 仍是敏感凭据的唯一持久化位置。
struct PairedDesktop: Equatable {
    var host: String
    var port: Int
    var deviceId: String
    var deviceName: String

    var endpoint: String { "\(host):\(port)" }
}

/// 连接的显式可观察状态。
///
/// 以前 UI 直接读 Keychain，而 Keychain 变化不会触发 SwiftUI 刷新——解除配对
/// 后要再点一次页面才「变回来」。现在所有界面只认这一个状态源。
enum SyncConnectionState: Equatable {
    case unpaired
    case pairing
    case paired(PairedDesktop)
    case unpairing

    var isPaired: Bool {
        if case .paired = self { return true }
        return false
    }

    var desktop: PairedDesktop? {
        if case .paired(let desktop) = self { return desktop }
        return nil
    }
}

/// 凭据读写抽象：生产用 Keychain，测试用内存实现（模拟器上未签名包
/// `SecItemAdd` 会因缺 entitlement 失败，无法直接测 Keychain 路径）。
protocol SyncCredentialStore: AnyObject {
    func string(forKey key: String) -> String?
    @discardableResult func set(_ value: String?, forKey key: String) -> Bool
}

final class KeychainCredentialStore: SyncCredentialStore {
    func string(forKey key: String) -> String? { SyncKeychain.string(forKey: key) }
    @discardableResult func set(_ value: String?, forKey key: String) -> Bool {
        SyncKeychain.set(value, forKey: key)
    }
}

final class InMemoryCredentialStore: SyncCredentialStore {
    private(set) var values: [String: String] = [:]
    init(_ initial: [String: String] = [:]) { values = initial }
    func string(forKey key: String) -> String? { values[key] }
    @discardableResult func set(_ value: String?, forKey key: String) -> Bool {
        if let value { values[key] = value } else { values.removeValue(forKey: key) }
        return true
    }
}

/// 单个候选地址的探测结果。UI 用它解释「为什么连不上」，而不是一句
/// 「无法连接桌面端」。
struct PairingHostAttempt: Identifiable, Equatable {
    let host: String
    let port: Int
    /// 已本地化的结果描述（可用 / 超时 / 指纹不匹配 / 版本不兼容…）。
    var outcome: String
    var elapsedMs: Int
    var selected: Bool

    var id: String { "\(host):\(port)" }
    var endpoint: String { "\(host):\(port)" }
}
