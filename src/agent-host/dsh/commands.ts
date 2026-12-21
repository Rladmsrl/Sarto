// DeepSeek Harness `session/query` RPC capability helpers.

import { compareVersions, normalizeVersion } from '../versions'

/** First `@deepseek-ai/dsh` release whose SDK server implements `session/query`. */
export const DSH_QUERY_MIN_VERSION = '0.2.2-alpha.3'

/**
 * Whether a DeepSeek Harness runtime version is known to support `session/query`.
 * Unknown or non-semver versions return `true` until a runtime explicitly rejects `session/query`.
 */
export function supportsDshQuery(version: string | null | undefined): boolean {
  if (!version) return true
  const normalized = normalizeVersion(version)
  if (!normalized) return true
  return compareVersions(normalized, DSH_QUERY_MIN_VERSION) >= 0
}
