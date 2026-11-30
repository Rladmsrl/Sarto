// Cross-compatibility tests for Node-native channel primitives (`node:crypto` sync AES-256-GCM)
// and compression (`node:zlib` raw deflate) against WebCrypto `crypto.subtle` and Web Streams.

import { afterEach, describe, expect, it } from 'vitest'
import { Channel, MAX_MESSAGE, setCompression, type ChannelMessage } from '@shared/remote/channel'
import { noblePrimitives } from '@shared/remote/noble-primitives'
import {
  Handshake,
  generateKeyPair,
  importKeyPair,
  type NoisePattern,
  type TransportCiphers,
} from '@shared/remote/noise'
import vectorFile from '@shared/remote/noise-vectors.json'
import { setPrimitives, webCryptoPrimitives } from '@shared/remote/primitives'
import { nodeCompression, nodePrimitives } from './node-channel'

interface NoiseVector {
  protocol_name: string
  init_prologue: string
  init_psks?: string[]
  init_static: string
  init_ephemeral: string
  init_remote_static: string
  resp_prologue: string
  resp_psks?: string[]
  resp_static: string
  resp_ephemeral: string
  handshake_hash: string
  messages: { payload: string; ciphertext: string }[]
}

const VECTORS: NoiseVector[] = vectorFile.vectors
const fromHex = (hex: string): Uint8Array =>
  Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16))
const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

const text = (value: string): Uint8Array => new TextEncoder().encode(value)

function patternBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) out[i] = (i * 37 + 13) & 0xff
  return out
}

/** Bytes that hardly compress, from a linear congruential generator. */
function noiseBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  let state = 1
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    out[i] = state >>> 24
  }
  return out
}

/** Byte equality, which `toEqual` takes seconds over on large arrays. */
const same = (a: Uint8Array | null, b: Uint8Array): boolean =>
  a !== null && Buffer.from(a).equals(Buffer.from(b))

