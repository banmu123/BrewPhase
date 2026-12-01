import Foundation
import CryptoKit

/// 桌面端同步服务的 HTTPS 客户端（协议 v2）。
///
/// 传输：**TLS + 证书 pinning**。桌面端证书的 SHA-256（hex）在配对时经二维码
/// 交付并存入 Keychain（`desktop.certFingerprint`）；本客户端对每一次连接做
/// 证书 pinning：leaf 证书的 DER 哈希必须与 Keychain 里的指纹一致——不匹配、
/// 或没有指纹配置时**拒绝连接**，不存在明文回退（服务端只监听 TLS）。
///
/// 鉴权仍与桌面端 `auth.ts` 同一套：Bearer token；写请求加
/// `x-bp-timestamp / x-bp-nonce / x-bp-signature`，签名 =
/// `HMAC-SHA256(token, timestamp \n nonce \n sha256(body))`（TLS 之上的
/// 纵深防御：应用层重放防护不依赖 TLS 信任）。
struct SyncNetworkClient {
    var host: String
    var port: Int
    var token: String?
    /// 期望的桌面证书指纹（hex 小写）。nil = 未配置 pinning → 所有请求拒绝。
    var certFingerprint: String?

    let session: URLSession

    init(host: String, port: Int, token: String?, certFingerprint: String?, timeout: Double = 20) {
        self.host = host
        self.port = port
        self.token = token
        self.certFingerprint = certFingerprint
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = timeout
        configuration.timeoutIntervalForResource = 300
        if let certFingerprint {
            self.session = URLSession(
                configuration: configuration,
                delegate: SyncPinningDelegate(expectedFingerprint: certFingerprint),
                delegateQueue: nil
            )
        } else {
            // 没有 pinning 配置就等于「不信任任何证书」：显式拒绝而不是
            // 走系统默认验证（系统会因自签证书失败，行为不一致）。
            self.session = URLSession(
                configuration: configuration,
                delegate: SyncPinningDelegate(expectedFingerprint: nil),
                delegateQueue: nil
            )
        }
    }

    var baseURL: URL {
        URL(string: "https://\(host):\(port)")!
    }

    enum ClientError: LocalizedError {
        case http(Int, String)
        case invalidResponse

        var errorDescription: String? {
            switch self {
            case .http(let status, let message): return L("服务返回 %@：%@", String(status), message)
            case .invalidResponse: return L("服务响应无法解析")
            }
        }
    }

    // MARK: - 配对

    struct ServiceStatus: Codable {
        var service: String
        var protocolVersion: Int
    }

    /// 健康检查（无鉴权）：多地址候选的连通性探测用。
    func serviceStatus() async throws -> ServiceStatus {
        try await get("api/status")
    }

    func pair(pairingCode: String, deviceName: String) async throws -> PairResponse {
        struct PairBody: Codable { var pairingCode: String; var deviceName: String }
        let payload = try JSONEncoder().encode(PairBody(pairingCode: pairingCode, deviceName: deviceName))
        return try await post("api/pair", bodyData: payload, authenticated: false)
    }

    // MARK: - 同步

    /// 连通性/版本探针 + 可选能力声明。
    /// `capabilities` 是协议主版本不变的前提下的扩展点：旧服务端没有这个字段，
    /// 解码为 nil，新版 iOS 据此跳过 pull，继续原有出站流程。
    struct Manifest: Codable {
        var protocolVersion: Int
        var desktopDeviceId: String
        var capabilities: ManifestCapabilities?
    }

    struct ManifestCapabilities: Codable {
        var coffeeLogPull: Bool?
    }

    func manifest() async throws -> Manifest {
        try await get("api/sync/manifest")
    }

    // MARK: - CoffeeLog 拉取（Desktop → iOS，可选能力）

    /// 单条变更。`operation` 为 "upsert" / "delete"（与桌面端 DTO 一致）。
    /// delete 时 fingerprint / payload 均为 nil。
    struct CoffeeLogPullChange: Codable {
        var seq: Int64
        var entityType: String
        var entityId: String
        var operation: String
        var revision: Int
        var fingerprint: String?
        var payload: CoffeeLogPullPayload?
    }

