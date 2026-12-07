// Binary transfer helpers between worker threads: large exclusive Uint8Arrays move zero-copy
// via Transferable, while buffers < 16 KB or sharing an underlying ArrayBuffer (such as Node's
// 8 KB Buffer slab pool) avoid accidental detachment.

/** Minimum byte length for Transferable zero-copy (strictly above Node's 8 KB Buffer pool slab). */
export const TRANSFER_THRESHOLD_BYTES = 16 * 1024

/**
 * Returns `u8`'s underlying `ArrayBuffer` when it can be safely detached and transferred zero-copy,
 * or `null` otherwise:
 * - length >= 16 KB (tiny buffers are cheap to clone and may come from Node's 8 KB slab pool)
 * - view covers the entire backing buffer (`byteOffset === 0 && byteLength === buffer.byteLength`)
 * - backing buffer is a plain `ArrayBuffer` (not `SharedArrayBuffer`)
 */
export function detachableBuffer(u8: Uint8Array): ArrayBuffer | null {
  if (
    u8.byteLength >= TRANSFER_THRESHOLD_BYTES &&
    u8.byteOffset === 0 &&
    u8.byteLength === u8.buffer.byteLength &&
    u8.buffer instanceof ArrayBuffer
  ) {
    return u8.buffer
  }
  return null
}

/**
 * Prepares a `Uint8Array` and optional `Transferable` for cross-thread posting:
 * - < 16 KB: returned as-is for regular structured clone;
 * - >= 16 KB and exclusive: transferred zero-copy;
 * - >= 16 KB and shared/sliced: copied into an isolated buffer first so external memory is not detached.
 */
export function prepareTransferable(u8: Uint8Array): {
  view: Uint8Array
  transfer: ArrayBuffer | null
} {
  if (u8.byteLength < TRANSFER_THRESHOLD_BYTES) {
    return { view: u8, transfer: null }
  }
  const direct = detachableBuffer(u8)
  if (direct) {
    return { view: u8, transfer: direct }
  }
  // Node's `Buffer.prototype.slice()` shares its backing buffer; allocate a fresh Uint8Array to isolate it.
  const isolated = new Uint8Array(u8.byteLength)
  isolated.set(u8)
  return { view: isolated, transfer: isolated.buffer }
}
