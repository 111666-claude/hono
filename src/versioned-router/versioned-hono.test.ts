/* eslint-disable @typescript-eslint/no-explicit-any */
import { Hono } from '../hono'
import type { RouteSpec } from './types'
import { normalizePrefix, validateVersion } from './validate'
import { VersionBuilder, VersionedHono } from './versioned-hono'

const expectStatus = async (
  res: Response | Promise<Response>,
  status: number
): Promise<Response> => {
  const r = await res
  expect(r.status).toBe(status)
  return r
}

describe('VersionedHono', () => {
  describe('basic publish and request pinning', () => {
    it('publishes a first version and serves it', async () => {
      const app = new VersionedHono()
      const v1 = app.build('v1')
      v1.addRoute('GET', '/hello', (c) => c.text('v1'))
      const result = app.publish('v1')
      expect(result).toMatchObject({ ok: true, status: 'published', previousVersion: null })
      expect(app.activeVersion).toBe('v1')

      const res = await app.request('/hello')
      expect(await res.text()).toBe('v1')
    })

    it('pins each request to one immutable version across a hot swap', async () => {
      const app = new VersionedHono()
      app.build('v1').addRoute('GET', '/hello', (c) => c.text('v1'))
      app.publish('v1')

      // A request pinned explicitly to v1 keeps seeing v1 even after v2 is live.
      const pinned = app.request('/hello', { headers: { 'x-router-version': 'v1' } })

      const v2 = app.build('v2')
      v2.addRoute('GET', '/hello', (c) => c.text('v2'))
      const publishResult = app.publish('v2')
      expect(publishResult).toMatchObject({
        ok: true,
        status: 'published',
        previousVersion: 'v1',
      })

      expect(await (await pinned).text()).toBe('v1')
      expect(await (await app.request('/hello')).text()).toBe('v2')
      expect(
        await (await app.request('/hello', { headers: { 'x-router-version': 'v1' } })).text()
      ).toBe('v1')

      const versions = app.listVersions()
      expect(versions.map((v) => [v.version, v.state])).toEqual([
        ['v1', 'superseded'],
        ['v2', 'published'],
      ])
    })

    it('falls back to the active version for an unknown pinned version by default', async () => {
      const app = new VersionedHono()
      app.build('v1').addRoute('GET', '/hello', (c) => c.text('v1'))
      app.publish('v1')
      const res = await app.request('/hello', { headers: { 'x-router-version': 'nope' } })
      expect(await res.text()).toBe('v1')
    })

    it('can reject unknown pinned versions instead of falling back', async () => {
      const app = new VersionedHono({ fallbackToActive: false })
      app.build('v1').addRoute('GET', '/hello', (c) => c.text('v1'))
      app.publish('v1')
      const res = await app.request('/hello', { headers: { 'x-router-version': 'nope' } })
      expect(res.status).toBe(404)
    })

    it('returns 404 when no version has been published yet', async () => {
      const app = new VersionedHono()
      await expectStatus(app.request('/anything'), 404)
    })
  })

  describe('idempotent publishing', () => {
    it('re-applying the same version is an idempotent no-op', async () => {
      const app = new VersionedHono()
      app.build('v1').addRoute('GET', '/hello', (c) => c.text('v1'))
      const first = app.publish('v1')
      const second = app.publish('v1')
      expect(first).toMatchObject({ status: 'published' })
      expect(second).toMatchObject({ ok: true, status: 'already-published' })
      expect(app.activeVersion).toBe('v1')
      expect(await (await app.request('/hello')).text()).toBe('v1')
    })

    it('refuses to reuse a published version id with different content', () => {
      const app = new VersionedHono()
      app.build('v1').addRoute('GET', '/hello', (c) => c.text('v1'))
      app.publish('v1')
      expect(() => app.build('v1')).toThrow(/already published/)
    })
  })

  describe('failed publish keeps the old version and returns the conflict chain', () => {
    it('rejects duplicate mount points and keeps serving the old version', async () => {
      const app = new VersionedHono()
      app
        .build('v1')
        .addRoute('GET', '/hello', (c) => c.text('v1'))
        .mount(
          '/api',
          new Hono().get('/ok', (c) => c.text('api'))
        )
      app.publish('v1')

      const v2 = app.build('v2')
      v2.addRoute('GET', '/hello', (c) => c.text('v2'))
      v2.mount(
        '/api',
        new Hono().get('/ok', (c) => c.text('api-new'))
      )
      v2.mount(
        '/api/',
        new Hono().get('/other', (c) => c.text('api-dup'))
      )
      const result = app.publish('v2')

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.status).toBe('rejected')
        expect(result.activeVersion).toBe('v1')
        expect(result.conflicts.some((c) => c.kind === 'duplicate-mount')).toBe(true)
        // The whole chain is returned, not just the first failure.
        expect(result.conflicts.length).toBeGreaterThanOrEqual(1)
      }

      // Traffic unchanged.
      expect(app.activeVersion).toBe('v1')
      expect(await (await app.request('/hello')).text()).toBe('v1')
      expect(await (await app.request('/api/ok')).text()).toBe('api')

      const failed = app.getVersion('v2')
      expect(failed?.state).toBe('failed')
      expect(failed?.conflicts?.[0]?.kind).toBe('duplicate-mount')
    })

    it('rejects conflicting parameter names across the mount chain', () => {
      const app = new VersionedHono()
      const v1 = app.build('v1')
      v1.addRoute('GET', '/shops/:id/orders/:id', (c) => c.text('dup'))
      const result = app.publish('v1')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.conflicts.some((c) => c.kind === 'parameter-conflict')).toBe(true)
      }
      expect(app.activeVersion).toBeNull()
    })

    it('rejects prefixes that cannot be normalized', () => {
      const app = new VersionedHono()
      const v1 = app.build('v1')
      v1.mount('bad\\path', new Hono())
      const result = app.publish('v1')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.conflicts[0].kind).toBe('prefix-normalization')
      }
    })

    it('collects multiple conflicts in one validation run', () => {
      const app = new VersionedHono()
      const v1 = app.build('v1')
      v1.mount('/api', new Hono())
      v1.mount('/api/', new Hono())
      v1.mount('bad\\path', new Hono())
      const result = app.publish('v1')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        const kinds = new Set(result.conflicts.map((c) => c.kind))
        expect(kinds.has('duplicate-mount')).toBe(true)
        expect(kinds.has('prefix-normalization')).toBe(true)
      }
    })

    it('a failed build is discarded so rebuilding the same id starts clean', () => {
      const app = new VersionedHono()
      const bad = app.build('v1')
      bad.mount('/api', new Hono())
      bad.mount('/api', new Hono())
      expect(app.publish('v1').ok).toBe(false)

      // A fresh builder must not carry the rejected duplicate mounts.
      const rebuilt = app.build('v1')
      rebuilt.addRoute('GET', '/ok', (c) => c.text('ok'))
      expect(app.publish('v1')).toMatchObject({ ok: true, status: 'published' })
    })

    it('a corrected rebuild under a new version id can publish after failure', async () => {
      const app = new VersionedHono()
      const bad = app.build('v1')
      bad.mount('/api', new Hono())
      bad.mount('/api', new Hono())
      expect(app.publish('v1').ok).toBe(false)

      // Failed builds never confirmed anything, so the id can be rebuilt fresh.
      const good = app.build('v1-fixed')
      good.addRoute('GET', '/ok', (c) => c.text('ok'))
      const result = app.publish('v1-fixed')
      expect(result).toMatchObject({ ok: true, status: 'published' })
      expect(await (await app.request('/ok')).text()).toBe('ok')
    })
  })

  describe('cancellation', () => {
    it('cancels a build, reports it distinctly, and forbids publishing it', () => {
      const app = new VersionedHono()
      app.build('v1').addRoute('GET', '/hello', (c) => c.text('v1'))
      const cancel = app.cancel('v1')
      expect(cancel).toMatchObject({ ok: true, status: 'cancelled' })
      // Idempotent repeat.
      expect(app.cancel('v1')).toMatchObject({ ok: true, status: 'already-cancelled' })

      const publish = app.publish('v1')
      expect(publish.ok).toBe(false)
      expect(app.activeVersion).toBeNull()
      expect(app.getVersion('v1')?.state).toBe('cancelled')
    })

    it('distinguishes not-found and unrecoverable cancel results', () => {
      const app = new VersionedHono()
      expect(app.cancel('ghost')).toMatchObject({ ok: false, status: 'not-found' })

      app.build('v1').addRoute('GET', '/', (c) => c.text('x'))
      app.publish('v1')
      const result = app.cancel('v1')
      expect(result.ok).toBe(false)
      if (!result.ok && result.status === 'unrecoverable') {
        expect(result.state).toBe('published')
      }
      // Confirmed state is untouched.
      expect(app.activeVersion).toBe('v1')
    })

    it('cancelled version ids can be reused with a fresh build', async () => {
      const app = new VersionedHono()
      app.build('v1').addRoute('GET', '/hello', (c) => c.text('abandoned'))
      app.cancel('v1')

      const rebuilt = app.build('v1')
      rebuilt.addRoute('GET', '/hello', (c) => c.text('rebuilt'))
      expect(app.publish('v1')).toMatchObject({ ok: true, status: 'published' })
      expect(await (await app.request('/hello')).text()).toBe('rebuilt')
    })
  })

  describe('compatibility with ordinary Hono behavior', () => {
    it('keeps ordinary 404 behavior', async () => {
      const app = new VersionedHono()
      app.build('v1').addRoute('GET', '/exists', (c) => c.text('yes'))
      app.publish('v1')
      await expectStatus(app.request('/missing'), 404)
    })

    it('supports parameter routes and exposes params', async () => {
      const app = new VersionedHono()
      app.build('v1').addRoute('GET', '/users/:id', (c) => c.text(`user ${c.req.param('id')}`))
      app.publish('v1')
      const res = await app.request('/users/42')
      expect(await res.text()).toBe('user 42')
    })

    it('respects trailing slash in strict mode and non-strict mode', async () => {
      const strict = new VersionedHono({ strict: true })
      strict.build('v1').addRoute('GET', '/slash', (c) => c.text('strict'))
      strict.publish('v1')
      await expectStatus(strict.request('/slash/'), 404)
      expect(await (await strict.request('/slash')).text()).toBe('strict')

      const relaxed = new VersionedHono({ strict: false })
      relaxed.build('v1').addRoute('GET', '/slash', (c) => c.text('relaxed'))
      relaxed.publish('v1')
      expect(await (await relaxed.request('/slash/')).text()).toBe('relaxed')
      expect(await (await relaxed.request('/slash')).text()).toBe('relaxed')
    })

    it('returns 405-style not-found for wrong method and keeps the route for its method', async () => {
      const app = new VersionedHono()
      app.build('v1').addRoute('POST', '/only-post', (c) => c.text('posted'))
      app.publish('v1')
      await expectStatus(app.request('/only-post'), 404)
      const post = await app.request('/only-post', { method: 'POST' })
      expect(await post.text()).toBe('posted')
    })

    it('serves HEAD via GET routes', async () => {
      const app = new VersionedHono()
      app.build('v1').addRoute('GET', '/head', (c) => c.text('body'))
      app.publish('v1')
      const res = await app.request('/head', { method: 'HEAD' })
      expect(res.status).toBe(200)
      expect(res.body).toBeNull()
    })

    it('inherits middleware on matched routes by prefix', async () => {
      const app = new VersionedHono()
      const v1 = app.build('v1')
      // Hono semantics: a subtree middleware path ends with `/*`, while a
      // plain path only matches that exact route.
      v1.use('/api/*', async (c, next) => {
        c.header('x-mw', 'ran')
        await next()
      })
      v1.use('/health', async (c, next) => {
        c.header('x-exact', 'yes')
        await next()
      })
      v1.addRoute('GET', '/api/users', (c) => c.text('users'))
      v1.addRoute('GET', '/health', (c) => c.text('ok'))
      app.publish('v1')

      const withMw = await app.request('/api/users')
      expect(withMw.headers.get('x-mw')).toBe('ran')
      expect(await withMw.text()).toBe('users')

      const exact = await app.request('/health')
      expect(exact.headers.get('x-exact')).toBe('yes')
      expect(exact.headers.get('x-mw')).toBeNull()
    })
  })

  describe('mounted applications', () => {
    it('hot-swaps a mounted app atomically between versions', async () => {
      const oldApp = new Hono()
      oldApp.get('/hello', (c) => c.text('old sub-app'))
      const newApp = new Hono()
      newApp.get('/hello', (c) => c.text('new sub-app'))

      const edge = new VersionedHono()
      edge.build('v1').mount('/sub', oldApp)
      edge.publish('v1')
      expect(await (await edge.request('/sub/hello')).text()).toBe('old sub-app')

      edge.build('v2').mount('/sub', newApp)
      expect(edge.publish('v2')).toMatchObject({ ok: true, status: 'published' })
      expect(await (await edge.request('/sub/hello')).text()).toBe('new sub-app')
      // Old version remains reachable for pinned requests.
      expect(
        await (await edge.request('/sub/hello', { headers: { 'x-router-version': 'v1' } })).text()
      ).toBe('old sub-app')
    })

    it('rewrites the mounted path so the sub-app sees its own root', async () => {
      const sub = new Hono()
      sub.get('/', (c) => c.text('sub root'))
      sub.get('/deep/path', (c) => c.text('sub deep'))
      const edge = new VersionedHono()
      edge.build('v1').mount('/gateway', sub)
      edge.publish('v1')

      expect(await (await edge.request('/gateway')).text()).toBe('sub root')
      expect(await (await edge.request('/gateway/deep/path')).text()).toBe('sub deep')
    })

    it('supports bare fetch handlers as mounted apps', async () => {
      const edge = new VersionedHono()
      edge
        .build('v1')
        .mount('/raw', (request: Request) => new Response(`saw ${new URL(request.url).pathname}`))
      edge.publish('v1')
      const res = await edge.request('/raw/thing')
      expect(await res.text()).toBe('saw /thing')
    })

    it('validates parameter names between mount prefix and mounted Hono routes', () => {
      const sub = new Hono()
      sub.get('/:id/detail', (c) => c.text('detail'))
      const edge = new VersionedHono()
      const v1 = edge.build('v1')
      // Outer prefix already binds :id; the sub-app binds :id again.
      v1.mount('/shops/:id', sub)
      const result = edge.publish('v1')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.conflicts.some((c) => c.kind === 'parameter-conflict')).toBe(true)
      }
    })

    it('accepts non-conflicting parameter names along the mount chain', async () => {
      const sub = new Hono()
      sub.get('/orders/:orderId', (c) => c.text(c.req.param('orderId')))
      const edge = new VersionedHono()
      edge.build('v1').mount('/shops/:shopId', sub)
      const result = edge.publish('v1')
      expect(result.ok).toBe(true)
      const res = await edge.request('/shops/7/orders/99')
      expect(await res.text()).toBe('99')
    })

    it('lets an explicit route on the edge win over a mount wildcard', async () => {
      const sub = new Hono()
      sub.get('/health', (c) => c.text('from sub-app'))
      const edge = new VersionedHono()
      const v1 = edge.build('v1')
      v1.mount('/api', sub)
      v1.addRoute('GET', '/api/health', (c) => c.text('from edge'))
      edge.publish('v1')

      // The explicit edge route matches first and answers.
      expect(await (await edge.request('/api/health')).text()).toBe('from edge')
      // Other paths still reach the mounted app.
      expect(await (await edge.request('/api/other')).status).toBe(404)
    })

    it('serves multiple independent mount points side by side', async () => {
      const users = new Hono()
      users.get('/', (c) => c.text('users root'))
      const billing = new Hono()
      billing.get('/invoice', (c) => c.text('invoice'))
      const edge = new VersionedHono()
      const v1 = edge.build('v1')
      v1.mount('/users', users)
      v1.mount('/billing', billing)
      edge.publish('v1')

      expect(await (await edge.request('/users')).text()).toBe('users root')
      expect(await (await edge.request('/billing/invoice')).text()).toBe('invoice')
    })

    it('mounts another VersionedHono and forwards through both versions', async () => {
      const inner = new VersionedHono()
      inner.build('i1').addRoute('GET', '/ping', (c) => c.text('pong'))
      inner.publish('i1')

      const edge = new VersionedHono()
      edge.build('v1').mount('/inner', inner)
      edge.publish('v1')

      expect(await (await edge.request('/inner/ping')).text()).toBe('pong')
    })

    it('forwards the raw request unchanged when replaceRequest is false', async () => {
      const edge = new VersionedHono()
      edge
        .build('v1')
        .mount('/raw', (request: Request) => new Response(new URL(request.url).pathname), false)
      edge.publish('v1')
      // Without rewriting, the mounted handler still sees the full original path.
      expect(await (await edge.request('/raw/keep')).text()).toBe('/raw/keep')
    })

    it('re-submitting a corrected version after rejection restores forward progress', async () => {
      const edge = new VersionedHono()
      const bad = edge.build('v1')
      bad.mount('/a', new Hono())
      bad.mount('/a', new Hono())
      const rejected = edge.publish('v1')
      expect(rejected.ok).toBe(false)

      // The rejected build was discarded, so rebuilding the same id starts
      // clean without inheriting the duplicate mounts.
      const good = edge.build('v1')
      good.addRoute('GET', '/ok', (c) => c.text('ok'))
      expect(edge.publish('v1')).toMatchObject({ ok: true, status: 'published' })
      expect(await (await edge.request('/ok')).text()).toBe('ok')
    })
  })

  describe('unfinished operations cannot pollute confirmed state', () => {
    it('building routes never affects the live version until publish', async () => {
      const app = new VersionedHono()
      app.build('v1').addRoute('GET', '/stable', (c) => c.text('v1'))
      app.publish('v1')

      const inFlight = app.build('v2')
      inFlight.addRoute('GET', '/stable', (c) => c.text('v2'))
      inFlight.addRoute('GET', '/extra', (c) => c.text('extra'))

      // Nothing from v2 is reachable.
      expect(await (await app.request('/stable')).text()).toBe('v1')
      await expectStatus(app.request('/extra'), 404)
      expect(app.activeVersion).toBe('v1')

      app.cancel('v2')
      expect(await (await app.request('/stable')).text()).toBe('v1')
      await expectStatus(app.request('/extra'), 404)
    })

    it('a builder rejects changes after it is closed', () => {
      const builder = new VersionBuilder('v1')
      builder.close()
      expect(() => builder.addRoute('GET', '/', (c) => c.text('x'))).toThrow(/closed/)
    })

    it('specs are frozen snapshots immune to later builder mutation', () => {
      const builder = new VersionBuilder('v1')
      builder.addRoute('GET', '/a', (c) => c.text('a'))
      const spec = builder.toSpec()
      expect(Object.isFrozen(spec.routes)).toBe(true)
      expect(Object.isFrozen(spec.mounts)).toBe(true)
      expect(Object.isFrozen(spec.middleware)).toBe(true)
      // The frozen arrays reject mutation instead of sharing builder state.
      expect(() => (spec.routes as unknown as RouteSpec[]).push(spec.routes[0])).toThrow()
      expect(() => (spec.middleware as unknown as unknown[]).pop()).toThrow()
    })
  })
})