    /// 传输投影：不含图片路径的实体内容（第一阶段不反向传图片）。
    struct CoffeeLogPullPayload: Codable {
        var id: String
        var name: String
        var drinkType: String
        var placeName: String
        var tastedAt: Int64
        var flavorNotes: String
        var notes: String
        var imagePath: String?
        var createdAt: Int64
    }

    struct CoffeeLogPullResponse: Codable {
        var changes: [CoffeeLogPullChange]
        var nextSeq: Int64
        var hasMore: Bool
    }

    /// GET /api/sync/changes：Bearer 读鉴权（GET 不需要写签名）。
    func pullCoffeeLogs(since: Int64, limit: Int) async throws -> CoffeeLogPullResponse {
        guard let url = URL(string: "\(baseURL)/api/sync/changes?since=\(since)&limit=\(limit)") else {
            throw ClientError.invalidResponse
        }
        return try await get(url)
    }

    func apply(_ batch: SyncBatch) async throws -> ApplyOutcome {
        // SyncBatch 是 Swift struct：必须走 JSONEncoder。JSONSerialization
        // 遇到 Swift struct 会抛无法捕获的 NSException（2026-11-07 真机
        // 「开始同步即崩溃」的根因）。
        let payload = try JSONEncoder().encode(batch)
        return try await post("api/sync/apply", bodyData: payload, authenticated: true)
    }

    func mediaManifest(_ entries: [MediaManifestEntry]) async throws -> MediaManifestCheck {
        let payload = try JSONEncoder().encode(["media": entries])
        return try await post("api/sync/media/manifest", bodyData: payload, authenticated: true)
    }

