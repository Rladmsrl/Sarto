// Static checks that identify desktop GUI application executables (Windows PE GUI subsystem
// binaries such as `Antigravity.exe`, or macOS `.app/Contents/MacOS/*` bundle binaries) without
// spawning them, so Sarto never launches desktop IDE apps when probing or running CLI harnesses.

import { open, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'

const DOS_MAGIC = 0x5a4d // 'MZ'
const PE_SIGNATURE = 0x00004550 // 'PE\0\0'
const PE32_MAGIC = 0x010b
const PE32_PLUS_MAGIC = 0x020b
const IMAGE_SUBSYSTEM_WINDOWS_GUI = 2

const DOS_HEADER_BYTES = 64
const PE_OFFSET_FIELD = 0x3c
const PE_HEADER_BYTES = 96
const MIN_OPTIONAL_HEADER_SIZE = 70
const MAX_PE_OFFSET = 16 * 1024 * 1024
const MAX_INFO_PLIST_BYTES = 256 * 1024

const MAC_APP_BUNDLE_EXEC = /^(?:(.*)\/)?([^/]+\.app)\/Contents\/MacOS\/.+$/i
/** Known CLI harnesses distributed inside a macOS `.app/Contents/MacOS/` layout (not desktop IDEs). */
const KNOWN_MAC_CLI_APP_BUNDLES: ReadonlySet<string> = new Set(['junie.app'])
const LS_BACKGROUND_ONLY_TRUE =
  /<key>\s*LSBackgroundOnly\s*<\/key>\s*(?:<true\s*\/>|<string>\s*(?:1|YES|true)\s*<\/string>)/i

function macAppBundleOf(file: string): { bundlePath: string; bundleName: string } | null {
  const match = MAC_APP_BUNDLE_EXEC.exec(file)
  if (!match) return null
  const prefix = match[1]
  const bundleName = match[2]!
  const bundlePath = prefix !== undefined ? `${prefix}/${bundleName}` : bundleName
  return { bundlePath, bundleName }
}

/**
 * Whether a path points inside a macOS desktop `.app` bundle's `Contents/MacOS/` directory.
 * CLI helpers shipped under `Contents/Resources/` and known CLI `.app` bundles (such as JetBrains
 * `junie.app`) are not flagged.
 */
export function isMacAppBundleExecutable(file: string): boolean {
  const bundle = macAppBundleOf(file)
  if (!bundle) return false
  return !KNOWN_MAC_CLI_APP_BUNDLES.has(bundle.bundleName.toLowerCase())
}

async function isMacBackgroundOnlyBundle(bundlePath: string): Promise<boolean> {
  const plistPath = path.posix.join(bundlePath, 'Contents', 'Info.plist')
  let handle
  try {
    handle = await open(plistPath, 'r')
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_INFO_PLIST_BYTES) return false
    const buf = Buffer.alloc(stat.size)
    const { bytesRead } = await handle.read(buf, 0, stat.size, 0)
    return LS_BACKGROUND_ONLY_TRUE.test(buf.toString('utf8', 0, bytesRead))
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function isMacGuiBundleExecutable(file: string): Promise<boolean> {
  const bundle = macAppBundleOf(file)
  if (!bundle) return false
  if (KNOWN_MAC_CLI_APP_BUNDLES.has(bundle.bundleName.toLowerCase())) return false
  if (await isMacBackgroundOnlyBundle(bundle.bundlePath)) return false
  return true
}

/**
 * Reads the PE optional header of a Windows `.exe` and returns true only when it positively
 * identifies as a Windows GUI subsystem executable (`IMAGE_SUBSYSTEM_WINDOWS_GUI = 2`).
 * Non-PE files, console executables (`IMAGE_SUBSYSTEM_WINDOWS_CUI = 3`), and unreadable files
 * return false.
 */
export async function isWindowsGuiExecutable(file: string): Promise<boolean> {
  if (path.win32.extname(file).toLowerCase() !== '.exe') return false
  let handle
  try {
    handle = await open(file, 'r')
    const dos = Buffer.alloc(DOS_HEADER_BYTES)
    const dosRead = await handle.read(dos, 0, DOS_HEADER_BYTES, 0)
    if (dosRead.bytesRead < DOS_HEADER_BYTES) return false
    if (dos.readUInt16LE(0) !== DOS_MAGIC) return false
    const peOffset = dos.readUInt32LE(PE_OFFSET_FIELD)
    if (peOffset < DOS_HEADER_BYTES || peOffset > MAX_PE_OFFSET) return false

    const pe = Buffer.alloc(PE_HEADER_BYTES)
    const peRead = await handle.read(pe, 0, PE_HEADER_BYTES, peOffset)
    if (peRead.bytesRead < 94) return false
    if (pe.readUInt32LE(0) !== PE_SIGNATURE) return false
    // COFF FileHeader (20 bytes) starts at peOffset + 4; SizeOfOptionalHeader is at offset 20.
    if (pe.readUInt16LE(20) < MIN_OPTIONAL_HEADER_SIZE) return false
    // OptionalHeader starts at peOffset + 24; Subsystem sits at OptionalHeader + 68 (offset 92)
    // in both PE32 (0x10b) and PE32+ (0x20b).
    const magic = pe.readUInt16LE(24)
    if (magic !== PE32_MAGIC && magic !== PE32_PLUS_MAGIC) return false
    return pe.readUInt16LE(92) === IMAGE_SUBSYSTEM_WINDOWS_GUI
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * Whether `file` is a desktop GUI application binary on `platform` rather than a CLI executable.
 * Resolves symlinks when possible so links pointing at GUI apps are caught without executing them.
 */
export async function isDesktopAppBinary(file: string, platform: Platform): Promise<boolean> {
  if (platform === 'darwin') {
    if (await isMacGuiBundleExecutable(file)) return true
    const real = await realpath(file).catch(() => null)
    return real !== null && real !== file && (await isMacGuiBundleExecutable(real))
  }
  if (platform === 'win32') {
    if (await isWindowsGuiExecutable(file)) return true
    const real = await realpath(file).catch(() => null)
    return real !== null && real !== file && (await isWindowsGuiExecutable(real))
  }
  return false
}
