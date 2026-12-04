/**
 * @module
 * Validation for immutable router versions.
 *
 * A version is built in isolation and only published after every check below
 * passes. On failure the whole validation run still completes, returning the
 * full conflict chain instead of the first error, so a rejected publish can be
 * corrected in one pass.
 */

import { UnsupportedPathError } from '../router'
import { RegExpRouter } from '../router/reg-exp-router'
import { TrieRouter } from '../router/trie-router'
import { getPattern, mergePath, splitRoutingPath } from '../utils/url'
import type { MiddlewareSpec, MountSpec, RouteConflict, RouteSpec, VersionSpec } from './types'

/**
 * Normalize a mount/route prefix the same way Hono normalizes base paths:
 * collapse duplicate slashes, ensure a leading slash, drop a trailing slash
 * (except the root itself). Returns the conflict describing why the prefix
 * cannot be normalized instead of throwing.
 */
export const normalizePrefix = (
  prefix: string
):
  | { ok: true; path: string }
  | {
      ok: false
      conflict: RouteConflict
    } => {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    return {
      ok: false,
      conflict: {
        kind: 'prefix-normalization',
        path: String(prefix),
        detail: 'Prefix must be a non-empty string.',
      },
    }
  }
  // Backslashes are treated as separators by the URL parser, so accepting
  // them as routing input would silently change the matched path.
  if (prefix.includes('\\')) {
    return {
      ok: false,
      conflict: {
        kind: 'prefix-normalization',
        path: prefix,
        detail: 'Prefix must not contain backslashes.',
      },
    }
  }
  const withLeadingSlash = prefix[0] === '/' ? prefix : `/${prefix}`
  const collapsed = withLeadingSlash.replace(/\/{2,}/g, '/')
  const normalized =
    collapsed.length > 1 && collapsed.at(-1) === '/' ? collapsed.slice(0, -1) : collapsed
  if (normalized.length === 0) {
    return { ok: true, path: '/' }
  }
  if (normalized[0] !== '/') {
    return {
      ok: false,
      conflict: {
        kind: 'prefix-normalization',
        path: prefix,
        detail: 'Prefix could not be normalized to an absolute path.',
      },
    }
  }
  return { ok: true, path: normalized }
}

const pathParameterNames = (path: string): string[] => {
  const names: string[] = []
  for (const part of splitRoutingPath(path)) {
    const pattern = getPattern(part)
    if (pattern && pattern !== '*') {
      names.push(pattern[1])
    }
  }
  return names
}

/**
 * Check that one path does not bind any parameter name more than once. This
 * covers a single route (`/shops/:id/orders/:id`), a mount prefix, and the
 * combination of a prefix with a sub-route.
 */
const findDuplicateParameters = (fullPath: string): RouteConflict[] => {
  const conflicts: RouteConflict[] = []
  const seen = new Set<string>()
  for (const name of pathParameterNames(fullPath)) {
    if (seen.has(name)) {
      conflicts.push({
        kind: 'parameter-conflict',
        path: fullPath,
        detail: `Duplicate path parameter "${name}" in "${fullPath}".`,
      })
    }
    seen.add(name)
  }
  return conflicts
}

/**
 * Check that parameter names introduced by a mounted prefix do not collide
 * with parameter names already used by a route beneath that prefix, and that
 * one prefix never binds the same parameter name twice. This mirrors the
 * duplicate-parameter guard in `createMountedRequest` but runs at publish time
 * over the whole mount chain instead of failing per-request.
 */
