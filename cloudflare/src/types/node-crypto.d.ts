// The one node:crypto function the Worker uses (nodejs_compat): a synchronous SHA-256 for the database copy fingerprint.
declare module 'node:crypto' {
  interface Hash {
    update(data: string): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha256'): Hash
}
