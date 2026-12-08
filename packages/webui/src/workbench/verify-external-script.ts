/**
 * 外部脚本读取验证：绝对路径走授权文件通道，相对路径保持工作区防护。
 */
import { WorkspaceDocTransport } from './app/WorkspaceDocTransport.ts'
import type { FileDialogPort, WorkspacePort } from './api/host.ts'

let ok = 0
let fail = 0

function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    ok += 1
    return
  }
  fail += 1
  console.error(`FAIL ${label}`, detail ?? '')
}

async function rejects(label: string, run: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await run()
    check(label, false, 'expected rejection')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    check(label, pattern.test(message), message)
  }
}

const relativeText = JSON.stringify({ meta: { id: 'relative' }, timeline: { tracks: [] } })
const windowsText = JSON.stringify({ meta: { id: 'windows' }, timeline: { tracks: [] } })
const posixText = JSON.stringify({ meta: { id: 'posix' }, timeline: { tracks: [] } })
const calls: string[] = []

const workspace: WorkspacePort = {
  async root() {
    return 'C:/game/immersive_cinematics'
  },
  async setRoot(path: string) {
    return path
  },
  async listScripts() {
    return ['relative.json']
  },
  async readScript(path: string) {
    calls.push(`workspace:${path}`)
    return path === 'relative.json' ? { text: relativeText, stamp: '1:1' } : null
  },
  async writeScript() {},
  async removeScript() {},
  async scriptStamps() {
    return {}
  },
  async scriptExists(path: string) {
    calls.push(`exists:${path}`)
    return path === 'relative.json'
  },
}

const files: Pick<FileDialogPort, 'readText'> = {
  async readText(path: string) {
    calls.push(`files:${path}`)
    if (path === 'C:\\outside\\windows.json') return windowsText
    if (path === '/tmp/posix.json') return posixText
    return null
  },
}

const transport = new WorkspaceDocTransport({ workspace, files })

const relative = await transport.load('relative.json')
check('相对路径仍走工作区', calls.includes('workspace:relative.json'))
check('相对路径返回原路径', relative.path === 'relative.json')
check('相对路径 JSON 正常解析', (relative.doc as { meta?: { id?: string } }).meta?.id === 'relative')
check('相对路径读原文', await transport.loadRaw('relative.json') === relativeText)

const windows = await transport.load('C:\\outside\\windows.json')
check('Windows 绝对路径走授权文件通道', calls.includes('files:C:\\outside\\windows.json'))
check('Windows 绝对路径不进入工作区读取', !calls.includes('workspace:C:\\outside\\windows.json'))
check('Windows 绝对路径保留原路径', windows.path === 'C:\\outside\\windows.json')
check('Windows 绝对路径 JSON 正常解析', (windows.doc as { meta?: { id?: string } }).meta?.id === 'windows')

const posix = await transport.load('/tmp/posix.json')
check('POSIX 绝对路径保留原路径', posix.path === '/tmp/posix.json')
check('POSIX 绝对路径 JSON 正常解析', (posix.doc as { meta?: { id?: string } }).meta?.id === 'posix')
check('绝对路径存在性走授权读取', await transport.exists('C:\\outside\\windows.json'))
check('绝对路径不存在返回 false', !await transport.exists('C:\\outside\\missing.json'))
check('相对路径存在性仍走工作区', await transport.exists('relative.json'))

await rejects(
  '授权读取缺失的绝对路径明确失败',
  () => transport.load('C:\\outside\\missing.json'),
  /^无法读取外部脚本：C:\\outside\\missing\.json$/,
)

const noFiles = new WorkspaceDocTransport({ workspace })
await rejects(
  '无文件通道的绝对路径明确失败',
  () => noFiles.loadRaw('C:\\outside\\windows.json'),
  /^无法读取外部脚本：.*（未提供读取通道）$/,
)

console.log(`summary ok=${ok} fail=${fail}`)
if (fail > 0) process.exitCode = 1
