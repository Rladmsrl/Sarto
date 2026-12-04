import { access, constants, stat } from 'node:fs/promises'
import type { Platform } from '@shared/platform'

/** Whether a path picked in a file dialog is an executable program. */
export async function isExecutableFile(
  path: string,
  platform: Platform = process.platform as Platform,
): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false
    if (platform !== 'win32') await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}
