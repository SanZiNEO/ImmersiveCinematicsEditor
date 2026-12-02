/**
 * 旧版脚本扫描 / 备份 / 写回（Electron 主进程专用）。
 *
 * 转换本身在 `src/features/migration/legacyV3.ts` 完成；这里只做文件边界：
 * 只扫描 `<workspace>/scripts` 下的 .json，备份到 `<workspace>/legacy-v3-backup/`，
 * 已存在的备份绝不覆盖，全部备份成功后才写目标文件。
 */
const fsp = require('node:fs/promises')
const path = require('node:path')

const SCRIPTS_DIR = 'scripts'
const BACKUP_DIR = 'legacy-v3-backup'
const MAX_FILES = 10000
const MAX_FILE_BYTES = 20 * 1024 * 1024

function normalizeRelative(relativePath) {
  if (typeof relativePath !== 'string') return null
  const raw = relativePath.replace(/\\/g, '/').trim()
  if (raw === '' || raw.length > 512) return null
  if (!raw.toLowerCase().endsWith('.json')) return null
  const segments = raw.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null
    if (/^[a-zA-Z]:/.test(segment)) return null
  }
  return segments.join('/')
}

function under(base, target) {
  const resolvedBase = path.resolve(base)
  const resolved = path.resolve(target)
  return resolved === resolvedBase || resolved.startsWith(resolvedBase + path.sep)
}

async function walk(dir, prefix, out) {
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      await walk(path.join(dir, entry.name), relative, out)
      continue
    }
    if (!entry.isFile()) continue
    if (!entry.name.toLowerCase().endsWith('.json')) continue
    if (entry.name.endsWith('.bak') || entry.name.includes('.tmp-')) continue
    out.push(relative)
  }
}

async function scanWorkspace(root) {
  const scriptsDir = path.join(root, SCRIPTS_DIR)
  const paths = []
  await walk(scriptsDir, '', paths)
  if (paths.length > MAX_FILES) throw new Error(`脚本超过 ${MAX_FILES} 个，拒绝扫描`)
  const files = []
  for (const relative of paths) {
    const absolute = path.join(scriptsDir, ...relative.split('/'))
    try {
      const stat = await fsp.stat(absolute)
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue
      files.push({ path: relative, text: await fsp.readFile(absolute, 'utf8') })
    } catch {
      // 扫描阶段跳过不可读文件；转换阶段会重新读取并报告。
    }
  }
  return {
    root,
    backupRoot: path.join(root, BACKUP_DIR),
    files,
  }
}

async function writeAtomic(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    await fsp.writeFile(temp, text, 'utf8')
    await fsp.rename(temp, file)
  } catch (error) {
    try {
      await fsp.unlink(temp)
    } catch {
      // ignore
    }
    throw error
  }
}

async function convertFiles(root, items) {
  const errors = []
  const backupRoot = path.join(root, BACKUP_DIR)
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, converted: [], backupRoot, errors: [{ path: '', error: '没有选择脚本' }] }
  }
  if (items.length > MAX_FILES) {
    return { ok: false, converted: [], backupRoot, errors: [{ path: '', error: `一次最多转换 ${MAX_FILES} 个脚本` }] }
  }

  const prepared = []
  for (const item of items) {
    if (item === null || typeof item !== 'object' || typeof item.path !== 'string' || typeof item.text !== 'string') {
      errors.push({ path: String(item?.path ?? ''), error: '转换参数格式错误' })
      continue
    }
    const relative = normalizeRelative(item.path)
    if (relative === null) {
      errors.push({ path: item.path, error: '非法脚本路径' })
      continue
    }
    const absolute = path.join(root, SCRIPTS_DIR, ...relative.split('/'))
    const backup = path.join(backupRoot, ...relative.split('/'))
    if (!under(path.join(root, SCRIPTS_DIR), absolute)) {
      errors.push({ path: relative, error: '脚本路径越界' })
      continue
    }
    if (!under(backupRoot, backup)) {
      errors.push({ path: relative, error: '备份路径越界' })
      continue
    }
    try {
      const stat = await fsp.stat(absolute)
      if (!stat.isFile()) {
        errors.push({ path: relative, error: '目标不是文件' })
        continue
      }
      if (stat.size > MAX_FILE_BYTES) {
        errors.push({ path: relative, error: '脚本超过大小上限' })
        continue
      }
      const original = await fsp.readFile(absolute, 'utf8')
      try {
        JSON.parse(item.text)
      } catch (error) {
        errors.push({ path: relative, error: `转换结果不是合法 JSON：${error instanceof Error ? error.message : String(error)}` })
        continue
      }
      if (await fsp.stat(backup).then(() => true).catch(() => false)) {
        errors.push({ path: relative, error: '备份已存在，不覆盖；请先人工处理旧备份' })
        continue
      }
      prepared.push({ relative, absolute, backup, original, text: item.text })
    } catch (error) {
      errors.push({ path: relative, error: error instanceof Error ? error.message : String(error) })
    }
  }
  if (errors.length > 0) {
    return { ok: false, converted: [], backupRoot, errors }
  }

  for (const item of prepared) {
    try {
      await fsp.mkdir(path.dirname(item.backup), { recursive: true })
      await fsp.writeFile(item.backup, item.original, { encoding: 'utf8', flag: 'wx' })
    } catch (error) {
      errors.push({ path: item.relative, error: `备份失败：${error instanceof Error ? error.message : String(error)}` })
    }
  }
  if (errors.length > 0) {
    return { ok: false, converted: [], backupRoot, errors }
  }

  const converted = []
  for (const item of prepared) {
    try {
      await writeAtomic(item.absolute, item.text)
      converted.push(item.relative)
    } catch (error) {
      errors.push({ path: item.relative, error: `写入失败：${error instanceof Error ? error.message : String(error)}` })
    }
  }
  return { ok: errors.length === 0, converted, backupRoot, errors }
}

module.exports = { scanWorkspace, convertFiles, normalizeRelative }
