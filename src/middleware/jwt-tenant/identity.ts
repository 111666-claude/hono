/**
 * @module
 * The immutable identity published by a successful multi-tenant
 * authentication.
 */

import type { JWTPayload } from '../../utils/jwt/types'

/**
 * The single, immutable result of an atomic authentication.
 *
 * An identity is constructed only after signature verification, issuer and
 * audience checks, and tenant binding have all succeeded. It is deeply frozen
 * before it is published into the request context, so downstream handlers and
 * later middleware cannot alter the authenticated identity. A new request that
 * authenticates again always gets a fresh object — identities are never
 * cached across requests or reused between tenants.
 */
export type AuthIdentity = {
  /** The tenant the authenticated token is bound to. */
  readonly tenant: string
  /** The `kid` of the key entry that verified the token. */
  readonly kid: string
  /** The algorithm used to verify the signature. */
  readonly alg: string
  /** The verified JWT claims. */
  readonly payload: Readonly<JWTPayload>
  /** Key-table version the verification ran against. */
  readonly keyTableVersion: number
}

/**
 * Build and freeze an identity. The payload is JSON, so every plain object and
 * array it contains is frozen recursively; primitive claim values are already
 * immutable. The identity object itself is frozen last.
 */
export const freezeIdentity = (identity: AuthIdentity): AuthIdentity => {
  deepFreeze(identity.payload)
  return Object.freeze(identity)
}

const deepFreeze = (value: unknown): void => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return
  }
  Object.freeze(value)
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child)
  }
}
