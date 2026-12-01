import { readFileSync } from 'node:fs'

/**
 * 平台版本的唯一来源是 package.json 的 version。
 * 源码位置 api/src/version.ts 向上两级是仓库根目录；
 * 编译后 dist/api/src/version.js 向上两级是 dist/，需要再上一级。
 * 依次尝试，认包名，避免把别的 package.json 当平台版本。
 */
const CANDIDATES = [
  new URL('../../package.json', import.meta.url),
  new URL('../../../package.json', import.meta.url),
]

function readVersion(): string {
  for (const url of CANDIDATES) {
    try {
      const pkg = JSON.parse(readFileSync(url, 'utf8')) as { name?: unknown; version?: unknown }
      if (pkg.name !== 'aiops-harness') continue
      if (typeof pkg.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(pkg.version)) {
        return pkg.version
      }
    } catch {
      // 这个位置没有 package.json，继续尝试下一个。
    }
  }
  // 版本读取失败不影响平台启动，界面上显示 unknown。
  return 'unknown'
}

export const VERSION = readVersion()