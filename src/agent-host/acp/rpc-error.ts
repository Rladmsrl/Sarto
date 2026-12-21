// Helpers for extracting structured error details from ACP JSON-RPC RequestError payloads.

/**
 * Extracts a human-readable detail string from a JSON-RPC `error.data` payload when present.
 * Supports plain strings as well as objects carrying `details`, `detail`, `message`, or `error`.
 */
export function extractRpcErrorDetail(data: unknown): string | null {
  if (typeof data === 'string') {
    const trimmed = data.trim()
    return trimmed !== '' ? trimmed : null
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  const record = data as Record<string, unknown>
  for (const key of ['details', 'detail', 'message', 'error'] as const) {
    const value = record[key]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed !== '') return trimmed
    }
  }
  return null
}

/**
 * Formats a JSON-RPC error message combined with any structured `error.data` detail when that
 * detail adds information beyond `error.message`.
 */
export function formatRpcErrorMessage(error: { message: string; data?: unknown }): string {
  const base = error.message.trim()
  const detail = extractRpcErrorDetail(error.data)
  if (!detail) return base
  if (!base) return detail
  if (base.toLowerCase().includes(detail.toLowerCase())) return base
  return `${base}: ${detail}`
}
