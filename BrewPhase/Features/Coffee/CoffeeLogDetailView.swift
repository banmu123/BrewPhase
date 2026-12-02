import SwiftData
import SwiftUI

/// 单条品饮记录详情。
///
/// 来源决定它能不能删：iOS 本机记录的删除会走原有出站链路推墓碑给 Mac；
/// Desktop 来源的记录在 iOS 是只读的——在这里删会被当成「本地删除」回推，
/// 把 Mac 上的那条也删掉。判据见 `SyncManager.isDesktopOwned(_:)`。
struct CoffeeLogDetailView: View {
    let log: CoffeeLog
    /// 删除成功后的回调（携带记录 ID）：列表据此撤下这张卡片。
    /// 传 ID 而不是模型——回调发生时它已经 `context.delete` 过，不应再被访问。
    var onDeleted: ((UUID) -> Void)?

    @Environment(\.modelContext) private var context
    @Environment(\.dismiss) private var dismiss

    @State private var showsDeleteConfirm = false
    @State private var actionError: String?

    /// 每次 body 求值读一次入站状态；来源在 App 运行期间不会变，
    /// 不需要做成 @Published（那会把同步内部状态暴露给 UI）。
    private var isDesktopOwned: Bool { SyncManager.shared.isDesktopOwned(log.id) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                hero

                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(LocalizedStringKey.alreadyLocalized(log.name))
                            .font(TypeScale.display)
                            .foregroundStyle(Palette.ink)
                        HStack(spacing: 8) {
                            if let type = log.drinkType { Text(type.label) }
                            Text(verbatim: Fmt.short(log.tastedAt, calendar: DateMath.calendar))
                        }
                        .font(TypeScale.caption)
                        .foregroundStyle(Palette.inkFaint)
                    }

                    if !log.placeName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        detailBlock(title: "地点", body: log.placeName)
                    }
                    if !log.flavorNotes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        detailBlock(title: "风味", body: log.flavorNotes)
                    }
                    if !log.notes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        detailBlock(title: "笔记", body: log.notes)
                    }

                    if let actionError {
                        Text(actionError)
                            .font(TypeScale.caption)
                            .foregroundStyle(Palette.roast)
                    }

                    if isDesktopOwned {
                        // 明确告诉用户该去哪里删，而不是给一个点了会出事的按钮。
                        Text(L("这条记录来自 Mac，只能在 Mac 上修改或删除。"))
                            .font(TypeScale.caption)
                            .foregroundStyle(Palette.inkFaint)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.horizontal, Metric.gutter)
                .padding(.vertical, 22)
            }
        }
        .background(Palette.paper)
        .navigationTitle(L("品饮记录"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !isDesktopOwned {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .destructive) { showsDeleteConfirm = true } label: {
                        Image(systemName: "trash")
                    }
                    .accessibilityLabel(L("删除这条记录"))
                }
            }
        }
        .confirmationDialog(
            L("删除这条记录？"),
            isPresented: $showsDeleteConfirm,
            titleVisibility: .visible
        ) {
            Button(L("删除"), role: .destructive) { delete() }
            Button(L("取消"), role: .cancel) {}
        } message: {
            Text(L("「%@」会从这台 iPhone 上移除；已配对时会同步删除 Mac 上的同一条记录。",
                   log.name))
        }
    }

    // MARK: - 图片

    /// 有图按原始比例展示（长边高度设上限，竖图不撑满整屏）；
    /// 没有图或文件缺失时才退回占位——**绝不能出现破图**。
    @ViewBuilder
    private var hero: some View {
        if let uiImage = ImageStore.shared.image(named: log.imagePath, thumbnail: false) {
            Image(uiImage: uiImage)
                .resizable()
                .scaledToFit()
                .frame(maxWidth: .infinity)
                .frame(maxHeight: 420)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .padding(.horizontal, Metric.gutter)
                .padding(.top, 12)
        } else {
            ZStack {
                Rectangle().fill(Palette.espresso.opacity(0.08))
                Image(systemName: "cup.and.saucer")
                    .font(.system(size: 38, weight: .light))
                    .foregroundStyle(Palette.espresso.opacity(0.55))
            }
            .frame(height: 160)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .padding(.horizontal, Metric.gutter)
            .padding(.top, 12)
        }
    }

    // MARK: - 删除

    /// 顺序与 Bean 删除一致：**先删库，保存成功后**才碰图片文件。
    /// 保存失败就 rollback 并留在页面上——文件还在，记录也还在。
    private func delete() {
        // 先取出要用的值：`save()` 之后 `log` 已是删除态，再读属性不可靠。
        let imagePath = log.imagePath
        let id = log.id
        context.delete(log)
        do {
            try context.save()
        } catch {
            context.rollback()
            actionError = L("没能删除，请再试一次")
            return
        }
        ImageStore.shared.delete(imagePath)
        // 保存已经发出 NSManagedObjectContextDidSave，SyncAutoPush 会接手推送墓碑。
        onDeleted?(id)
        dismiss()
    }

    private func detailBlock(title: String, body: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            SectionLabel(title: LocalizedStringKey(title))
            Text(LocalizedStringKey.alreadyLocalized(body))
                .font(TypeScale.callout)
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
