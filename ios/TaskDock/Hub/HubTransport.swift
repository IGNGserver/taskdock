import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

struct HubEndpoint: Sendable {
    let origin: String
    private let components: URLComponents

    init(_ input: String, allowLoopback: Bool = false) throws {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.contains(where: { $0.isWhitespace || $0.isNewline }), !text.contains("\\"),
              var parts = URLComponents(string: text),
              let scheme = parts.scheme?.lowercased(), let host = parts.host?.lowercased(),
              !host.isEmpty, !host.contains(where: { "/?#@\\%".contains($0) || $0.isWhitespace }),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.port.map({ (1...65535).contains($0) }) ?? true
        else { throw HubError("INVALID_ORIGIN") }
        #if DEBUG || SWIFT_PACKAGE
        let fixture = allowLoopback && scheme == "http" && host == "127.0.0.1" && parts.port != nil
        #else
        let fixture = false
        #endif
        guard scheme == "https" || fixture else { throw HubError("INVALID_ORIGIN") }
        parts.scheme = scheme
        parts.host = host
        if scheme == "https" && parts.port == 443 { parts.port = nil }
        var prefix = parts.percentEncodedPath
        while prefix.last == "/" { prefix.removeLast() }
        for segment in prefix.split(separator: "/") {
            guard let value = segment.removingPercentEncoding, value != ".", value != "..",
                  !value.contains("/"), !value.contains("\\"), !value.contains("%"),
                  value.rangeOfCharacter(from: .controlCharacters) == nil
            else { throw HubError("INVALID_ORIGIN") }
        }
        parts.percentEncodedPath = prefix
        guard let url = parts.url else { throw HubError("INVALID_ORIGIN") }
        components = parts
        origin = url.absoluteString
    }

    func url(_ path: String, query: [String: String] = [:], socket: Bool = false) throws -> URL {
        var parts = components
        if socket { parts.scheme = parts.scheme == "https" ? "wss" : "ws" }
        parts.percentEncodedPath += "/" + path
        if !query.isEmpty {
            parts.queryItems = query.keys.sorted().map { URLQueryItem(name: $0, value: query[$0]) }
            // Fastify decodes a literal '+' as a space.
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let url = parts.url else { throw HubError("INVALID_ORIGIN") }
        return url
    }
}

final class HubTransport: Sendable {
    let endpoint: HubEndpoint
    let clientID: String
    private let session: URLSession

    init(_ endpoint: HubEndpoint, clientID: String) {
        self.endpoint = endpoint
        self.clientID = clientID
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.timeoutIntervalForRequest = 12
        session = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }

    deinit { session.invalidateAndCancel() }

    private func request(_ url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        request.setValue("ios", forHTTPHeaderField: "X-Client-Platform")
        request.setValue(clientID, forHTTPHeaderField: "X-Client-Id")
        request.setValue("stateless-v1", forHTTPHeaderField: "X-TaskDock-Folder-Model")
        return request
    }

    func send(
        _ path: String, method: String = "GET", query: [String: String] = [:],
        body: Data? = nil, access: String? = nil, mutationID: String? = nil
    ) async throws -> JSON {
        let retries = method == "GET" || method == "HEAD" ? 1 : 0
        var attempt = 0
        while true {
            do {
                return try await sendOnce(
                    path, method: method, query: query, body: body, access: access, mutationID: mutationID
                )
            } catch let error as HubError where attempt < retries && error.isTransient {
                // A cold simulator can drop the first loopback request. Retry a
                // safe read once; mutations must keep their replay guarantees.
                attempt += 1
            }
        }
    }

    private func sendOnce(
        _ path: String, method: String, query: [String: String],
        body: Data?, access: String?, mutationID: String?
    ) async throws -> JSON {
        var message = request(try endpoint.url(path, query: query))
        message.httpMethod = method
        message.setValue("application/json", forHTTPHeaderField: "Accept")
        if let access { message.setValue("Bearer \(access)", forHTTPHeaderField: "Authorization") }
        if let mutationID {
            guard UUID(uuidString: mutationID) != nil else { throw HubError("VALIDATION_FAILED") }
            message.setValue(mutationID, forHTTPHeaderField: "Idempotency-Key")
        }
        if let body {
            message.httpBody = body
            message.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await session.data(for: message)
        } catch {
            throw Self.failure(error)
        }
        guard let http = response as? HTTPURLResponse else { throw HubError("BAD_RESPONSE") }
        return try Self.decode(data, status: http.statusCode, mime: http.mimeType)
    }

    static func decode(_ data: Data, status: Int, mime: String?) throws -> JSON {
        guard !(300..<400).contains(status) else { throw HubError("REDIRECT", status: status) }
        guard mime != "text/html", data.first(where: { $0 > 32 }) != 60 else {
            throw HubError("PROXY_HTML", status: status)
        }
        guard mime == "application/json", let body = try? JSON(data: data),
              body.object != nil || body.array != nil else { throw HubError("BAD_RESPONSE", status: status) }
        if (200..<300).contains(status) { return body }
        let code = body["code"].string ?? ""
        let safeCode = code.wholeMatch(of: /^[A-Z_]{1,64}$/) != nil ? code : "HTTP_ERROR"
        throw HubError(safeCode, status: status, details: body["details"])
    }

    static func failure(_ error: Error) -> Error {
        if error is CancellationError || Task.isCancelled { return CancellationError() }
        switch (error as? URLError)?.code {
        case .cancelled: return CancellationError()
        case .timedOut: return HubError("TIMEOUT")
        case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted,
             .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid, .clientCertificateRejected,
             .clientCertificateRequired, .appTransportSecurityRequiresSecureConnection:
            return HubError("TLS")
        case .dataNotAllowed: return HubError("LOCAL_NETWORK")
        default: return HubError("NETWORK")
        }
    }

    func openSocket() throws -> URLSessionWebSocketTask {
        let url = try endpoint.url("api/v2/ws", socket: true)
        return session.webSocketTask(with: request(url))
    }
}
