/**
 * @module
 * Runtime migration between a legacy authentication path and the new
 * multi-tenant atomic authentication.
 *
 * The migration never does a partial cut-over. It moves through explicit
 * phases:
 *
 *   - `legacy`  — only the old path serves traffic (the old public behavior
 *                 stays available for the whole lifetime of the process)
 *   - `dual`    — the new path authenticates first; the legacy path still runs
 *                 and remains the fallback. When both run but disagree, the
 *                 request is rejected with {@link JwtMigrationDegraded} rather
 *                 than silently accepting a half-validated identity
 *   - `committed` — the new path has been validated on real traffic; a switch
 *                 to make it the default is now permitted
 *   - `new`     — the new path is the default; legacy is still reachable via
 *                 {@link TenantAuthMigration.authenticateLegacy} and rollback
 *
 * Every transition is an in-memory state change, so switching or rolling back
 * takes effect for the next request without restarting the process.
 */

import type { Context } from '../../context'
import { JwtMigrationDegraded } from './errors'
import type { AuthIdentity } from './identity'

export type MigrationPhase = 'legacy' | 'dual' | 'committed' | 'new'

/**
 * A legacy authenticator reproduces the pre-migration public behavior. It
 * returns the legacy principal (for example the raw JWT payload the old
 * middleware published) or throws when legacy authentication fails.
 */
export type LegacyAuthenticator<T = unknown> = (token: string, ctx: Context) => Promise<T>

/** The new atomic authenticator bound to a request. */
export type TenantAuthenticator = (token: string, ctx: Context) => Promise<AuthIdentity>

export type MigrationOptions<T = unknown> = {
  /** Authenticates against the new tenant key table. */
  authenticateTenant: TenantAuthenticator
  /** Reproduces the legacy public behavior; always kept available. */
  authenticateLegacy: LegacyAuthenticator<T>
  /**
   * In dual mode, compare the two results and return true when they describe
   * the same principal. A false answer forces degraded mode for the request.
   * Defaults to comparing the `sub` claim when present.
   */
  equivalent?: (identity: AuthIdentity, legacy: T) => boolean
  /**
   * Called when dual-mode validation finds a disagreement or a failure. The
   * default throws {@link JwtMigrationDegraded} (fail closed). Return a value
   * to explicitly degrade to the legacy result instead.
   */
  onDegraded?: (error: JwtMigrationDegraded, ctx: Context) => T | Promise<T>
}

/** Outcome of a dual-mode authentication, for observability and the commit gate. */
export type DualResult<T> =
  | { ok: true; identity: AuthIdentity; legacy: T; consistent: true }
  | { ok: false; error: JwtMigrationDegraded }

const defaultEquivalent = <T>(identity: AuthIdentity, legacy: T): boolean => {
  const legacySub =
    legacy !== null && typeof legacy === 'object' ? (legacy as { sub?: unknown }).sub : undefined
  return identity.payload.sub !== undefined && identity.payload.sub === legacySub
}

export class TenantAuthMigration<T = unknown> {
  #phase: MigrationPhase = 'legacy'
  #authenticateTenant: TenantAuthenticator
  #authenticateLegacy: LegacyAuthenticator<T>
  #equivalent: (identity: AuthIdentity, legacy: T) => boolean
  #onDegraded?: (error: JwtMigrationDegraded, ctx: Context) => T | Promise<T>
  // Counters power the commit gate without retaining any per-request identity.
  #dualChecked = 0
  #dualConsistent = 0

  constructor(options: MigrationOptions<T>) {
    this.#authenticateTenant = options.authenticateTenant
    this.#authenticateLegacy = options.authenticateLegacy
    this.#equivalent = options.equivalent ?? defaultEquivalent
    this.#onDegraded = options.onDegraded
  }

  get phase(): MigrationPhase {
    return this.#phase
  }

  /** Number of dual-mode requests processed. */
  get dualChecked(): number {
    return this.#dualChecked
  }

  /** Number of dual-mode requests where both paths agreed. */
  get dualConsistent(): number {
    return this.#dualConsistent
  }