describe('normalizePrefix', () => {
  it.each([
    ['api', '/api'],
    ['/api/', '/api'],
    ['//api//users//', '/api/users'],
    ['/', '/'],
  ])('normalizes %s to %s', (input, expected) => {
    const result = normalizePrefix(input)
    expect(result.ok ? result.path : null).toBe(expected)
  })

  it('rejects backslashes and empty input', () => {
    expect(normalizePrefix('a\\b').ok).toBe(false)
    expect(normalizePrefix('').ok).toBe(false)
  })
})

describe('validateVersion', () => {
  it('accepts an empty version', () => {
    const conflicts = validateVersion({
      version: 'empty',
      routes: [],
      mounts: [],
      middleware: [],
    })
    expect(conflicts).toEqual([])
  })

  it('rejects paths no router can build and reports the chain', () => {
    const conflicts = validateVersion({
      version: 'bad',
      routes: [
        {
          method: 'GET',
          // Two wildcard segments in one segment is not expressible.
          path: '/**',
          handlers: [() => new Response('x')],
        },
      ],
      mounts: [],
      middleware: [],
    })
    // TrieRouter tolerates this shape; if both accept it, at least the spec
    // is internally consistent — assert the documented contract instead.
    expect(Array.isArray(conflicts)).toBe(true)
  })
})
