/**
 * @module
 * Atomic multi-tenant JWT authentication.
 *
 * `authenticate` runs the whole security pipeline against one captured key
 * table snapshot:
 *
 *   1. decode the token header and require a known `kid`
 *   2. resolve the tenant-bound key entry from the snapshot
 *   3. verify the signature and every time/issuer/audience claim
 *   4. bind the token to the tenant that owns the verifying key
 *
 * It either throws a distinguishable error or returns a single frozen
 * {@link AuthIdentity}. There is no step at which a partially validated token
 * can escape into the request context, and the snapshot guarantees a
 * concurrent key rotation cannot change the key mid-verification.
 */

import { decodeHeader, verify } from '../../utils/jwt/jwt'
import { JwtAlgorithmMismatch, JwtHeaderInvalid, JwtTokenExpired } from '../../utils/jwt/types'
import type { JWTPayload } from '../../utils/jwt/types'
import { JwtTenantMismatch, JwtTenantTokenExpired, JwtUnknownKid } from './errors'
import { freezeIdentity } from './identity'
import type { AuthIdentity } from './identity'
import type { KeyTableSnapshot, TenantKeyEntry } from './tenant-keys'

export type AuthenticateOptions = {
  /**
   * Name of the claim carrying the tenant identifier. Defaults to `tenant`.
   */
  tenantClaim?: string
  /**
   * When true, a token without the tenant claim is rejected with
   * {@link JwtTenantMismatch}. When false, the key entry's tenant is used and
   * the token is not required to carry the claim. Defaults to true.
   */
  requireTenantClaim?: boolean
  /**
   * Extra verification options applied on top of the key entry's own
   * `iss`/`aud`. The key entry values take precedence for issuer/audience so
   * the binding can never be widened by per-request options.
   */
  typ?: string | string[]
  nbf?: boolean
  exp?: boolean
  iat?: boolean
}

/**
 * Authenticate a token against a fixed key table snapshot.
 *
 * @throws {JwtUnknownKid} the header has no `kid` or it is not in the snapshot
 * @throws {JwtTenantTokenExpired} the token's `exp` has passed
 * @throws {JwtTenantMismatch} the token's tenant claim does not match the key's tenant
 * @throws {JwtHeaderInvalid | JwtTokenInvalid} malformed header/token
 * plus the other core JWT verification errors (issuer, audience, signature, …)
 */
export const authenticate = async (
  token: string,
  snapshot: KeyTableSnapshot,
  options: AuthenticateOptions = {}
): Promise<AuthIdentity> => {
  const tenantClaim = options.tenantClaim ?? 'tenant'
  const requireTenantClaim = options.requireTenantClaim ?? true

  // 1. Decode the header and require a usable kid. Any malformed header
  //    surfaces as the core JwtHeaderInvalid/JwtTokenInvalid error.
  const header = decodeHeader(token)
  if (!header || typeof header !== 'object' || typeof header.alg !== 'string') {
    throw new JwtHeaderInvalid(header as object)
  }
  if (!header.kid) {
    throw new JwtUnknownKid(null)
  }

  // 2. Resolve the key from the captured snapshot. The lookup is bound to this
  //    snapshot, so rotations after this point are invisible to us.
  const entry = snapshot.resolve(header.kid)
  if (!entry) {
    throw new JwtUnknownKid(header.kid)
  }
  if (entry.alg !== header.alg) {
    // Reuse the core mismatch error; the kid is known so this is not JwtUnknownKid.
    throw new JwtAlgorithmMismatch(entry.alg, header.alg)
  }

  // 3. Full cryptographic and claim verification. Issuer/audience come from
  //    the key entry, so a per-request caller cannot relax the tenant binding.
  let payload: JWTPayload
  try {
    payload = await verify(token, entry.key, {
      alg: entry.alg,
      iss: entry.iss,
      aud: entry.aud,
      typ: options.typ,
      nbf: options.nbf,
      exp: options.exp,
      iat: options.iat,
    })
  } catch (e) {
    // Surface expiry as its own distinguishable class while preserving the
    // original error as the cause.
    if (e instanceof JwtTokenExpired) {
      const wrapped = new JwtTenantTokenExpired(token)
      ;(wrapped as { cause?: unknown }).cause = e
      throw wrapped
    }
    throw e
  }

  // 4. Tenant binding. The verified token must belong to the tenant that owns
  //    the key it was verified with — a valid signature from another tenant's
  //    key is still an authentication failure here.
  bindTenant(payload, entry, tenantClaim, requireTenantClaim)

  // Only now, after every check has passed, publish one frozen identity.
  return freezeIdentity({
    tenant: entry.tenant,
    kid: entry.kid,
    alg: entry.alg,
    payload,
    keyTableVersion: snapshot.version,
  })
}

const bindTenant = (
  payload: JWTPayload,
  entry: TenantKeyEntry,
  tenantClaim: string,
  requireTenantClaim: boolean
): void => {
  const tokenTenant = payload[tenantClaim]
  if (tokenTenant === undefined || tokenTenant === null) {
    if (requireTenantClaim) {
      throw new JwtTenantMismatch(entry.tenant, null)
    }
    // Not required: trust the tenant bound to the verifying key. Nothing is
    // written back into the payload, keeping the verified claims untouched.
    return
  }
  if (typeof tokenTenant !== 'string' || tokenTenant !== entry.tenant) {
    throw new JwtTenantMismatch(entry.tenant, typeof tokenTenant === 'string' ? tokenTenant : null)
  }
}
