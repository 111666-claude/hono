/**
 * @module
 * Immutable, versioned router.
 *
 * Every published version owns a frozen snapshot built from a validated
 * {@link VersionSpec}. Publishing a new version swaps a single pointer, so a
 * request always runs against exactly one version: the version chosen when the
 * request starts is the version used for every match it performs. A failed
 * publish leaves the previous snapshot untouched.
 */

import { mount as mountMiddleware } from '../middleware/mount'
import type { Result, Router } from '../router'
import { METHOD_NAME_ALL } from '../router'
import { RegExpRouter } from '../router/reg-exp-router'
import { SmartRouter } from '../router/smart-router'
import { TrieRouter } from '../router/trie-router'
import type { H, RouterRoute } from '../types'
import { mergePath } from '../utils/url'
import type { FetchHandler, MountSpec, RouteConflict, VersionSpec } from './types'
import { applyMiddlewareInheritance, normalizePrefix } from './validate'

interface MountEntry {
  spec: MountSpec
  /** Wildcard route (`mountPath/*`) registered in the snapshot router. */
  route: RouterRoute
}

interface VersionSnapshot {
  version: string
  spec: VersionSpec
  /** Router built from the flat route/middleware list plus mount wildcards. */
  router: Router<[H, RouterRoute]>
  /** Mount points keyed by normalized path for O(1) lookup. */
  mounts: Map<string, MountEntry>
  /** Stable structural signature used for idempotent re-publish. */
  signature: string
  routeCount: number
  middlewareCount: number
  mountCount: number
}

/** Marks a route as a mount wildcard so it can be identified when introspecting. */
const MOUNT_ROUTE = Symbol.for('hono.versionedRouter.mountRoute')

/**
 * Normalize any accepted mount target (a Hono/VersionedHono-like app or a
 * bare fetch handler) into a single `(request, ...args) => Response` function.
 */
const toFetchHandler = (app: MountSpec['app']): FetchHandler => {
  if (typeof app === 'function') {
    return app as FetchHandler
  }
  return (request, ...args) => app.fetch(request, ...args)
}

const computeSignature = (spec: VersionSpec): string => {
  const routePart = spec.routes
    .map((r) => `${r.method.toUpperCase()} ${r.path}#${r.handlers.length}`)
    .sort()
    .join('|')
  const mountPart = spec.mounts
    .map((m) => `${m.path}:${typeof m.app === 'function' ? 'fn' : 'app'}`)
    .sort()
    .join('|')
  const mwPart = spec.middleware
    .map((m) => `${m.path}#${typeof m.handler}`)
    .sort()
    .join('|')
  return `${spec.version}::${routePart}::${mountPart}::${mwPart}`
}

/**
 * Build the frozen router snapshot for a validated spec. Throws only on
 * programmer error; validation is expected to have run first via
 * {@link validateVersion}.
 */
const buildSnapshot = (spec: VersionSpec): VersionSnapshot => {
  const flat = applyMiddlewareInheritance(spec.routes, spec.middleware)
  const router: Router<[H, RouterRoute]> = new SmartRouter({
    routers: [new RegExpRouter(), new TrieRouter()],
  })

  for (const entry of flat) {
    const route: RouterRoute = {
      basePath: '/',
      path: entry.path,
      method: entry.method,
      handler: entry.handler as H,
    }
    router.add(entry.method, entry.path, [entry.handler as H, route])
  }

  const mounts = new Map<string, MountEntry>()
  for (const mount of spec.mounts) {
    const normalized = normalizePrefix(mount.path)
    if (!normalized.ok) {
      continue
    }
    // Register the mount as a wildcard ALL route backed by Hono's shared
    // `mount()` middleware. Building it once per version (instead of once per
    // request) means request rewriting, parameterized-prefix handling and the
    // dot-segment/backslash guards all behave exactly like `app.mount()`.
    const wildcardPath = mergePath(normalized.path, '*')
    const handler = mountMiddleware(
      toFetchHandler(mount.app),
      mount.replaceRequest === false ? { replaceRequest: (req: Request) => req } : undefined
    ) as unknown as H
    const route: RouterRoute = {
      basePath: '/',
      path: wildcardPath,
      method: METHOD_NAME_ALL,
      handler,
    }
    ;(route as RouterRoute & { [MOUNT_ROUTE]?: string })[MOUNT_ROUTE] = normalized.path
    router.add(METHOD_NAME_ALL, wildcardPath, [handler, route])
    mounts.set(normalized.path, { spec: mount, route })
  }

  return {
    version: spec.version,
    spec,
    router,
    mounts,
    signature: computeSignature(spec),
    routeCount: spec.routes.reduce((total, r) => total + r.handlers.length, 0),
    middlewareCount: spec.middleware.length,
    mountCount: spec.mounts.length,
  }
}

export class VersionedRouter {
  #snapshots = new Map<string, VersionSnapshot>()
  /** The single mutable pointer; every request captures it once. */
  #active: VersionSnapshot | null = null
  /** Ordered history for introspection; superseded snapshots stay readable. */
  #history: string[] = []

  /**
   * Build a snapshot without activating it. Used by the publish flow so a
   * broken build never touches the active pointer, and by tests/dry runs.
   */
  prepare(spec: VersionSpec):
    | { ok: true; snapshot: VersionSnapshot }
    | {
        ok: false
        conflicts: RouteConflict[]
      } {
    try {
      return { ok: true, snapshot: buildSnapshot(spec) }
    } catch (err) {
      return {
        ok: false,
        conflicts: [
          {
            kind: 'unsupported-path',
            path: spec.mounts.map((m) => m.path).join(', ') || '/',
            detail: err instanceof Error ? err.message : String(err),
          },
        ],
      }
    }
  }

  /**
   * Activate a prepared/built snapshot atomically. Returns false when a
   * version with the same id but a different signature already exists — the
   * caller treats this as an idempotency/conflict case and keeps the old
   * version.
   */
  commit(snapshot: VersionSnapshot): boolean {
    const existing = this.#snapshots.get(snapshot.version)
    if (existing) {
      if (existing.signature !== snapshot.signature) {
        return false
      }
      // Same id and identical content: idempotent no-op.
      return true
    }
    this.#snapshots.set(snapshot.version, snapshot)
    this.#active = snapshot
    // Each version appears exactly once in the history, including the first.
    if (!this.#history.includes(snapshot.version)) {
      this.#history.push(snapshot.version)
    }
    return true
  }

  get activeVersion(): string | null {
    return this.#active?.version ?? null
  }

  getSnapshot(version?: string): VersionSnapshot | null {
    if (version === undefined) {
      return this.#active
    }
    return this.#snapshots.get(version) ?? null
  }

  getHistory(): string[] {
    return [...this.#history]
  }

  /**
   * Resolve the version a request must be pinned to. An explicit, existing
   * version id wins; otherwise the active version is used. The resolved
   * snapshot (not the lookup) is returned so the caller holds an immutable
   * reference for the whole request, even if a publish happens mid-flight.
   */
  resolve(preferredVersion?: string): VersionSnapshot | null {
    if (preferredVersion !== undefined) {
      const pinned = this.#snapshots.get(preferredVersion)
      if (pinned) {
        return pinned
      }
    }
    return this.#active
  }

  match(snapshot: VersionSnapshot, method: string, path: string): Result<[H, RouterRoute]> {
    return snapshot.router.match(method, path)
  }
}
