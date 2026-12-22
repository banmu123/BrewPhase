/**
 * Adapter 真实 DOM 测试底座（Electron 主进程入口）。
 *
 * 作用：给 Vitest 里的集成测试一个**真实 Chromium 页面**——真实 adapter 的
 * probe/submit/poll 脚本经 `webContents.executeJavaScript` 执行，可信键盘事件
 * 经 `webContents.sendInputEvent` 发送（与生产代码完全同一条 Electron 通道）。
 *
 * 注意：必须安装与生产一致的应用菜单（app-menu.ts 的 editMenu / selectAll role）——
 * macOS 上 Command+A 全选走的是菜单快捷键（key equivalent），没有菜单时
 * sendInputEvent 的 Cmd+A 不会触发全选，测试会与真实应用行为不一致。
 *
 * 测试侧不直接操作本文件：见 tests/integration/support/adapter-harness.ts，
 * 它通过 Playwright `_electron` 的 `app.evaluate` 桥接主进程的 WebContents。
 */
const { app, BrowserWindow, Menu } = require('electron')

app.whenReady().then(() => {
  const mac = process.platform === 'darwin'
  const template = mac
    ? [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]
    : [
        {
          label: 'Edit',
          submenu: [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'selectAll' }
          ]
        }
      ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))

  const win = new BrowserWindow({
    width: 1000,
    height: 760,
    show: true,
    webPreferences: { backgroundThrottling: false, sandbox: false }
  })
  win.loadURL('about:blank')
  win.focus()
})

app.on('window-all-closed', () => app.quit())
