// Node.js's own compression and synchronous AES-256-GCM for the remote channels, instead of Web
// Streams and the asynchronous WebCrypto. Kept in `src/remote-host/` so that no page's bundle
// takes in a `node:*` module. Neither changes a byte on the wire.

import { createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto'
import { promisify } from 'node:util'
import { deflateRaw, deflateRawSync, inflateRaw, inflateRawSync, type ZlibOptions } from 'node:zlib'
import { setCompression, type Compression } from '@shared/remote/channel'
import {
  setPrimitives,
  webCryptoPrimitives,
  type AesGcm,
  type Primitives,
} from '@shared/remote/primitives'

const AES_256_KEY_LEN = 32
const AES_GCM_TAG_LEN = 16

/**
 * Bodies up to this size are deflated at once, which costs less than a trip to the thread pool;
 * larger ones go there, so a message of megabytes never holds up the event loop.
 */
const SYNC_ZLIB_BYTES = 64 * 1024

/**
 * Compressed payloads can expand many times over, so inflate runs synchronously only when both
 * the compressed input is small and the output limit fits within `SYNC_ZLIB_BYTES`.
 */
const SYNC_INFLATE_INPUT_BYTES = 2048

const deflateRawAsync = promisify(deflateRaw) as (body: Uint8Array) => Promise<Buffer>
const inflateRawAsync = promisify(inflateRaw) as (
  body: Uint8Array,
  options: ZlibOptions,
) => Promise<Buffer>

function toUint8Array(buf: Buffer): Uint8Array {
  // Detach from Node's shared Buffer pool slabs so callers receive an exact-sized ArrayBuffer.
  return buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength
    ? new Uint8Array(buf.buffer)
    : new Uint8Array(buf)
}

/** Raw deflate (RFC 1951) backed by `node:zlib` instead of Web Streams (`Blob` + `Response`). */
export const nodeCompression: Compression = {
  deflate: async (body) =>
    toUint8Array(
      body.length <= SYNC_ZLIB_BYTES ? deflateRawSync(body) : await deflateRawAsync(body),
    ),
  inflate: async (body, limit) => {
    if (limit < 0) return null
    try {
      // Node's `maxOutputLength` must be >= 1; for `limit === 0`, cap at 1 byte and check length.
      const options = { maxOutputLength: Math.max(1, limit) }
      const inflated =
        body.length <= SYNC_INFLATE_INPUT_BYTES && limit <= SYNC_ZLIB_BYTES
          ? inflateRawSync(body, options)
          : await inflateRawAsync(body, options)
      if (inflated.length > limit) return null
      return toUint8Array(inflated)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') return null
      throw error
    }
  },
}

function nodeAesGcm(key: Uint8Array): AesGcm {
  if (key.length !== AES_256_KEY_LEN) {
    throw new RangeError(`AES-256-GCM key must be ${AES_256_KEY_LEN} bytes`)
  }
  const raw = Buffer.from(key)
  return {
    seal: async (nonce, plaintext, ad) => {
      const cipher = createCipheriv('aes-256-gcm', raw, nonce, {
        authTagLength: AES_GCM_TAG_LEN,
      })
      if (ad.length > 0) cipher.setAAD(ad)
      const encrypted = cipher.update(plaintext)
      const final = cipher.final()
      const tag = cipher.getAuthTag()
      const out = new Uint8Array(encrypted.length + final.length + tag.length)
      out.set(encrypted, 0)
      if (final.length > 0) out.set(final, encrypted.length)
      out.set(tag, encrypted.length + final.length)
      return out
    },
    open: async (nonce, ciphertext, ad) => {
      if (ciphertext.length < AES_GCM_TAG_LEN) {
        throw new Error('AES-GCM ciphertext is shorter than the authentication tag')
      }
      const body = ciphertext.subarray(0, ciphertext.length - AES_GCM_TAG_LEN)
      const tag = ciphertext.subarray(ciphertext.length - AES_GCM_TAG_LEN)
      const decipher = createDecipheriv('aes-256-gcm', raw, nonce, {
        authTagLength: AES_GCM_TAG_LEN,
      })
      if (ad.length > 0) decipher.setAAD(ad)
      decipher.setAuthTag(tag)
      const decrypted = decipher.update(body)
      const final = decipher.final()
      if (final.length === 0) return toUint8Array(decrypted)
      const out = new Uint8Array(decrypted.length + final.length)
      out.set(decrypted, 0)
      out.set(final, decrypted.length)
      return out
    },
  }
}

/**
 * Noise channel primitives using synchronous `node:crypto` for hot-path AES-256-GCM and SHA-256
 * while keeping WebCrypto X25519 keys for full compatibility with existing `CryptoKey` callers.
 */
export const nodePrimitives: Primitives = {
  name: 'NodeCrypto',
  sha256: async (data) => toUint8Array(createHash('sha256').update(data).digest()),
  hmacSha256: async (key, data) => toUint8Array(createHmac('sha256', key).update(data).digest()),
  aesGcm: async (key) => nodeAesGcm(key),
  generateKeyPair: webCryptoPrimitives.generateKeyPair,
  importKeyPair: webCryptoPrimitives.importKeyPair,
  isPrivateKey: webCryptoPrimitives.isPrivateKey,
  dh: webCryptoPrimitives.dh,
}

let installed = false

/** Registers Node-native compression and crypto primitives once per remote-host process. */
export function installNodeRemoteRuntime(): void {
  if (installed) return
  installed = true
  setCompression(nodeCompression)
  setPrimitives(nodePrimitives)
}
