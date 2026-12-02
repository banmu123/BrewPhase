import PhotosUI
import SwiftData
import SwiftUI

/// 编辑器的纯值草稿：trim 与必填校验只在这里做，View 与测试共用同一套规则。
/// 不碰 SwiftData / ImageStore，所以可以离屏断言「空名不可保存」这类边界。
struct CoffeeLogDraft: Equatable {
    var name = ""
    var drinkType: CoffeeDrinkType?
    var placeName = ""
    var tastedAt = Date()
    var flavorNotes = ""
    var notes = ""
    var imagePath: String?

    var trimmedName: String { name.trimmed }
    var isValid: Bool { !trimmedName.isEmpty }

    /// 落到模型前统一规范化：所有文本 trim，类型空串表示未填。
    func makeLog() -> CoffeeLog? {
        guard isValid else { return nil }
        return CoffeeLog(
            name: trimmedName,
            drinkType: drinkType,
            placeName: placeName.trimmed,
            tastedAt: tastedAt,
            flavorNotes: flavorNotes.trimmed,
            notes: notes.trimmed,
            imagePath: imagePath
        )
    }
}

/// 记录一杯：简洁单页表单，新增一条 iOS 本地 CoffeeLog。
///
/// 图片在保存前只留在内存（`pickedImage`），取消不留文件；保存时先把图片
/// 交给 `ImageStore`，再插入并落库，失败则 rollback 并清掉本次刚写的文件。
/// 与 BeanEditorView 同一套次序契约：先盘后库不产生孤儿，先库后盘不会留下
/// 指向不存在文件的记录——这里选「先写盘 → 落库 → 失败删盘」。
struct CoffeeLogEditorView: View {

    @Environment(\.modelContext) private var context
    @Environment(\.dismiss) private var dismiss

    /// 保存成功后的回调（携带已落库的记录）：首页据此做顶部插入与下落动画。
    var onSaved: ((CoffeeLog) -> Void)?

    @State private var name = ""
    @State private var drinkType: CoffeeDrinkType?
    @State private var placeName = ""
    @State private var tastedAt = Date()
    @State private var flavorNotes = ""
    @State private var notes = ""
    @State private var pickedImage: UIImage?
    @State private var isRemoved = false
    @State private var isSaving = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(L("这杯叫什么"), text: $name)
                        .font(TypeScale.body)
                    Picker(L("饮品类型"), selection: $drinkType) {
                        Text(L("未选择")).tag(nil as CoffeeDrinkType?)
                        ForEach(CoffeeDrinkType.allCases, id: \.self) { type in
                            Text(type.label).tag(type as CoffeeDrinkType?)
                        }
                    }
                    TextField(L("咖啡厅（可选）"), text: $placeName)
                        .font(TypeScale.body)
                    DatePicker(L("品饮时间"), selection: $tastedAt, displayedComponents: [.date, .hourAndMinute])
                } header: {
                    Text(L("这一杯"))
                }

                Section {
                    PhotoFieldView(
                        storedName: nil,
                        pickedImage: $pickedImage,
                        isRemoved: $isRemoved,
                        addLabel: "加一张这杯的照片",
                        replaceLabel: "换一张"
                    )
                } header: {
                    Text(L("照片（可选）"))
                }

                Section {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(L("风味描述"))
                            .font(TypeScale.caption)
                            .foregroundStyle(Palette.inkFaint)
                        TextEditor(text: $flavorNotes)
                            .frame(minHeight: 64)
                            .font(TypeScale.body)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(L("个人感受"))
                            .font(TypeScale.caption)
                            .foregroundStyle(Palette.inkFaint)
                        TextEditor(text: $notes)
                            .frame(minHeight: 64)
                            .font(TypeScale.body)
                    }
                } header: {
                    Text(L("风味与感受"))
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(TypeScale.caption)
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle(L("记录一杯"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L("取消")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L("保存")) { save() }
                        .disabled(!canSave || isSaving)
                }
            }
        }
    }

    private var draft: CoffeeLogDraft {
        CoffeeLogDraft(
            name: name,
            drinkType: drinkType,
            placeName: placeName,
            tastedAt: tastedAt,
            flavorNotes: flavorNotes,
            notes: notes,
            imagePath: nil
        )
    }

    private var canSave: Bool { draft.isValid }

    /// 保存成功返回 true；失败时展示错误、绝不 dismiss。
    @discardableResult
    private func save() -> Bool {
        guard draft.isValid else {
            errorMessage = L("请填写名称")
            return false
        }
        isSaving = true
        errorMessage = nil

        // ① 先写图片文件；后续任何失败都清掉本次写出的那一张。
        var savedImageName: String?
        if let pickedImage, !isRemoved {
            do {
                savedImageName = try ImageStore.shared.save(pickedImage)
            } catch {
                isSaving = false
                errorMessage = L("照片保存失败，请重试")
                return false
            }
        }

        var builtDraft = draft
        builtDraft.imagePath = savedImageName
        guard let log = builtDraft.makeLog() else {
            // 理论上到不了这里（canSave 已拦住）；兜底清掉刚写的图，不留孤儿。
            if let savedImageName { ImageStore.shared.delete(savedImageName) }
            isSaving = false
            errorMessage = L("请填写名称")
            return false
        }
        context.insert(log)
        do {
            try context.save()
        } catch {
            context.rollback()
            if let savedImageName { ImageStore.shared.delete(savedImageName) }
            isSaving = false
            errorMessage = L("保存失败，请重试")
            return false
        }
        isSaving = false
        onSaved?(log)
        dismiss()
        return true
    }
}
