import XCTest

final class TaskDockUITests: XCTestCase {
    @MainActor
    private func launch(reset: Bool = true, language: String = "en") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "-AppleLanguages", "(\(language))", "-AppleLocale", "en_US"]
        if reset { app.launchArguments.append("--ui-testing-reset") }
        app.launch()
        XCTAssertTrue(app.buttons.matching(identifier: "capture").firstMatch.waitForExistence(timeout: 15))
        return app
    }

    @MainActor
    func testOfflineCapturePersistsAfterRelaunch() {
        let app = launch()
        app.buttons.matching(identifier: "capture").firstMatch.tap()
        let title = app.textFields["capture-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["capture-add"].isEnabled)
        title.tap()
        title.typeText("Offline acceptance task")
        XCTAssertTrue(app.buttons["capture-add"].isEnabled)
        app.buttons["capture-add"].tap()
        let complete = app.buttons["Complete Offline acceptance task"]
        XCTAssertTrue(complete.waitForExistence(timeout: 10))
        app.terminate()
        let reopened = launch(reset: false)
        XCTAssertTrue(reopened.buttons["Complete Offline acceptance task"].waitForExistence(timeout: 10))
    }

    @MainActor
    func testLocalizedCaptureAndCancel() {
        let app = launch(language: "zh-Hans")
        let primary = app.buttons.matching(identifier: "capture").firstMatch
        XCTAssertEqual(primary.label, "新建任务")
        primary.tap()
        XCTAssertTrue(app.buttons["取消"].waitForExistence(timeout: 5))
        app.buttons["取消"].tap()
        XCTAssertTrue(primary.waitForExistence(timeout: 5))
    }
}
