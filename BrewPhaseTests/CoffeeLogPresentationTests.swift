import SwiftData
import XCTest
@testable import BrewPhase

/// Coffee 卡片的展示规则与新增文案的本地化完整性。
@MainActor
final class CoffeeLogPresentationTests: XCTestCase {

    func testBlankPlaceIsNotShown() {
        XCTAssertFalse(CoffeeLogPresentation.showsPlace("   "))
        XCTAssertFalse(CoffeeLogPresentation.showsPlace(""))
        XCTAssertTrue(CoffeeLogPresentation.showsPlace("武康路"))
    }

    func testLocalizationKeysExistInBothLanguages() throws {
        // 本轮新增的界面文案都必须有中英两份，缺一条就会出现中英混排。
        let keys = [
            "添加内容", "搜索豆子、品饮记录", "没有匹配的内容。", "清除搜索", "返回全部",
            "还没有咖啡豆", "把第一包豆带进来，看着风味一天天打开。", "添加咖啡豆",
            "还没有品饮记录", "把今天喝到的这一杯，记录下来。",
            "咖啡还空着", "添加一包豆，或记下今天喝到的一杯。", "记录一杯",
            "最近冲煮", "全部冲煮", "还没有冲煮记录。冲完随手记一笔，这里会长起来。", "记一杯",
            "全部", "咖啡豆", "品饮记录",
            "未命名咖啡豆", "未命名品饮",
            "这杯叫什么", "饮品类型", "未选择", "咖啡厅（可选）", "品饮时间", "这一杯",
            "加一张这杯的照片", "换一张", "照片（可选）", "风味与感受",
            "风味描述", "个人感受", "保存", "取消", "请填写名称", "照片保存失败，请重试", "保存失败，请重试"
        ]
        let projectRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        for bundleName in ["en", "zh-Hans"] {
            let file = projectRoot
                .appendingPathComponent("BrewPhase")
                .appendingPathComponent("\(bundleName).lproj")
                .appendingPathComponent("Localizable.strings")
            guard let dict = NSDictionary(contentsOfFile: file.path) as? [String: String] else {
                XCTFail("缺少 \(bundleName) 本地化文件：\(file.path)")
                continue
            }
            for key in keys {
                XCTAssertNotNil(dict[key], "\(bundleName) 缺少键：\(key)")
            }
        }
    }
}