    func uploadChunk(name: String, offset: Int, data: Data) async throws {
        guard let token else { throw ClientError.http(401, "未配对") }
        guard let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
              let url = URL(string: "\(baseURL)/api/sync/media/chunk?name=\(encoded)&offset=\(offset)") else {
            throw ClientError.invalidResponse
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/octet-stream", forHTTPHeaderField: "content-type")
        // 身份头必须与签名头同在：桌面端先验 Bearer 再验 HMAC（2026-11-07 修复：
        // 之前漏了 Bearer，媒体分块全部 401）。
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        sign(&request, body: data)
        request.httpBody = data
        let (_, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? -1
            throw ClientError.http(status, "chunk rejected")
        }
    }

    func finalizeMedia(name: String, sha256: String, byteSize: Int) async throws {
        struct FinalizeBody: Codable { var name: String; var sha256: String; var byteSize: Int }
        let payload = try JSONEncoder().encode(FinalizeBody(name: name, sha256: sha256, byteSize: byteSize))
        let _: [String: String] = try await post("api/sync/media/finalize", bodyData: payload, authenticated: true)
    }

    // MARK: - 清空 / 解除配对

    /// 让桌面端撤销**这台设备**的授权：token 立即失效，设备从列表里消失。
    ///
    /// 与「清空」是两件事：清空删数据，撤销删授权。解除配对必须两件都做，
    /// 否则 Mac 上会一直留着一条「已配对」记录，下次配对又多一条。
    func revokeDevice() async throws {
        struct EmptyBody: Codable {}
        struct RevokeOutcome: Codable {
            var revoked: Bool
            var already: Bool?
        }
        let payload = try JSONEncoder().encode(EmptyBody())
        let _: RevokeOutcome = try await post("api/unpair", bodyData: payload, authenticated: true)
    }

    /// 让桌面端清空「同步实体」：记录 / 标签 / 画布 / 媒体文件。
    ///
    /// `confirm` 是服务端的显式确认串：清空不可逆，空 body 的请求会被 400 拒掉。
    /// 豆子、冲煮、品鉴不在清空范围内——它们只属于那台 Mac。
    func wipeSyncedContent() async throws {
        struct WipeBody: Codable { var confirm: String }
        struct WipeOutcome: Codable {
            var records: Int
            var tags: Int
            var canvases: Int
            var mediaFiles: Int
        }
        let payload = try JSONEncoder().encode(WipeBody(confirm: "DELETE_SYNCED_CONTENT"))
        let _: WipeOutcome = try await post("api/sync/wipe", bodyData: payload, authenticated: true)
    }

    // MARK: - 传输原语

    private func get<T: Decodable>(_ path: String) async throws -> T {
        try await get(baseURL.appendingPathComponent(path))
    }

    /// 带完整 URL 的 GET（查询串路径用：appendingPathComponent 会把 `?` 转义）。
    private func get<T: Decodable>(_ url: URL) async throws -> T {
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        let (data, response) = try await session.data(for: request)
        return try decode(data, response)
    }

    /// 所有请求体统一走 JSONEncoder（Swift struct 安全）；JSONSerialization
    /// 只允许出现在「确定传入纯 Foundation 集合」的场景，这里已全部消除。
    private func post<T: Decodable>(_ path: String, bodyData: Data, authenticated: Bool) async throws -> T {
        var request = URLRequest(url: baseURL.appendingPathComponent(path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        if authenticated {
            guard let token else { throw ClientError.http(401, "未配对") }
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            sign(&request, body: bodyData)
        }
        request.httpBody = bodyData
        let (data, response) = try await session.data(for: request)
        return try decode(data, response)
    }

    /// 写请求签名头。TS 侧 `expectedSignature(token, timestamp, nonce, sha256(body))`。
    private func sign(_ request: inout URLRequest, body: Data) {
        guard let token else { return }
        let timestamp = String(Int(Date().timeIntervalSince1970 * 1000))
        let nonce = UUID().uuidString
        let bodyHash = Self.sha256(body)
        let key = SymmetricKey(data: Data(token.utf8))
        let message = Data("\(timestamp)\n\(nonce)\n\(bodyHash)".utf8)
        let signature = HMAC<SHA256>.authenticationCode(for: message, using: key)
        let signatureHex = signature.map { String(format: "%02x", $0) }.joined()
        request.setValue(timestamp, forHTTPHeaderField: "x-bp-timestamp")
        request.setValue(nonce, forHTTPHeaderField: "x-bp-nonce")
        request.setValue(signatureHex, forHTTPHeaderField: "x-bp-signature")
    }

    static func sha256(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func decode<T: Decodable>(_ data: Data, _ response: URLResponse) throws -> T {
        guard let http = response as? HTTPURLResponse else { throw ClientError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            let message = (try? JSONDecoder().decode([String: String].self, from: data))?["error"] ?? ""
            throw ClientError.http(http.statusCode, message)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}


// MARK: - 证书 Pinning

/// TLS 服务器信任评估：**leaf 证书 DER 的 SHA-256 必须等于配对时交付的
/// 指纹**。不依赖系统信任链（桌面证书是自签的）；不匹配或缺少配置一律
/// 取消连接——不存在「跳过验证继续用」的路径。
final class SyncPinningDelegate: NSObject, URLSessionDataDelegate {
    /// hex（小写）形式的期望指纹；nil 表示未配置 → 一律拒绝。
    private let expectedFingerprint: String?

    init(expectedFingerprint: String?) {
        self.expectedFingerprint = expectedFingerprint?.lowercased()
        super.init()
    }

    /// 用 async 版挑战处理（iOS 15+）：completionHandler 闭包版在 Swift 6 严格
    /// 并发下会因 sendability 与协议要求不匹配而报错；async 版是官方替代，
    /// 语义一致——只有指纹命中才放行，其余一律取消，没有明文回退。
    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let expected = expectedFingerprint,
              !expected.isEmpty,
              let certificateChain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = certificateChain.first else {
            return (.cancelAuthenticationChallenge, nil)
        }
        // 口径与桌面端一致：SHA256(证书 DER)。
        let certificateData = SecCertificateCopyData(leaf) as Data
        let digest = SHA256.hash(data: certificateData)
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        guard hex == expected else {
            return (.cancelAuthenticationChallenge, nil)
        }
        // 指纹匹配 = 证书身份确认。这里是**唯一**放行路径。
        return (.useCredential, URLCredential(trust: trust))
    }
}