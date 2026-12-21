import { describe, expect, it } from 'vitest'
import { RoundtableViewManager, type PanelRect } from '../../src/main/roundtable/roundtable-view-manager'

/**
 * 标题栏浮层（添加网页）展开时，DOM 浮层无法盖过原生 WebContentsView——
 * 守卫必须让原生 view 暂时让开，且期间 rects 上报不能把它重新显示出来。
 */

type FakeView = {
  visible: boolean
  bounds: { x: number; y: number; width: number; height: number }
  setVisible: (v: boolean) => void
  getVisible: () => boolean
  setBounds: (b: { x: number; y: number; width: number; height: number }) => void
  getBounds: () => { x: number; y: number; width: number; height: number }
}

function makeView(): FakeView {
  const view: FakeView = {
    visible: false,
    bounds: { x: 0, y: 0, width: 100, height: 100 },
    setVisible(v) { this.visible = v },
    getVisible() { return this.visible },
    setBounds(b) { this.bounds = b },
    getBounds() { return this.bounds }
  }
  return view
}

function makeManager(view: FakeView) {
  const host = {
    id: 1,
    isDestroyed: () => false,
    getContentSize: () => [1200, 800],
    contentView: { addChildView: () => undefined, removeChildView: () => undefined }
  }
  const layout = { panels: [{ tabId: 't1', z: 0, x: 0, y: 0, width: 100, height: 100 }], snapEnabled: true }
  const manager = new RoundtableViewManager({
    getView: () => view as never,
    resolveHostWindow: () => host as never,
    layout: () => layout as never,
    hostTab: () => true,
    releaseTab: () => undefined
  })
  return manager
}

const rect: PanelRect = { tabId: 't1', x: 10, y: 10, width: 100, height: 100 }

describe('RoundtableViewManager 浮层遮挡守卫', () => {
  it('守卫期间隐藏原生 view，解除后按工作空间可见性恢复', () => {
    const view = makeView()
    const manager = makeManager(view)
    manager.setWorkspaceVisible(true)
    manager.applyRects([rect])
    expect(view.visible).toBe(true)

    manager.setPopoverGuard(true)
    expect(view.visible).toBe(false)

    manager.setPopoverGuard(false)
    expect(view.visible).toBe(true)
  })

  it('守卫期间的 rects 上报不得把原生 view 重新显示出来', () => {
    const view = makeView()
    const manager = makeManager(view)
    manager.setWorkspaceVisible(true)
    manager.applyRects([rect])
    manager.setPopoverGuard(true)
    expect(view.visible).toBe(false)

    // 布局变化 / 窗口 resize 触发 rects 上报：几何要更新，但可见性保持隐藏。
    manager.applyRects([{ ...rect, x: 40, y: 60 }])
    expect(view.bounds.x).toBe(40)
    expect(view.bounds.y).toBe(60)
    expect(view.visible).toBe(false)
  })

  it('重复设置同一状态幂等；工作空间不可见时解除守卫也不显示', () => {
    const view = makeView()
    const manager = makeManager(view)
    manager.setWorkspaceVisible(true)
    manager.applyRects([rect])
    manager.setPopoverGuard(true)
    manager.setPopoverGuard(true)
    expect(view.visible).toBe(false)

    manager.setWorkspaceVisible(false)
    manager.setPopoverGuard(false)
    expect(view.visible).toBe(false)
  })
})