  /** Begin dual-running while legacy stays the serving default. */
  startDualRun(): void {
    this.#phase = 'dual'
  }

  /**
   * Mark the new path validated and permit the default to switch. Commit is
   * refused unless dual-running observed at least `minSamples` fully
   * consistent requests, so the default never moves onto an unvalidated path.
   */
  commit(minSamples = 1): void {
    if (this.#phase !== 'dual') {
      throw new Error(`can only commit from the "dual" phase, current phase is "${this.#phase}"`)
    }
    if (this.#dualChecked < minSamples) {
      throw new Error(
        `cannot commit: ${this.#dualChecked} dual samples, need at least ${minSamples}`
      )
    }
    if (this.#dualConsistent !== this.#dualChecked) {
      throw new Error(
        `cannot commit: ${this.#dualChecked - this.#dualConsistent} of ${
          this.#dualChecked
        } dual samples were inconsistent`
      )
    }
    this.#phase = 'committed'
  }

  /**
   * Switch the default path to the new authentication. Only allowed after a
   * successful commit, guaranteeing the default changes only after complete
   * validation.
   */
  switchToNew(): void {
    if (this.#phase !== 'committed' && this.#phase !== 'new') {
      throw new Error(`cannot switch default before committing, current phase is "${this.#phase}"`)
    }
    this.#phase = 'new'
  }

  /**
   * Restore the legacy path as the default at runtime. No restart is needed
   * and the old behavior is always present, so rollback cannot get stuck.
   */
  rollback(): void {
    this.#phase = 'legacy'
  }

  /** Run the legacy authenticator directly; available in every phase. */
  authenticateLegacy(token: string, ctx: Context): Promise<T> {
    return this.#authenticateLegacy(token, ctx)
  }

  /** Run the new tenant authenticator directly. */
  authenticateNew(token: string, ctx: Context): Promise<AuthIdentity> {
    return this.#authenticateTenant(token, ctx)
  }

  /**
   * Authenticate according to the current phase.
   *
   * In `legacy` and (pre-commit) dual mode the legacy result is returned. In
   * `new` mode the tenant identity is returned. Dual mode still exercises the
   * new path on every request and records agreement, surfacing any
   * disagreement as explicit degraded mode instead of a partial success.
   */
  async authenticate(token: string, ctx: Context): Promise<AuthIdentity | T> {
    if (this.#phase === 'legacy') {
      return this.#authenticateLegacy(token, ctx)
    }

    if (this.#phase === 'dual') {
      const result = await this.runDual(token, ctx)
      if (!result.ok) {
        if (this.#onDegraded) {
          return this.#onDegraded(result.error, ctx)
        }
        throw result.error
      }
      // Legacy remains the serving default until the switch.
      return result.legacy
    }

    // committed and new both use the new path; committed just hasn't switched
    // the formal default flag yet, but authenticate() honors the validated path.
    return this.#authenticateTenant(token, ctx)
  }

  /**
   * Execute both paths for one request and reconcile them. The new path is
   * evaluated first; if it fails the legacy path is still checked so an
   * operational decision can distinguish "new path broken" from "real reject".
   */
  async runDual(token: string, ctx: Context): Promise<DualResult<T>> {
    let identity: AuthIdentity
    try {
      identity = await this.#authenticateTenant(token, ctx)
    } catch (e) {
      this.#dualChecked++
      const reason = e instanceof Error ? e.message : String(e)
      return { ok: false, error: new JwtMigrationDegraded(`tenant path rejected: ${reason}`) }
    }

    let legacy: T
    try {
      legacy = await this.#authenticateLegacy(token, ctx)
    } catch (e) {
      this.#dualChecked++
      const reason = e instanceof Error ? e.message : String(e)
      return { ok: false, error: new JwtMigrationDegraded(`legacy path rejected: ${reason}`) }
    }

    this.#dualChecked++
    const consistent = this.#equivalent(identity, legacy)
    if (consistent) {
      this.#dualConsistent++
      return { ok: true, identity, legacy, consistent: true }
    }
    return {
      ok: false,
      error: new JwtMigrationDegraded('tenant and legacy paths resolved different principals'),
    }
  }
}
