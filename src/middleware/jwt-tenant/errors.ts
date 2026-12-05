/**
 * @module
 * Error types for multi-tenant JWT authentication.
 *
 * Every failure of the atomic authentication pipeline gets its own error
 * class so callers can distinguish an unknown key id, an expired token and a
 * tenant binding mismatch without parsing error messages.
 */

/**
 * Thrown when the token's `kid` header does not match any key known to the
 * current key table snapshot. This includes tokens that carry no `kid`.
 */
export class JwtUnknownKid extends Error {
  readonly kid: string | null
  constructor(kid: string | null) {
    super(kid === null ? 'JWT header has no "kid"' : `unknown JWT key id (kid): "${kid}"`)
    this.name = 'JwtUnknownKid'
    this.kid = kid
  }
}

/**
 * Thrown when the token is expired (its `exp` claim is at or before the
 * current time). Re-exported as a distinct class on top of the core
 * {@link JwtTokenExpired} so callers can branch on it explicitly.
 */
export class JwtTenantTokenExpired extends Error {
  constructor(token: string) {
    super(`token (${token}) expired`)
    this.name = 'JwtTenantTokenExpired'
  }
}

/**
 * Thrown when the tenant embedded in a verified token does not match the
 * tenant bound to the key that verified it. The token may be cryptographically
 * valid, but accepting it would publish an identity for the wrong tenant.
 */
export class JwtTenantMismatch extends Error {
  readonly expectedTenant: string
  readonly actualTenant: string | null
  constructor(expectedTenant: string, actualTenant: string | null) {
    super(
      actualTenant === null
        ? `tenant mismatch: token has no tenant claim, expected "${expectedTenant}"`
        : `tenant mismatch: expected "${expectedTenant}", got "${actualTenant}"`
    )
    this.name = 'JwtTenantMismatch'
    this.expectedTenant = expectedTenant
    this.actualTenant = actualTenant
  }
}

/**
 * Thrown when a migration cannot safely convert a request and the system is
 * configured to fail closed instead of degrading silently.
 */
export class JwtMigrationDegraded extends Error {
  readonly reason: string
  constructor(reason: string) {
    super(`JWT tenant authentication is in degraded mode: ${reason}`)
    this.name = 'JwtMigrationDegraded'
    this.reason = reason
  }
}