const validateParameterNames = (
  mountPath: string,
  subPath: string,
  seenByChain: Map<string, string>
): RouteConflict[] => {
  const conflicts: RouteConflict[] = []
  const fullPath = mergePath(mountPath, subPath)
  const names = pathParameterNames(fullPath)
  const localSeen = new Set<string>()
  for (const name of names) {
    if (localSeen.has(name)) {
      conflicts.push({
        kind: 'parameter-conflict',
        path: fullPath,
        detail: `Duplicate path parameter "${name}" along the mount chain "${mountPath}" -> "${subPath}".`,
      })
      continue
    }
    localSeen.add(name)
    const owner = seenByChain.get(name)
    if (owner !== undefined && owner !== fullPath) {
      conflicts.push({
        kind: 'parameter-conflict',
        path: fullPath,
        detail: `Path parameter "${name}" is already bound by "${owner}"; parameter names must be unique across the mount chain.`,
      })
    } else {
      seenByChain.set(name, fullPath)
    }
  }
  return conflicts
}

interface FlatRoute {
  method: string
  path: string
  handler: unknown
}

/**
 * Run every validation pass against a version spec and return the complete
 * conflict chain. An empty array means the version is safe to publish.
 */
export const validateVersion = (spec: VersionSpec): RouteConflict[] => {
  const conflicts: RouteConflict[] = []
  const normalizedMounts: { spec: MountSpec; path: string }[] = []

  // 1. Prefix normalization + duplicate mount points.
  const mountPaths = new Map<string, number>()
  for (const mount of spec.mounts) {
    const normalized = normalizePrefix(mount.path)
    if (!normalized.ok) {
      conflicts.push(normalized.conflict)
      continue
    }
    const prior = mountPaths.get(normalized.path)
    if (prior !== undefined) {
      conflicts.push({
        kind: 'duplicate-mount',
        path: normalized.path,
        detail: `Mount point "${normalized.path}" is registered more than once; remounting the same prefix would leave stale handlers on some paths.`,
      })
    } else {
      mountPaths.set(normalized.path, mountPaths.size)
    }
    normalizedMounts.push({ spec: mount, path: normalized.ok ? normalized.path : mount.path })
  }

  // Nested/overlapping mount chains: a mount beneath another mount inherits
  // the outer prefix, so parameter names anywhere along the chain must stay
  // unique. Each mount's own prefix is first checked in isolation, then every
  // outer/inner nested pair is checked as a combined path.
  const chainParameters = new Map<string, string>()
  const sortedMounts = [...normalizedMounts].sort((a, b) => a.path.length - b.path.length)
  const registerMountPath = (path: string): void => {
    for (const conflict of findDuplicateParameters(path)) {
      conflicts.push(conflict)
    }
    for (const name of pathParameterNames(path)) {
      const owner = chainParameters.get(name)
      if (owner !== undefined && owner !== path) {
        conflicts.push({
          kind: 'parameter-conflict',
          path,
          detail: `Path parameter "${name}" is already bound by "${owner}"; parameter names must be unique across the mount chain.`,
        })
      } else {
        chainParameters.set(name, path)
      }
    }
  }
  for (let i = 0; i < sortedMounts.length; i++) {
    registerMountPath(sortedMounts[i].path)
    for (let j = i + 1; j < sortedMounts.length; j++) {
      const outer = sortedMounts[i].path
      const inner = sortedMounts[j].path
      if (inner !== outer && inner.startsWith(`${outer}/`)) {
        registerMountPath(mergePath(outer, inner.slice(outer.length)))
      }
    }
  }

  // 2. Every route/middleware path must normalize cleanly.
  const checkPath = (entry: { path: string }, kind: RouteConflict['kind']): string | null => {
    const normalized = normalizePrefix(entry.path)
    if (!normalized.ok) {
      conflicts.push({ ...normalized.conflict, kind })
      return null
    }
    return normalized.path
  }

  const normalizedRoutes: FlatRoute[] = []
  for (const route of spec.routes) {
    const path = checkPath(route, 'prefix-normalization')
    if (path === null) {
      continue
    }
    conflicts.push(...findDuplicateParameters(path))
    for (const handler of route.handlers) {
      normalizedRoutes.push({ method: route.method.toUpperCase(), path, handler })
    }
  }
  for (const mw of spec.middleware) {
    const path = checkPath(mw, 'prefix-normalization')
    if (path !== null) {
      conflicts.push(...findDuplicateParameters(path))
      normalizedRoutes.push({ method: 'ALL', path, handler: mw.handler })
    }
  }

  // 3. Mount chain validation against the route table: mounted prefixes must
  // not collide with explicit routes in a way that produces ambiguous
  // parameter names, and a mounted app's own routes are checked when it is a
  // Hono instance exposing its route list.
  for (const mount of normalizedMounts) {
    const mountedApp = mount.spec.app as unknown as {
      routes?: { method: string; path: string }[]
    }
    if (mountedApp && Array.isArray(mountedApp.routes)) {
      const localParams = new Map<string, string>()
      for (const subRoute of mountedApp.routes) {
        for (const conflict of validateParameterNames(mount.path, subRoute.path, localParams)) {
          conflicts.push(conflict)
        }
      }
    }
  }

  // 4. Probe both production routers: if neither can build the route set, the
  // version must never replace the active one. This catches paths the
  // RegExpRouter cannot express (UnsupportedPathError is retried on TrieRouter
  // exactly as SmartRouter does) and any structural router error.
  if (normalizedRoutes.length > 0) {
    let supported = false
    let lastError: unknown
    for (const routerFactory of [() => new RegExpRouter(), () => new TrieRouter()]) {
      const probe = routerFactory()
      try {
        for (const route of normalizedRoutes) {
          probe.add(route.method, route.path, [route.handler, { path: route.path }] as never)
        }
        probe.match('GET', '/__versioned_router_probe__')
        supported = true
        break
      } catch (err) {
        if (err instanceof UnsupportedPathError) {
          lastError = err
          continue
        }
        lastError = err
        break
      }
    }
    if (!supported) {
      conflicts.push({
        kind: 'unsupported-path',
        path: normalizedRoutes.map((r) => r.path).join(', '),
        detail: `No available router can build this route set: ${
          lastError instanceof Error ? lastError.message : String(lastError)
        }`,
      })
    }
  }

  return conflicts
}

