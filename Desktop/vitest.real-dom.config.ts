import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

/**
 * Electron 真实 DOM 测试的独立配置（不随 `pnpm test` 默认套件运行）。
 *
 * 这些测试会启动 Electron 窗口（真实 Chromium + 真实 webContents 通道），
 * 需要图形会话；无图形环境（DISPLAY/WAYLAND_DISPLAY 缺失）时测试文件内
 * 会显式 skip 并打印原因。运行：`pnpm test:real-dom`。
 */
export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared')
    }
  },
  test: {
    include: ['tests/real-dom/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000
  }
})
