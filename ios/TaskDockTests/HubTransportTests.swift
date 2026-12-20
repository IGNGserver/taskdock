import Foundation
import XCTest
@testable import TaskDock

final class HubTransportTests: XCTestCase {
    func testPrefixAndQueryStayDistinct() throws {
        let endpoint = try HubEndpoint("  HTTPS://EXAMPLE.org:8443/apps/task%20dock/ \n")
        XCTAssertEqual(endpoint.origin, "https://example.org:8443/apps/task%20dock")
        let query = "中 + %2F & b=2 #?"
        let url = try endpoint.url("api/v2/tasks", query: ["q": query])
        let parts = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
        XCTAssertEqual(parts.percentEncodedPath, "/apps/task%20dock/api/v2/tasks")
        XCTAssertEqual(parts.queryItems, [URLQueryItem(name: "q", value: query)])
        XCTAssertFalse(url.absoluteString.contains("+"))
        let socket = try endpoint.url("api/v2/ws", socket: true)
        XCTAssertEqual(socket.absoluteString, "wss://example.org:8443/apps/task%20dock/api/v2/ws")
        XCTAssertEqual(try HubEndpoint("https://example.org:443/").origin, "https://example.org")
    }

    func testRejectsUnsafeOriginsEvenWithFixtureOptIn() throws {
        for value in [
            "", "example.org", "https:///api", "https://bad host", "https://example.org:0",
            "https://example.org:99999", "https://example.org?query", "https://example.org#",
            "https://user@example.org", "https://user:pass@example.org", "https://example.org/a/../b",
            "https://example.org/%2E%2e", "https://example.org/a%2fb", "https://example.org/path\\segment",
            "http://example.org", "http://localhost:12345", "http://127.0.0.1.example.org:12345",
            "file:///path", "ws://example.org/api"
        ] {
            XCTAssertThrowsError(try HubEndpoint(value, allowLoopback: true))
        }
        XCTAssertThrowsError(try HubEndpoint("http://127.0.0.1:12345"))
    }

    func testResponseErrorsAreSafeAndSpecific() throws {
        func error(_ status: Int, _ input: String, mime: String = "application/json") throws -> HubError {
            do {
                _ = try HubTransport.decode(Data(input.utf8), status: status, mime: mime)
                XCTFail("Unexpected success")
                return HubError("UNEXPECTED")
            } catch let failure as HubError { return failure }
        }
        XCTAssertEqual(try error(307, "").code, "REDIRECT")
        XCTAssertEqual(try error(401, "<html>").code, "PROXY_HTML")
        XCTAssertEqual(try error(200, "null").code, "BAD_RESPONSE")
        XCTAssertEqual(try error(200, "{}", mime: "text/html").code, "PROXY_HTML")
        XCTAssertFalse(try error(403, #"{"code":"AUTH_SESSION_REVOKED"}"#).isRevoked)
        XCTAssertEqual(try error(401, #"{"code":"untrusted content"}"#).code, "HTTP_ERROR")
        let rate = try error(429, #"{"code":"RATE_LIMITED","details":{"retryAfterSeconds":17}}"#)
        XCTAssertTrue(rate.isTransient)
        XCTAssertEqual(rate.retryAfterSeconds, 17)
        let tls = HubTransport.failure(URLError(.serverCertificateUntrusted)) as? HubError
        XCTAssertEqual(tls?.code, "TLS")
    }

    func testLegacyFallbackRequiresMatchingIdentityAndProtocol() throws {
        var status: JSON = [
            "hubId": "expected", "schemaVersion": 2,
            "supportedApiVersions": [2], "supportedSyncProtocols": [1, 2],
            "minClientVersion": "2.0.0", "sync": ["protocolVersion": 2]
        ]
        func verified(_ version: String = "2.1.0") throws -> JSON {
            try HubCompatibility.capabilities(status, hubID: "expected", version: version, legacy: true)
        }
        XCTAssertEqual(try verified()["pagedSnapshot"], false)
        XCTAssertThrowsError(try verified("2.0.0-beta.9"))
        XCTAssertNoThrow(try verified("2.0.0+123"))
        status["sync"] = ["protocolVersion": 1]
        XCTAssertThrowsError(try verified())
        status["sync"] = ["protocolVersion": 2]
        status["hubId"] = "other"
        XCTAssertThrowsError(try verified())
    }

    func testRefreshSecretsHaveTheRequiredWireFormat() {
        let first = HubJournal.successor()
        XCTAssertEqual(first.utf8.count, 64)
        XCTAssertTrue(HubJournal.validSecret(first))
        XCTAssertTrue(first != HubJournal.successor())
        XCTAssertFalse(HubJournal.validSecret(first + "="))
        XCTAssertFalse(HubJournal.validSecret(String(first.dropFirst())))
    }
}
