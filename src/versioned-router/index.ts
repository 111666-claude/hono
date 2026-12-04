/**
 * @module
 * Immutable, versioned router for hot-swappable mounted applications.
 *
 * Build a version, validate it as a whole (mount chain, parameter-name
 * uniqueness, prefix normalization, router buildability), and publish it
 * atomically. Each request is pinned to one immutable snapshot; a failed
 * publish leaves the previous version serving all traffic and returns the
 * complete conflict chain.
 *
 * @example
 * ```ts
 * import { VersionedHono } from 'hono/versioned-router'
 *
 * const edge = new VersionedHono()
 *
 * const v1 = edge.build('v1')
 * v1.addRoute('GET', '/users/:id', (c) => c.text('old'))
 * edge.publish('v1')
 *
 * // Later: build the next version without touching live traffic.
 * const v2 = edge.build('v2')
 * v2.addRoute('GET', '/users/:id', (c) => c.text('new'))
 * v2.mount('/billing', billingApp)
 * const result = edge.publish('v2')
 * if (!result.ok) {
 *   // v1 still serves; result.conflicts explains every rejected path.
 * }
 *
 * // Pin a request to the old version during the upgrade window.
 * edge.request('/users/7', { headers: { 'x-router-version': 'v1' } })
 * ```
 */

export { VersionedHono, VersionBuilder } from './versioned-hono'
export { VersionedRouter } from './versioned-router'
export { normalizePrefix, validateVersion, applyMiddlewareInheritance } from './validate'
export type {
  CancelResult,
  ConflictKind,
  MiddlewareSpec,
  MountSpec,
  PublishResult,
  RouteConflict,
  RouteSpec,
  VersionedAppLike,
  VersionedRouterOptions,
  VersionInfo,
  VersionSpec,
  VersionState,
} from './types'
