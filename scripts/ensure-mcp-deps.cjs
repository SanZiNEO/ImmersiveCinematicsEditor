/**
 * electron-builder beforePack：确保本机 MCP stdio 包依赖已安装（Issue #7）。
 *
 * electron-builder.yml 的 extraResources 会把 tool/mcp（含 node_modules）复制到
 * resources/mcp；干净 checkout 直接 `npx electron-builder --win` 时若缺依赖，
 * 安装包里会只剩一个跑不起来的入口。这里在打包前补齐，已装则跳过。
 */
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const DEPENDENCIES = ['@modelcontextprotocol/sdk', 'zod']

function missingDependencies(root) {
  return DEPENDENCIES.filter((dependency) => {
    const manifest = path.join(root, 'node_modules', ...dependency.split('/'), 'package.json')
    return !fs.existsSync(manifest)
  })
}

module.exports = async function ensureMcpDependencies(context) {
  const projectDir = context?.packager?.projectDir ?? path.resolve(__dirname, '..')
  const root = path.join(projectDir, 'tool', 'mcp')
  const entry = path.join(root, 'index.js')
  if (!fs.existsSync(entry)) {
    throw new Error(`缺少 MCP stdio 入口：${entry}`)
  }
  if (missingDependencies(root).length === 0) return

  // 安装脚本与 README 一致；node_modules 不在 git 里，必须由打包机补齐。
  // Windows 的 npm.cmd 必须经 shell 启动；命令与参数全是静态文本、目录走 cwd，
  // 不拼接任何项目路径，避免 shell 注入/空格问题。
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', [
    'install',
    '--no-audit',
    '--no-fund',
  ], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })

  const stillMissing = missingDependencies(root)
  if (stillMissing.length > 0) {
    throw new Error(`MCP stdio 依赖安装失败：${stillMissing.join('、')}`)
  }
}
