#!/usr/bin/env node
/**
 * DMG 在 electron-builder 生成 latest-mac.yml 之后还会被签名、公证并 staple，
 * 文件字节会变化。这个脚本只更新 DMG 条目的 sha512 / size，避免自动更新
 * 下载到与元数据不匹配的安装包。
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'

const version = process.argv[2]
if (!version) {
  console.error('usage: node scripts/update-latest-mac-metadata.mjs <version>')
  process.exit(1)
}

const dmgName = `BrewPhase-${version}-mac-arm64.dmg`
const dmgPath = `release/${dmgName}`
const metadataPath = 'release/latest-mac.yml'

const sha512 = createHash('sha512').update(readFileSync(dmgPath)).digest('base64')
const size = statSync(dmgPath).size
const lines = readFileSync(metadataPath, 'utf8').split('\n')

let inDmg = false
let updatedSha = false
let updatedSize = false

for (let i = 0; i < lines.length; i += 1) {
  const line = lines[i]
  if (line.trim() === `- url: ${dmgName}` || line.trim() === `url: ${dmgName}`) {
    inDmg = true
    continue
  }
  if (!inDmg) continue
  if (/^\s*-\s*url:/.test(line)) {
    inDmg = false
    continue
  }
  if (/^\s+sha512:/.test(line)) {
    lines[i] = line.replace(/sha512:.*/, `sha512: ${sha512}`)
    updatedSha = true
    continue
  }
  if (/^\s+size:/.test(line)) {
    lines[i] = line.replace(/size:.*/, `size: ${size}`)
    updatedSize = true
    inDmg = false
  }
}

if (!updatedSha || !updatedSize) {
  console.error(`error: could not update ${dmgName} in ${metadataPath}`)
  process.exit(1)
}

writeFileSync(metadataPath, lines.join('\n'))
console.log(`updated ${dmgName}: sha512=${sha512}, size=${size}`)
