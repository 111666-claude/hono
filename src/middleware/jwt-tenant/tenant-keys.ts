/**
 * @module
 * Rotatable multi-tenant JWT key table.
 *
 * The registry keeps an immutable snapshot of the whole key table. Rotating
 * keys (adding a new signing key, retiring an old one, re-pointing a tenant)
 * builds a new snapshot and swaps it in atomically. A verification that has
 * already captured a snapshot keeps using that exact snapshot until it
 * finishes, so a key table change never mutates an in-flight authentication.
 */

import type { SignatureAlgorithm } from '../../utils/jwt/jwa'
import type { SignatureKey } from '../../utils/jwt/jws'

/**
 * One entry in the tenant key table.
 *
 * A key is bound to exactly one tenant. `iss` and `aud` are the values the
 * authenticator requires on every token verified with this key; they may be
 * omitted when issuer/audience checks are not configured for the tenant.
 */
export type TenantKeyEntry = {
  /** Key id, matched against the token's `kid` header. Must be unique. */
  kid: string
  /** The tenant this key belongs to. */
  tenant: string
  /** The verification key (HMAC secret, PEM, JWK, or CryptoKey). */
  key: SignatureKey
  /** Algorithm the key is allowed to verify. */
  alg: SignatureAlgorithm
  /** Required issuer (`iss` claim) for tokens signed with this key. */
  iss?: string | RegExp
  /** Required audience (`aud` claim) for tokens signed with this key. */
  aud?: string | string[] | RegExp
}

/**
 * Immutable view of the key table captured for the duration of one
 * authentication. Lookups never observe later rotations.
 */
export class KeyTableSnapshot {
  readonly #byKid: ReadonlyMap<string, TenantKeyEntry>
  readonly #version: number

  constructor(entries: readonly TenantKeyEntry[], version: number) {
    const byKid = new Map<string, TenantKeyEntry>()
    for (const entry of entries) {
      if (byKid.has(entry.kid)) {
        throw new Error(`duplicate kid in tenant key table: "${entry.kid}"`)
      }
      byKid.set(entry.kid, Object.freeze({ ...entry }))
    }
    // Freeze the map itself so the snapshot cannot be mutated through it.
    Object.freeze(byKid)
    this.#byKid = byKid
    this.#version = version
  }

  /** Monotonic version of the key table this snapshot was built from. */
  get version(): number {
    return this.#version
  }

  /** Number of keys in this snapshot. */
  get size(): number {
    return this.#byKid.size
  }

  /** Resolve a key entry by its `kid`, or `undefined` when unknown. */
  resolve(kid: string): TenantKeyEntry | undefined {
    return this.#byKid.get(kid)
  }

  /** All entries, in insertion order. Used for snapshot cloning on rotation. */
  entries(): readonly TenantKeyEntry[] {
    return Array.from(this.#byKid.values())
  }
}

/**
 * A rotatable table of tenant-bound verification keys.
 *
 * Reads (`snapshot()`) and writes (`rotate()`) are safe to interleave: each
 * read returns the snapshot that was current at call time, and writes only
 * affect subsequent reads.
 */
export class TenantKeyRegistry {
  #snapshot: KeyTableSnapshot

  constructor(entries: readonly TenantKeyEntry[] = []) {
    this.#snapshot = new KeyTableSnapshot(entries, 1)
  }

  /**
   * Capture the current key table snapshot. The returned object stays valid
   * and unchanged across later rotations, which is what makes an in-flight
   * verification immune to a concurrent key table switch.
   */
  snapshot(): KeyTableSnapshot {
    return this.#snapshot
  }

  /**
   * Replace the whole key table atomically and return the new snapshot. New
   * requests observe the new table; requests already holding the previous
   * snapshot finish against the old one.
   */
  rotate(entries: readonly TenantKeyEntry[]): KeyTableSnapshot {
    this.#snapshot = new KeyTableSnapshot(entries, this.#snapshot.version + 1)
    return this.#snapshot
  }

  /**
   * Rotate by applying a producer function to the current entries. The
   * producer must return the full replacement list; it must not mutate the
   * entries it receives, which are already frozen.
   */
  update(
    producer: (current: readonly TenantKeyEntry[]) => readonly TenantKeyEntry[]
  ): KeyTableSnapshot {
    return this.rotate(producer(this.#snapshot.entries()))
  }

  /**
   * Add or replace a single key by `kid`, keeping every other entry. Useful
   * for the common "introduce new key, keep old key during overlap, then drop
   * it" rotation flow.
   */
  upsert(entry: TenantKeyEntry): KeyTableSnapshot {
    return this.update((current) => {
      const rest = current.filter((candidate) => candidate.kid !== entry.kid)
      return [...rest, entry]
    })
  }

  /** Retire a key by `kid`. Throws when the kid is not in the table. */
  revoke(kid: string): KeyTableSnapshot {
    if (!this.#snapshot.resolve(kid)) {
      throw new Error(`cannot revoke unknown kid: "${kid}"`)
    }
    return this.update((current) => current.filter((entry) => entry.kid !== kid))
  }
}
