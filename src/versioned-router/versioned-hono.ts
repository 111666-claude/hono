/**
 * @module
 * Versioned Hono application: hot-swappable routing with immutable versions.
 *
 * A {@link VersionedHono} instance uses an explicit build/publish lifecycle
 * (`build` → {@link VersionBuilder.addRoute}/{@link VersionBuilder.use}/
 * {@link VersionBuilder.mount} → `publish`). Route changes are collected per
 * version, validated as a whole, and only then swapped in atomically. Each
 * incoming request captures the active version snapshot before matching, so a
 * publish during the request can never leave it on a half-old/half-new handler
 * set.
 */

import { compose } from '../compose'
import { Context } from '../context'
import type { ExecutionContext } from '../context'
import type { Hono } from '../hono'
import type { HonoOptions } from '../hono-base'
import { METHOD_NAME_ALL, METHODS, METHOD_NAME_ALL_LOWERCASE } from '../router'
import type { Env, H, MiddlewareHandler, NotFoundHandler, RouterRoute } from '../types'
import { getPath, getPathNoStrict, mergePath } from '../utils/url'
import type {
  CancelResult,
  MountSpec,
  PublishResult,
  RouteConflict,
  RouteSpec,
  VersionedRouterOptions,
  VersionInfo,
  VersionSpec,
} from './types'
import { validateVersion } from './validate'
import { VersionedRouter } from './versioned-router'

const defaultNotFoundHandler: NotFoundHandler = (c) => c.text('404 Not Found', 404)

/**
 * Incremental builder for one version. Every mutating call only touches the
 * builder's own arrays; nothing becomes reachable by live traffic until
 * {@link VersionedHono.publish} succeeds.
 */
export class VersionBuilder {
  readonly version: string
  #routes: RouteSpec[] = []
  #mounts: MountSpec[] = []
  #middleware: { path: string; handler: MiddlewareHandler }[] = []
  #state: 'building' | 'closed' = 'building'

  constructor(version: string) {
    this.version = version
  }