/**
 * Decide whether a middleware path applies to a route path, following Hono's
 * `app.use()` semantics:
 *
 * - `*` or `/*` matches every route.
 * - A path ending in `/*` matches the whole subtree beneath its prefix
 *   (e.g. `/api/*` applies to `/api/users` and `/api/users/7`).
 * - Any other path is matched exactly (e.g. `/api` applies only to `/api`).
 */
const middlewareApplies = (middlewarePath: string, routePath: string): boolean => {
  if (middlewarePath === '/*' || middlewarePath === '*') {
    return true
  }
  if (middlewarePath.endsWith('/*')) {
    const prefix = middlewarePath.slice(0, -2)
    return routePath === prefix || routePath.startsWith(`${prefix}/`)
  }
  return middlewarePath === routePath
}

/**
 * Merge middleware specs into a flat route list so that every route inherits
 * the middleware registered on prefixes above it. Ordering follows Hono
 * semantics: middleware runs before the route handler, outer-prefix middleware
 * before inner-prefix middleware.
 */
export const applyMiddlewareInheritance = (
  routes: readonly RouteSpec[],
  middleware: readonly MiddlewareSpec[]
): FlatRoute[] => {
  const sortedMiddleware = [...middleware].sort((a, b) => a.path.length - b.path.length)
  const inheritedFor = (routePath: string): MiddlewareSpec[] =>
    sortedMiddleware.filter((mw) => middlewareApplies(mw.path, routePath))

  const result: FlatRoute[] = []
  for (const route of routes) {
    for (const mw of inheritedFor(route.path)) {
      result.push({ method: 'ALL', path: mw.path, handler: mw.handler })
    }
    for (const handler of route.handlers) {
      result.push({ method: route.method.toUpperCase(), path: route.path, handler })
    }
  }
  return result
}
