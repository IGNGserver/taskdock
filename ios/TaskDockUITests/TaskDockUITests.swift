import XCTest

final class TaskDockUITests: XCTestCase {
    @MainActor
    private func launch(reset: Bool = true, language: String = "en") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "-AppleLanguages", "(\(language))", "-AppleLocale", "en_US"]
        if reset { app.launchArguments.append("--ui-testing-reset") }
        app.launch()
        XCTAssertTrue(app.buttons["capture"].waitForExistence(timeout: 15), "The collection toolbar must be visible")
        return app
    }

    @MainActor
    func testOfflineCapturePersistsAfterRelaunch() {
        let app = launch()
        app.buttons["capture"].tap()
        let title = app.textFields["capture-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["capture-add"].isEnabled)
        title.tap()
        let task = "Offline acceptance task"
        title.typeText(task)
        XCTAssertEqual(title.value as? String, task)
        XCTAssertTrue(app.buttons["capture-add"].isEnabled)
        app.buttons["capture-add"].tap()
        XCTAssertTrue(title.waitForNonExistence(timeout: 10), "Capture must dismiss after saving")
        assertCaptured(task, in: app)
        app.terminate()
        assertCaptured(task, in: launch(reset: false))
    }

    @MainActor
    private func assertCaptured(_ title: String, in app: XCUIApplication) {
        let controls = app.buttons.matching(identifier: "task-completion")
        guard controls.firstMatch.waitForExistence(timeout: 10) else {
            XCTFail("Missing task in the offline workspace. " + app.debugDescription)
            return
        }
        XCTAssertEqual(controls.count, 1)
        XCTAssertEqual(controls.firstMatch.label, "Complete \(title)")
    }

    @MainActor
    func testLocalizedCaptureAndCancel() {
        let app = launch(language: "zh-Hans")
        let primary = app.buttons["capture"]
        XCTAssertEqual(primary.label, "新建任务")
        primary.tap()
        XCTAssertTrue(app.buttons["取消"].waitForExistence(timeout: 5))
        app.buttons["取消"].tap()
        XCTAssertTrue(primary.waitForExistence(timeout: 5))
    }
}
