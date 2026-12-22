/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 跨进程安全的原子文件写入与进程存活探针。
 * - `writeFileAtomic`：同目录临时文件 + `rename` 原子替换，防止多进程并发写 `~/.duckmap/*.json` 时产生半写 JSON 损坏；
 * - `isProcessAlive` / `parseProcInstancePid`：供 DuckDB spill 与 SQL Console 临时目录清理识别“已退出 PID”的孤儿目录，避免误删运行中其他进程的工作目录。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

let atomicTmpSeq = 0

export interface AtomicWriteOptions {
  mode?: number
}

/** 原子写入文本或二进制文件（自动建父目录；先写同目录临时文件再 rename 替换）。 */
export async function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const suffix = `${process.pid}.${++atomicTmpSeq}.${randomBytes(3).toString('hex')}`
  const tmpPath = `${filePath}.tmp.${suffix}`
  try {
    const mode = opts.mode ?? 0o600
    if (typeof data === 'string') {
      await writeFile(tmpPath, data, { encoding: 'utf8', mode })
    } else {
      await writeFile(tmpPath, data, { mode })
    }
    await rename(tmpPath, filePath)
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

/** 从进程隔离临时目录名 `proc-<pid>-<hex>` 解析 PID；不匹配返回 null。 */
export function parseProcInstancePid(dirName: string): number | null {
  const m = /^proc-(\d+)-[a-f0-9]+$/i.exec(dirName)
  if (!m) return null
  const pid = Number(m[1])
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

/** 判断指定 PID 当前是否仍存活（`ESRCH` 明确表示已退出；`EPERM` 表示存活但属其他用户）。 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ESRCH') return false
    // EPERM 等错误说明进程存在但无权发信号，按存活保守处理，防止误删
    return true
  }
}

/**
 * 清理指定根目录下已退出进程的孤儿 `proc-<pid>-<hex>` 临时目录：
 * - 仅匹配 `proc-<pid>-<hex>` 命名；
 * - 跳过当前实例目录 `skipName`；
 * - 通过 `isProcessAlive(pid)` 确认原进程已退出（ESRCH）且 `mtime` 超过宽限期 `graceMs` 后才递归删除，
 *   彻底避免多进程并发运行时互相误删活跃临时文件。
 */
export async function sweepDeadProcTempDirs(
  baseDir: string,
  opts: {
    skipName?: string
    nowMs?: number
    graceMs?: number
    isAlive?: (pid: number) => boolean
  } = {},
): Promise<string[]> {
  const removed: string[] = []
  const nowMs = opts.nowMs ?? Date.now()
  const graceMs = opts.graceMs ?? 5 * 60_000
  const checkAlive = opts.isAlive ?? isProcessAlive
  let entries
  try {
    entries = await readdir(baseDir, { withFileTypes: true })
  } catch {
    return removed
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    if (opts.skipName && ent.name === opts.skipName) continue
    const pid = parseProcInstancePid(ent.name)
    if (pid === null) continue
    if (checkAlive(pid)) continue
    const full = join(baseDir, ent.name)
    try {
      const st = await stat(full)
      if (nowMs - st.mtimeMs < graceMs) continue
      await rm(full, { recursive: true, force: true })
      removed.push(ent.name)
    } catch {
      // 忽略单个目录清理失败
    }
  }
  return removed
}