  #assertOpen(): void {
    if (this.#state !== 'building') {
      throw new Error(
        `Version "${this.version}" is ${this.#state}; no further changes are accepted.`
      )
    }
  }

  addRoute(method: string, path: string, ...handlers: H[]): this {
    this.#assertOpen()
    this.#routes.push({ method: method.toUpperCase(), path, handlers })
    return this
  }

  use(path: string, handler: MiddlewareHandler): this {
    this.#assertOpen()
    this.#middleware.push({ path, handler })
    return this
  }

  mount(path: string, app: MountSpec['app'], replaceRequest?: boolean): this {
    this.#assertOpen()
    this.#mounts.push({
      path,
      app,
      ...(replaceRequest === undefined ? {} : { replaceRequest }),
    })
    return this
  }
  importRoutes(app: Hono): this {
    this.#assertOpen()
    for (const route of app.routes) {
      const path = mergePath(route.basePath === '/' ? '' : route.basePath, route.path)
      if (route.method === METHOD_NAME_ALL) {
        this.#middleware.push({ path, handler: route.handler as MiddlewareHandler })
      } else {
        this.#routes.push({
          method: route.method,
          path,
          handlers: [route.handler as MiddlewareHandler],
        })
      }
    }
    return this
  }

  close(): void {
    this.#state = 'closed'
  }

  toSpec(): VersionSpec {
    return {
      version: this.version,
      // Freeze shallow copies so later mutation (or a rejected retry) cannot
      // reach the spec the router holds.
      routes: Object.freeze(this.#routes.map((r) => ({ ...r, handlers: [...r.handlers] }))),
      mounts: Object.freeze(this.#mounts.map((m) => ({ ...m }))),
      middleware: Object.freeze(this.#middleware.map((m) => ({ ...m }))),
    }
  }
}

interface PendingBuild {
  builder: VersionBuilder
}

export class VersionedHono<E extends Env = Env> {
  #router = new VersionedRouter()
  #builders = new Map<string, PendingBuild>()
  #buildStates = new Map<string, VersionInfo['state']>()
  #failedConflicts = new Map<string, RouteConflict[]>()
  readonly #options: Required<Pick<VersionedRouterOptions, 'versionHeader' | 'fallbackToActive'>>
  #notFoundHandler: NotFoundHandler = defaultNotFoundHandler
  readonly getPath: (request: Request, options?: { env?: E['Bindings'] }) => string
  #env: E['Bindings'] | undefined

  constructor(
    options: VersionedRouterOptions<E> & Pick<HonoOptions<E>, 'strict' | 'getPath'> = {}
  ) {
    this.#options = {
      versionHeader: options.versionHeader ?? 'x-router-version',
      fallbackToActive: options.fallbackToActive ?? true,
    }
    this.#env = options.env
    // Mirror Hono's strict/getPath contract exactly; non-strict mode strips
    // the trailing slash so trailing-slash compatibility stays identical.
    this.getPath = (options.strict ?? true) ? (options.getPath ?? getPath) : getPathNoStrict
  }

  // ---------------------------------------------------------------- build API

  /**
   * Open a new version build.
   *
   * - Calling twice without publishing returns the same in-flight builder.
   * - A failed or cancelled build is discarded, so calling `build()` again
   *   with the same id starts a fresh builder and resets its state.
   * - A published id cannot be rebuilt: versions are immutable, use a new id.
   */
  build(version: string): VersionBuilder {
    const existing = this.#builders.get(version)
    if (existing) {
      return existing.builder
    }
    if (this.#router.getSnapshot(version)) {
      throw new Error(
        `Version "${version}" is already published; create a new version id instead of rebuilding it.`
      )
    }
    const builder = new VersionBuilder(version)
    this.#builders.set(version, { builder })
    this.#buildStates.set(version, 'building')
    return builder
  }

  /**
   * Validate and atomically publish a version.
   *
   * - Full validation (mount chain, parameter names, prefix normalization,
   *   router buildability) runs before any state changes.
   * - On rejection the previously active version keeps serving and the
   *   complete conflict chain is returned.
   * - Publishing the same version with the same content is an idempotent
   *   no-op reported as `already-published`.
   */
  publish(version: string): PublishResult {
    const pending = this.#builders.get(version)
    if (!pending) {
      // A repeat publish of an already live version: report idempotently.
      if (this.#router.getSnapshot(version)) {
        return { ok: true, status: 'already-published', version }
      }
      return {
        ok: false,
        status: 'rejected',
        version,
        conflicts: [
          {
            kind: 'prefix-normalization',
            path: '/',
            detail: `No build exists for version "${version}"; call build() before publish().`,
          },
        ],
        activeVersion: this.#router.activeVersion,
      }
    }

    const spec = pending.builder.toSpec()
    const conflicts = validateVersion(spec)
    if (conflicts.length > 0) {
      // The failed build is discarded: it can never serve traffic, the active
      // pointer is untouched, and a later build() with the same id starts
      // clean instead of inheriting rejected routes.
      pending.builder.close()
      this.#builders.delete(version)
      this.#buildStates.set(version, 'failed')
      this.#failedConflicts.set(version, conflicts)
      return {
        ok: false,
        status: 'rejected',
        version,
        conflicts,
        activeVersion: this.#router.activeVersion,
      }
    }

    const prepared = this.#router.prepare(spec)
    if (!prepared.ok) {
      pending.builder.close()
      this.#builders.delete(version)
      this.#buildStates.set(version, 'failed')
      this.#failedConflicts.set(version, prepared.conflicts)
      return {
        ok: false,
        status: 'rejected',
        version,
        conflicts: prepared.conflicts,
        activeVersion: this.#router.activeVersion,
      }
    }

    const previousVersion = this.#router.activeVersion
    const committed = this.#router.commit(prepared.snapshot)
    if (!committed) {
      // Same version id, different structural content: refuse rather than
      // silently replacing an immutable version.
      const collision: RouteConflict[] = [
        {
          kind: 'duplicate-mount',
          path: '/',
          detail: `Version id "${version}" already exists with different content; version ids are immutable.`,
        },
      ]
      this.#buildStates.set(version, 'failed')
      this.#failedConflicts.set(version, collision)
      pending.builder.close()
      this.#builders.delete(version)
      return {
        ok: false,
        status: 'rejected',
        version,
        conflicts: collision,
        activeVersion: this.#router.activeVersion,
      }
    }

    pending.builder.close()
    this.#builders.delete(version)
    this.#buildStates.set(version, 'published')
    if (previousVersion && previousVersion !== version) {
      this.#buildStates.set(previousVersion, 'superseded')
    }
    this.#failedConflicts.delete(version)
    return { ok: true, status: 'published', version, previousVersion }
  }

  /**
   * Abandon a build before it is published. Cancellation is idempotent and
   * never affects the active version; a cancelled build cannot be published,
   * but its version id can be reused via a fresh `build()`.
   */
  cancel(version: string): CancelResult {
    const pending = this.#builders.get(version)
    if (!pending) {
      if (this.#buildStates.get(version) === 'cancelled') {
        return { ok: true, status: 'already-cancelled', version }
      }
      if (this.#router.getSnapshot(version)) {
        return { ok: false, status: 'unrecoverable', version, state: 'published' }
      }
      if (this.#buildStates.get(version) === 'failed') {
        return { ok: false, status: 'unrecoverable', version, state: 'failed' }
      }
      return { ok: false, status: 'not-found', version }
    }
    pending.builder.close()
    this.#builders.delete(version)
    this.#buildStates.set(version, 'cancelled')
    return { ok: true, status: 'cancelled', version }
  }

  // ------------------------------------------------------------- introspection

  get activeVersion(): string | null {
    return this.#router.activeVersion
  }

  getVersion(version: string): VersionInfo | null {
    const snapshot = this.#router.getSnapshot(version)
    if (snapshot) {
      return {
        version,
        state: this.#buildStates.get(version) ?? 'published',
        routeCount: snapshot.routeCount,
        mountCount: snapshot.mountCount,
        middlewareCount: snapshot.middlewareCount,
      }
    }
    const state = this.#buildStates.get(version)
    if (!state) {
      return null
    }
    const info: VersionInfo = {
      version,
      state,
      routeCount: 0,
      mountCount: 0,
      middlewareCount: 0,
    }
    if (state === 'failed') {
      info.conflicts = this.#failedConflicts.get(version)
    }
    return info
  }

  listVersions(): VersionInfo[] {
    const seen = new Set<string>()
    const result: VersionInfo[] = []
    for (const version of this.#router.getHistory()) {
      const info = this.getVersion(version)
      if (info) {
        result.push(info)
        seen.add(version)
      }
    }
    for (const version of this.#buildStates.keys()) {
      if (!seen.has(version)) {
        const info = this.getVersion(version)
        if (info) {
          result.push(info)
        }
      }
    }
    return result
  }

  notFound(handler: NotFoundHandler): this {
    this.#notFoundHandler = handler
    return this
  }

  // ------------------------------------------------------------- request entry

  fetch: (
    request: Request,
    env?: E['Bindings'] | {},
    executionCtx?: ExecutionContext
  ) => Response | Promise<Response> = (request, env, executionCtx) => {
    const resolvedEnv = (env ?? this.#env) as E['Bindings']
    // Pin the version once, up front. The snapshot is an immutable object
    // reference; any concurrent publish swaps the router's pointer but cannot
    // change the snapshot this request holds.
    const headerVersion = request.headers.get(this.#options.versionHeader) ?? undefined
    let snapshot = this.#router.resolve(headerVersion)
    if (headerVersion) {
      const pinned = this.#router.getSnapshot(headerVersion)
      if (!pinned) {
        if (!this.#options.fallbackToActive) {
          return this.#notFoundHandler(
            new Context(request, {
              path: this.getPath(request, { env: resolvedEnv }),
              env: resolvedEnv,
              notFoundHandler: this.#notFoundHandler,
            })
          )
        }
        // Unknown pinned version with fallback enabled: use the active
        // snapshot, which resolve() already fell back to.
        snapshot = this.#router.resolve()
      } else {
        snapshot = pinned
      }
    }
    if (!snapshot) {
      return this.#notFoundHandler(
        new Context(request, {
          path: this.getPath(request, { env: resolvedEnv }),
          env: resolvedEnv,
          notFoundHandler: this.#notFoundHandler,
        })
      )
    }

    const path = this.getPath(request, { env: resolvedEnv })
    const method = request.method
    if (method === 'HEAD') {
      return (async () =>
        new Response(
          null,
          await this.#dispatch(snapshot, request, resolvedEnv, executionCtx, 'GET', path)
        ))()
    }
    return this.#dispatch(snapshot, request, resolvedEnv, executionCtx, method, path)
  }

  #dispatch(
    snapshot: NonNullable<ReturnType<VersionedRouter['getSnapshot']>>,
    request: Request,
    env: E['Bindings'] | {},
    executionCtx: ExecutionContext | undefined,
    method: string,
    path: string
  ): Response | Promise<Response> {
    const matchResult = this.#router.match(snapshot, method, path)
    const c = new Context(request, {
      path,
      matchResult,
      env,
      executionCtx,
      notFoundHandler: this.#notFoundHandler,
    })

    if (matchResult[0].length === 0) {
      return this.#notFoundHandler(c)
    }

    // Mount wildcards carry their real `mount()` middleware in the matched
    // chain, so explicit routes and mounts compose through the same
    // middleware pipeline. Explicit routes naturally win over a mount when
    // both match because they appear earlier in the chain.
    if (matchResult[0].length === 1) {
      const res: ReturnType<H> = matchResult[0][0][0][0](c, async () => {
        c.res = await this.#notFoundHandler(c)
      })
      return res instanceof Promise
        ? res.then(
            (resolved: Response | undefined) =>
              resolved || (c.finalized ? c.res : this.#notFoundHandler(c))
          )
        : (res ?? this.#notFoundHandler(c))
    }

    const composed = compose(matchResult[0], undefined, this.#notFoundHandler)
    return (async () => {
      const context = await composed(c)
      if (!context.finalized) {
        throw new Error(
          'Context is not finalized. Did you forget to return a Response object or `await next()`?'
        )
      }
      return context.res
    })()
  }

  /** Test helper mirroring Hono's `app.request()`. */
  request(
    input: Request | string | URL,
    requestInit?: RequestInit,
    env?: E['Bindings'] | {},
    executionCtx?: ExecutionContext
  ): Response | Promise<Response> {
    if (input instanceof Request) {
      return this.fetch(requestInit ? new Request(input, requestInit) : input, env, executionCtx)
    }
    const text = input.toString()
    return this.fetch(
      new Request(
        /^https?:\/\//.test(text) ? text : `http://localhost${mergePath('/', text)}`,
        requestInit
      ),
      env,
      executionCtx
    )
  }
}

// Re-export the HTTP method constants so callers can build specs without
// importing from internal router modules.
export { METHODS, METHOD_NAME_ALL, METHOD_NAME_ALL_LOWERCASE }
export type { RouterRoute }