async function webDeflate(body: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([body as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new CompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function webInflate(body: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([body as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

afterEach(() => {
  setPrimitives(webCryptoPrimitives)
})

describe('nodePrimitives <-> WebCrypto interop', () => {
  it('produces identical SHA-256 and HMAC-SHA256 digests', async () => {
    const key = patternBytes(32)
    for (const data of [new Uint8Array(0), text('hello sarto'), patternBytes(4096)]) {
      expect(await nodePrimitives.sha256(data)).toEqual(await webCryptoPrimitives.sha256(data))
      expect(await nodePrimitives.hmacSha256(key, data)).toEqual(
        await webCryptoPrimitives.hmacSha256(key, data),
      )
    }
  })

  it('encrypts and decrypts AES-256-GCM interchangeably with WebCrypto', async () => {
    const key = patternBytes(32)
    const nodeCipher = await nodePrimitives.aesGcm(key)
    const webCipher = await webCryptoPrimitives.aesGcm(key)
    // Mutate the original key buffer to verify nodePrimitives copied it.
    key.fill(0)

    const cases = [
      { nonce: patternBytes(12), plaintext: new Uint8Array(0), ad: new Uint8Array(0) },
      { nonce: patternBytes(12), plaintext: text('small payload'), ad: new Uint8Array(0) },
      { nonce: patternBytes(12), plaintext: text('authenticated'), ad: text('aad-header') },
      { nonce: patternBytes(12), plaintext: patternBytes(32_768), ad: patternBytes(64) },
    ]

    for (const [index, entry] of cases.entries()) {
      const nonce = entry.nonce.slice()
      nonce[11] ^= index

      const sealedByNode = await nodeCipher.seal(nonce, entry.plaintext, entry.ad)
      const sealedByWeb = await webCipher.seal(nonce, entry.plaintext, entry.ad)
      expect(sealedByNode).toEqual(sealedByWeb)

      expect(await webCipher.open(nonce, sealedByNode, entry.ad)).toEqual(entry.plaintext)
      expect(await nodeCipher.open(nonce, sealedByWeb, entry.ad)).toEqual(entry.plaintext)
    }
  })

  it('rejects tampered ciphertext, tampered tag, wrong AAD, and truncated inputs', async () => {
    const key = patternBytes(32)
    const nonce = patternBytes(12)
    const ad = text('associated')
    const plaintext = text('secret message')
    const cipher = await nodePrimitives.aesGcm(key)
    const sealed = await cipher.seal(nonce, plaintext, ad)

    const badBody = sealed.slice()
    badBody[0] ^= 1
    await expect(cipher.open(nonce, badBody, ad)).rejects.toThrow()

    const badTag = sealed.slice()
    badTag[badTag.length - 1] ^= 1
    await expect(cipher.open(nonce, badTag, ad)).rejects.toThrow()

    await expect(cipher.open(nonce, sealed, text('wrong-aad'))).rejects.toThrow()
    await expect(cipher.open(nonce, sealed.subarray(0, 15), ad)).rejects.toThrow()
    await expect(nodePrimitives.aesGcm(new Uint8Array(16))).rejects.toThrow()
  })

  it.each([
    { label: 'WebCrypto', peer: webCryptoPrimitives },
    { label: 'noble', peer: noblePrimitives },
  ])('completes Noise IK handshake and rekey with $label peer', async ({ peer }) => {
    setPrimitives(peer)
    const hostKey = await generateKeyPair()
    setPrimitives(nodePrimitives)
    const deviceKey = await generateKeyPair()

    const initiator = await Handshake.create({
      role: 'initiator',
      pattern: 'IK',
      staticKey: deviceKey,
      remoteStaticKey: hostKey.publicKey,
    })

    setPrimitives(peer)
    const responder = await Handshake.create({
      role: 'responder',
      pattern: 'IK',
      staticKey: hostKey,
      accept: () => true,
    })

    await responder.readMessage(await initiator.writeMessage(text('hi')))
    await initiator.readMessage(await responder.writeMessage(text('welcome')))
    expect(initiator.handshakeHash).toEqual(responder.handshakeHash)

    const a = await initiator.split()
    const b = await responder.split()

    expect(await b.receive.decrypt(await a.send.encrypt(text('from-node')))).toEqual(
      text('from-node'),
    )
    expect(await a.receive.decrypt(await b.send.encrypt(text('from-peer')))).toEqual(
      text('from-peer'),
    )

    await Promise.all([a.send.rekey(), b.receive.rekey()])
    expect(await b.receive.decrypt(await a.send.encrypt(text('after-rekey')))).toEqual(
      text('after-rekey'),
    )
  })

  describe.each(VECTORS)('Noise vector $protocol_name on nodePrimitives', (vector) => {
    const pattern: NoisePattern = vector.protocol_name.includes('psk1') ? 'IKpsk1' : 'IK'

    async function handshakeAs(role: 'initiator' | 'responder'): Promise<Handshake> {
      setPrimitives(nodePrimitives)
      const initiatorStatic = await importKeyPair(fromHex(vector.init_static))
      if (role === 'initiator') {
        return Handshake.create({
          role,
          pattern,
          staticKey: initiatorStatic,
          remoteStaticKey: fromHex(vector.init_remote_static),
          psk: vector.init_psks && fromHex(vector.init_psks[0]),
          prologue: fromHex(vector.init_prologue),
          ephemeral: await importKeyPair(fromHex(vector.init_ephemeral)),
        })
      }
      return Handshake.create({
        role,
        pattern,
        staticKey: await importKeyPair(fromHex(vector.resp_static)),
        accept: (key) => toHex(key) === toHex(initiatorStatic.publicKey),
        psk: vector.resp_psks && fromHex(vector.resp_psks[0]),
        prologue: fromHex(vector.resp_prologue),
        ephemeral: await importKeyPair(fromHex(vector.resp_ephemeral)),
      })
    }

    it.each(['initiator', 'responder'] as const)(
      'reproduces every message and the handshake hash as the %s',
      async (role) => {
        const handshake = await handshakeAs(role)
        let ciphers: TransportCiphers | null = null
        for (const [index, { payload, ciphertext }] of vector.messages.entries()) {
          const sending = (index % 2 === 0) === (role === 'initiator')
          if (!handshake.finished) {
            if (sending) {
              expect(toHex(await handshake.writeMessage(fromHex(payload)))).toBe(ciphertext)
            } else {
              expect(toHex(await handshake.readMessage(fromHex(ciphertext)))).toBe(payload)
            }
            continue
          }
          ciphers ??= await handshake.split()
          if (sending) expect(toHex(await ciphers.send.encrypt(fromHex(payload)))).toBe(ciphertext)
          else expect(toHex(await ciphers.receive.decrypt(fromHex(ciphertext)))).toBe(payload)
        }
        expect(ciphers).not.toBeNull()
        expect(toHex(handshake.handshakeHash)).toBe(vector.handshake_hash)
      },
    )
  })
})

describe('nodeCompression <-> Web CompressionStream interop', () => {
  it('deflates and inflates raw RFC 1951 payloads interchangeably with Web Streams', async () => {
    const payloads = [
      new Uint8Array(0),
      text(JSON.stringify({ type: 'session.patches', text: 'hello '.repeat(500) })),
      patternBytes(12_000),
      // Past the size that goes to the thread pool.
      text('streaming-delta-'.repeat(5_000)),
      noiseBytes(70_000),
    ]

    for (const payload of payloads) {
      const nodeDeflated = await nodeCompression.deflate(payload)
      expect(same(await webInflate(nodeDeflated), payload)).toBe(true)

      const webDeflated = await webDeflate(payload)
      const nodeInflated = await nodeCompression.inflate(webDeflated, MAX_MESSAGE)
      expect(same(nodeInflated, payload)).toBe(true)
    }
  })

  it('enforces exact inflate output limits and rejects corrupt data', async () => {
    const exact = text('a'.repeat(256))
    const compressed = await nodeCompression.deflate(exact)

    expect(await nodeCompression.inflate(compressed, 256)).toEqual(exact)
    expect(await nodeCompression.inflate(compressed, 255)).toBeNull()

    const emptyCompressed = await nodeCompression.deflate(new Uint8Array(0))
    expect(await nodeCompression.inflate(emptyCompressed, 0)).toEqual(new Uint8Array(0))
    expect(await nodeCompression.inflate(compressed, 0)).toBeNull()

    // Zip bomb: small compressed input expanding past limit returns null instead of throwing.
    const bomb = await webDeflate(new Uint8Array(1024 * 1024))
    expect(bomb.length).toBeLessThan(2048)
    expect(await nodeCompression.inflate(bomb, 4096)).toBeNull()
    // When limit exceeds SYNC_ZLIB_BYTES, inflate runs asynchronously on the thread pool.
    expect(await nodeCompression.inflate(bomb, 256 * 1024)).toBeNull()
    // When compressed body exceeds 2048 bytes, inflate runs asynchronously even for small limits.
    const medium = noiseBytes(4096)
    const mediumDeflated = await webDeflate(medium)
    expect(mediumDeflated.length).toBeGreaterThan(2048)
    expect(same(await nodeCompression.inflate(mediumDeflated, 64 * 1024), medium)).toBe(true)
    expect(await nodeCompression.inflate(mediumDeflated, medium.length - 1)).toBeNull()
    // Past the size inflated in the thread pool, the limit holds the same.
    const large = noiseBytes(80 * 1024)
    const big = await webDeflate(large)
    expect(big.length).toBeGreaterThan(64 * 1024)
    expect(same(await nodeCompression.inflate(big, large.length), large)).toBe(true)
    expect(await nodeCompression.inflate(big, large.length - 1)).toBeNull()

    // Corrupt deflate bytes must reject so the channel fails closed.
    await expect(
      nodeCompression.inflate(Uint8Array.of(0xff, 0xff, 0xff, 0xff), 1024),
    ).rejects.toThrow()
  })

  it('exchanges compressed JSON and binary streams across Node and WebCrypto Channel endpoints', async () => {
    setPrimitives(nodePrimitives)
    const deviceKey = await generateKeyPair()
    setPrimitives(webCryptoPrimitives)
    const hostKey = await generateKeyPair()

    setPrimitives(nodePrimitives)
    const init = await Handshake.create({
      role: 'initiator',
      pattern: 'IK',
      staticKey: deviceKey,
      remoteStaticKey: hostKey.publicKey,
    })
    setPrimitives(webCryptoPrimitives)
    const resp = await Handshake.create({
      role: 'responder',
      pattern: 'IK',
      staticKey: hostKey,
      accept: () => true,
    })
    await resp.readMessage(await init.writeMessage())
    await init.readMessage(await resp.writeMessage())
    const [nodeCiphers, webCiphers]: [TransportCiphers, TransportCiphers] = [
      await init.split(),
      await resp.split(),
    ]

    const toWeb: Uint8Array[] = []
    const toNode: Uint8Array[] = []
    const webGot: ChannelMessage[] = []
    const nodeGot: ChannelMessage[] = []
    const errors: Error[] = []

    const nodeChannel = new Channel(nodeCiphers, {
      write: (frame) => toWeb.push(frame),
      message: (msg) => nodeGot.push(msg),
      end: (err) => errors.push(err),
    })
    const webChannel = new Channel(webCiphers, {
      write: (frame) => toNode.push(frame),
      message: (msg) => webGot.push(msg),
      end: (err) => errors.push(err),
    })

    const largeJson: ChannelMessage = {
      kind: 'json',
      value: { type: 'session.patches', body: 'streaming-delta-'.repeat(400) },
    }
    const binary: ChannelMessage = { kind: 'bytes', stream: 7, data: patternBytes(9000) }

    const prevCompression = setCompression(nodeCompression)
    try {
      await nodeChannel.send(largeJson)
      await nodeChannel.send(binary)
    } finally {
      setCompression(prevCompression)
    }

    // Receive on the WebCrypto + Web Streams side.
    for (const frame of toWeb) await webChannel.receive(frame)
    expect(webGot).toEqual([largeJson, binary])

    // Send back from WebCrypto + Web Streams side, receive with nodeCompression.
    await webChannel.send(largeJson)
    setCompression(nodeCompression)
    try {
      for (const frame of toNode) await nodeChannel.receive(frame)
    } finally {
      setCompression(prevCompression)
    }

    expect(nodeGot).toEqual([largeJson])
    expect(errors).toEqual([])
  })
})
