/**
 * @module
 * Public types for the immutable, versioned router.
 */

import type { Hono } from '../hono'
import type { Env, H, MiddlewareHandler } from '../types'

/**
 * Lifecycle state of a router version.
 *
 * - `building`: the version was created and accepts further route declarations.
 *   A request can never be pinned to a version in this state.
 * - `published`: the version passed full validation and serves traffic.
 * - `cancelled`: the build was abandoned before publishing. Its routes never
 *   served a request and can never be published.
 * - `failed`: validation rejected the version. The previously published version
 *   (if any) keeps serving all traffic.
 * - `superseded`: a newer version was published; this one no longer serves new
 *   requests but stays readable while in-flight requests pinned to it finish.
 */
export type VersionState = 'building' | 'published' | 'cancelled' | 'failed' | 'superseded'

/**
 * Why a validation step failed. Each kind points at one of the three
 * guarantees checked before a version is published.
 */
export type ConflictKind =
  | 'duplicate-mount'
  | 'parameter-conflict'
  | 'prefix-normalization'
  | 'unsupported-path'

/**
 * One element of a conflict chain. `path` is the normalized mount path at which
 * the problem was detected; `detail` is a human-readable explanation.
 */
export interface RouteConflict {
  kind: ConflictKind
  path: string
  detail: string
}

/**
 * A fetch-compatible request handler, as accepted by `mount()`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type FetchHandler = (request: Request, ...args: any[]) => Response | Promise<Response>

/**
 * A mount declaration inside a route specification. `app` may be any object
 * exposing a Hono-compatible `fetch`/`request` surface, typically another
 * `Hono` or `VersionedHono` instance, or a bare `(request) => Response`.
 */
export interface MountSpec {
  /** Mount point, e.g. `/api/v2`. Always normalized to start with `/`. */
  path: string
  /** The mounted application or fetch handler. */
  app: Hono | VersionedAppLike | FetchHandler
  /**
   * When false the incoming request is forwarded untouched instead of being
   * rewritten against the mount prefix.
   */
  replaceRequest?: boolean
}

/**
 * Structural subset every mounted application must satisfy. The loose
 * rest-parameter type keeps `Hono` (whose `fetch` takes typed optional `env`
 * and `executionCtx` parameters) assignable without an explicit cast.
 */
export interface VersionedAppLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetch: (request: Request, ...args: any[]) => Response | Promise<Response>
}

/**
 * Declarative description of one route inside a version. Middleware handlers
 * listed in `middleware` are inherited by every route mounted beneath their
 * path, mirroring `app.use(path, ...)`.
 */
export interface RouteSpec {
  method: string
  path: string
  handlers: H[]
}

/**
 * Middleware declaration inside a version. Applies to every route whose path
 * starts with `path` (exact prefix semantics, same as Hono's `app.use`).
 */
export interface MiddlewareSpec {
  path: string
  handler: MiddlewareHandler
}

/**
 * The full, immutable description of one router version. It is built
 * incrementally by a `VersionBuilder` and frozen once handed to `publish()`.
 */
export interface VersionSpec {
  version: string
  readonly routes: readonly RouteSpec[]
  readonly mounts: readonly MountSpec[]
  readonly middleware: readonly MiddlewareSpec[]
}

/**
 * Snapshot of a version as exposed by `getVersion()` / `listVersions()`.
 */
export interface VersionInfo {
  version: string
  state: VersionState
  /** Number of route entries (one per method/handler pair). */
  routeCount: number
  /** Number of mount points. */
  mountCount: number
  /** Number of middleware entries. */
  middlewareCount: number
  /** Present only for `failed` versions. */
  conflicts?: RouteConflict[]
}

/**
 * Discriminated result of a `publish()` call. The three outcomes are
 * deliberately distinct so callers can recover without inspecting strings:
 *
 * - `published`: this call validated and activated the version.
 * - `already-published`: an idempotent repeat; nothing changed.
 * - `rejected`: validation failed; the old version is still serving and the
 *   full conflict chain is returned for correction and resubmission.
 */
export type PublishResult =
  | {
      ok: true
      status: 'published'
      version: string
      previousVersion: string | null
    }
  | {
      ok: true
      status: 'already-published'
      version: string
    }
  | {
      ok: false
      status: 'rejected'
      version: string
      conflicts: RouteConflict[]
      /** The version that keeps serving traffic after the rejection. */
      activeVersion: string | null
    }

/**
 * Discriminated result of a `cancel()` call.
 *
 * - `cancelled`: the build was torn down and can never be published.
 * - `already-cancelled`: an idempotent repeat.
 * - `not-found`: no build with this id exists (it may already be published).
 * - `unrecoverable`: the build had already reached a terminal state other
 *   than `cancelled`; a version that was published cannot be cancelled.
 */
export type CancelResult =
  | {
      ok: true
      status: 'cancelled'
      version: string
    }
  | {
      ok: true
      status: 'already-cancelled'
      version: string
    }
  | {
      ok: false
      status: 'not-found'
      version: string
    }
  | {
      ok: false
      status: 'unrecoverable'
      version: string
      state: VersionState
    }

/**
 * Options accepted by `VersionedHono` / `VersionedRouter`.
 */
export interface VersionedRouterOptions<E extends Env = Env> {
  /**
   * Name of the request header used to pin a request to a specific version
   * during the upgrade window. Defaults to `x-router-version`.
   */
  versionHeader?: string
  /**
   * When true (default) an unknown version header falls back to the active
   * version. When false it yields a 404-style not-found response.
   */
  fallbackToActive?: boolean
  env?: E['Bindings']
}
