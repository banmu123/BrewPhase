#!/usr/bin/env node
/**
 * DMG 在 electron-builder 生成 blockmap 之后还会被签名、公证并 staple，字节会变化。
 * 这里用 electron-builder 自带的 blockmap 实现，按最终 DMG 重新生成差分更新索引。
 */
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

const version = process.argv[2]
if (!version) {
  console.error('usage: node scripts/rebuild-dmg-blockmap.mjs <version>')
  process.exit(1)
}

const require = createRequire(import.meta.url)
const electronBuilderPackage = require.resolve('electron-builder/package.json')
const blockmapModule = require.resolve('app-builder-lib/out/targets/blockmap/blockmap.js', {
  paths: [dirname(electronBuilderPackage)],
})
const { buildBlockMap } = require(blockmapModule)

const dmg = resolve(`release/BrewPhase-${version}-mac-arm64.dmg`)
const blockmap = `${dmg}.blockmap`
const result = await buildBlockMap(dmg, 'gzip', blockmap)
console.log(`rebuilt ${blockmap}: size=${result.size}, sha512=${result.sha512}`)
