// Locks a backup file so that only the holder of a private key can open it.
// The server has the public half and can lock, never open. The opening side is
// ops/scripts/backup-unlock.mjs, written apart from this file on purpose: each
// proves that the other follows the format below.
//
// Used only by a deployment that has a lock key.
//
// Format (one file, any size, written as a stream):
//   line 1   BOSLOCK1
//   line 2   JSON { alg, keyFingerprint, wrappedKey, pieceBytes, plainBytes, name, createdAt }
//   then     pieces: AES-256-GCM of pieceBytes of the file (the last may be shorter), each with its 16-byte tag
// The AES key is random for each file and wrapped with RSA-OAEP. A piece's
// nonce is its number, so pieces cannot change places. Every tag also covers
// the two lines above and whether the piece is the last, so neither the
// header nor the end of the file can be changed or cut without notice.
//
// What it does not prove: who locked the file. The public half is enough to
// make one, so a file from a place others can write to is ours only when its
// SHA-256 is the one our own server wrote down.
export const LOCKED_BACKUP_MAGIC = 'BOSLOCK1'
export const LOCKED_BACKUP_ALGORITHM = 'RSA-OAEP-SHA256+AES-256-GCM'
export const LOCKED_BACKUP_PIECE_BYTES = 1024 * 1024
const TAG_BYTES = 16
const MIN_RSA_BITS = 3072

const base64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes))

function publicKeyDer(pem: string): Uint8Array<ArrayBuffer> {
  if (/PRIVATE KEY/.test(pem)) throw new Error('This is a private key. The server only ever gets the public one.')
  const body = /-----BEGIN PUBLIC KEY-----([\s\S]+?)-----END PUBLIC KEY-----/.exec(pem)?.[1]
  if (!body) throw new Error('The backup lock is not a public key in PEM form.')
  return Uint8Array.from(atob(body.replace(/\s+/g, '')), (char) => char.charCodeAt(0))
}

/** Which key pair opens the file, without telling anything about the key. Same form as ops/scripts/ops-crypto.mjs. */
export async function backupLockFingerprint(publicKeyPem: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', publicKeyDer(publicKeyPem)))
  return `sha256:${[...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

function pieceNonce(index: number): Uint8Array<ArrayBuffer> {
  const nonce = new Uint8Array(12)
  new DataView(nonce.buffer).setBigUint64(4, BigInt(index))
  return nonce
}

/**
 * The locked form of `source`, which must hold exactly `plainBytes` bytes: a
 * shorter or longer source ends the stream with an error, so a half-read
 * backup never becomes a file that looks complete. `size` is exact and known
 * before the first byte, as an upload needs it. `name` is the file name before
 * locking (.json or .json.gz), so the opened file gets the right one again.
 */
export async function lockBackup(
  source: ReadableStream<Uint8Array>,
  { plainBytes, name, createdAt = new Date().toISOString() }: { plainBytes: number; name: string; createdAt?: string },
  publicKeyPem: string,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number; keyFingerprint: string }> {
  if (!Number.isSafeInteger(plainBytes) || plainBytes <= 0) throw new Error('The size of the backup is not known.')
  const publicKey = await crypto.subtle.importKey('spki', publicKeyDer(publicKeyPem), { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['encrypt'])
  if (!((publicKey.algorithm as unknown as { modulusLength?: number }).modulusLength! >= MIN_RSA_BITS)) throw new Error(`The backup lock needs a key of at least ${MIN_RSA_BITS} bits.`)
  const fileKeyBytes = crypto.getRandomValues(new Uint8Array(32))
  const wrappedKey = new Uint8Array(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, publicKey, fileKeyBytes) as ArrayBuffer)
  const fileKey = await crypto.subtle.importKey('raw', fileKeyBytes, 'AES-GCM', false, ['encrypt'])
  fileKeyBytes.fill(0)

  const keyFingerprint = await backupLockFingerprint(publicKeyPem)
  const header = new TextEncoder().encode(`${LOCKED_BACKUP_MAGIC}\n${JSON.stringify({
    alg: LOCKED_BACKUP_ALGORITHM, keyFingerprint, wrappedKey: base64(wrappedKey), pieceBytes: LOCKED_BACKUP_PIECE_BYTES, plainBytes, name, createdAt,
  })}\n`)
  const headerDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', header))
  const pieces = Math.ceil(plainBytes / LOCKED_BACKUP_PIECE_BYTES)

  const reader = source.getReader()
  let rest: Uint8Array = new Uint8Array(0)
  let nextPiece = 0
  let headerSent = false
  // Exactly `wanted` bytes, or fewer when the source ends.
  const take = async (wanted: number): Promise<Uint8Array<ArrayBuffer>> => {
    const piece = new Uint8Array(wanted)
    let filled = 0
    while (filled < wanted) {
      if (!rest.length) {
        const next = await reader.read()
        if (next.done) return piece.slice(0, filled)
        rest = next.value
        continue
      }
      const part = rest.subarray(0, wanted - filled)
      piece.set(part, filled)
      filled += part.length
      rest = rest.subarray(part.length)
    }
    return piece
  }

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!headerSent) {
          headerSent = true
          controller.enqueue(header)
          return
        }
        const last = nextPiece === pieces - 1
        const wanted = last ? plainBytes - nextPiece * LOCKED_BACKUP_PIECE_BYTES : LOCKED_BACKUP_PIECE_BYTES
        const piece = await take(wanted)
        if (piece.length !== wanted || (last && (await take(1)).length)) throw new Error('The backup is not as long as it was said to be.')
        const additionalData = new Uint8Array([...headerDigest, last ? 1 : 0])
        controller.enqueue(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: pieceNonce(nextPiece), additionalData }, fileKey, piece) as ArrayBuffer))
        nextPiece += 1
        if (last) controller.close()
      } catch (error) {
        await reader.cancel(error).catch(() => {})
        controller.error(error)
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return { stream, size: header.length + plainBytes + pieces * TAG_BYTES, keyFingerprint }
}
