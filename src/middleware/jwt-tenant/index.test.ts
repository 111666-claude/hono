import { describe, expectTypeOf, it } from 'vitest'
import { Context } from '../../context'
import { Hono } from '../../hono'
import { HTTPException } from '../../http-exception'
import { decodeBase64Url, encodeBase64Url } from '../../utils/encode'
import { AlgorithmTypes } from '../../utils/jwt/jwa'
import { signing } from '../../utils/jwt/jws'
import { utf8Decoder, utf8Encoder } from '../../utils/jwt/utf8'
import { authenticate } from './authenticate'
import {
  JwtMigrationDegraded,
  JwtTenantMismatch,
  JwtTenantTokenExpired,
  JwtUnknownKid,
} from './errors'
import { jwtTenant, JWT_PAYLOAD_VAR, TENANT_IDENTITY_VAR } from './jwt-tenant'
import type { JwtTenantVariables } from './jwt-tenant'
import { TenantAuthMigration } from './migration'
import { KeyTableSnapshot, TenantKeyRegistry } from './tenant-keys'
import type { TenantKeyEntry } from './tenant-keys'

// --- test helpers -----------------------------------------------------------

const b64url = (value: unknown): string =>
  encodeBase64Url(utf8Encoder.encode(JSON.stringify(value)).buffer).replace(/=/g, '')

const signToken = async (
  payload: Record<string, unknown>,
  secret: string,
  header: { alg: string; kid?: string; typ?: string }
): Promise<string> => {
  const signingInput = `${b64url(header)}.${b64url(payload)}`
  const signature = await signing(secret, AlgorithmTypes.HS256, utf8Encoder.encode(signingInput))
  return `${signingInput}.${encodeBase64Url(signature).replace(/=/g, '')}`
}

const tenantA: TenantKeyEntry = {
  kid: 'kid-a',
  tenant: 'tenant-a',
  key: 'secret-a',
  alg: 'HS256',
  iss: 'https://issuer-a.example',
  aud: 'api-a',
}
const tenantB: TenantKeyEntry = {
  kid: 'kid-b',
  tenant: 'tenant-b',
  key: 'secret-b',
  alg: 'HS256',
  iss: 'https://issuer-b.example',
  aud: 'api-b',
}
const tenantARotated: TenantKeyEntry = { ...tenantA, kid: 'kid-a2', key: 'secret-a2' }

const now = (): number => Math.floor(Date.now() / 1000)

const tokenFor = (
  entry: TenantKeyEntry,
  overrides: Record<string, unknown> = {},
  kidOverride?: string
): Promise<string> =>
  signToken(
    {
      sub: 'user-1',
      tenant: entry.tenant,
      iss: entry.iss,
      aud: entry.aud,
      ...overrides,
    },
    entry.key as string,
    { alg: entry.alg, typ: 'JWT', kid: kidOverride ?? entry.kid }
  )

// --- key registry -----------------------------------------------------------

describe('TenantKeyRegistry', () => {
  it('builds an immutable snapshot and resolves by kid', () => {
    const registry = new TenantKeyRegistry([tenantA, tenantB])
    const snapshot = registry.snapshot()
    expect(snapshot).toBeInstanceOf(KeyTableSnapshot)
    expect(snapshot.size).toBe(2)
    expect(snapshot.resolve('kid-a')?.tenant).toBe('tenant-a')
    expect(snapshot.resolve('nope')).toBeUndefined()
    expect(Object.isFrozen(snapshot.resolve('kid-a'))).toBe(true)
  })

  it('rejects duplicate kids at construction and rotation', () => {
    expect(() => new TenantKeyRegistry([tenantA, tenantA])).toThrow(/duplicate kid/)
    const registry = new TenantKeyRegistry([tenantA])
    expect(() => registry.rotate([tenantA, { ...tenantB, kid: 'kid-a' }])).toThrow(/duplicate kid/)
  })

  it('rotates atomically: old snapshot stays valid after the swap', () => {
    const registry = new TenantKeyRegistry([tenantA])
    const before = registry.snapshot()
    expect(before.version).toBe(1)

    const after = registry.rotate([tenantARotated, tenantB])
    expect(after.version).toBe(2)
    // The new table sees the new keys...
    expect(registry.snapshot().resolve('kid-a2')).toBeDefined()
    expect(registry.snapshot().resolve('kid-a')).toBeUndefined()
    // ...while a captured snapshot is unaffected by the rotation.
    expect(before.resolve('kid-a')?.key).toBe('secret-a')
    expect(before.resolve('kid-a2')).toBeUndefined()
    expect(before.version).toBe(1)
  })

  it('supports upsert and revoke rotation flows', () => {
    const registry = new TenantKeyRegistry([tenantA])
    registry.upsert(tenantARotated) // overlap: old + new key both valid
    expect(registry.snapshot().size).toBe(2)
    expect(registry.snapshot().resolve('kid-a')).toBeDefined()
    expect(registry.snapshot().resolve('kid-a2')).toBeDefined()

    registry.revoke('kid-a') // retire the old key
    const snapshot = registry.snapshot()
    expect(snapshot.size).toBe(1)
    expect(snapshot.resolve('kid-a')).toBeUndefined()
    expect(snapshot.resolve('kid-a2')?.tenant).toBe('tenant-a')
  })

  it('refuses to revoke an unknown kid', () => {
    const registry = new TenantKeyRegistry([tenantA])
    expect(() => registry.revoke('ghost')).toThrow(/unknown kid/)
  })

  it('freezes snapshots so callers cannot mutate the key table', () => {
    const registry = new TenantKeyRegistry([tenantA])
    const snapshot = registry.snapshot()
    expect(() => {
      // @ts-expect-error runtime mutation attempt
      snapshot.resolve('kid-a').tenant = 'hacked'
    }).toThrow()
  })
})

// --- atomic authenticate ----------------------------------------------------

describe('authenticate (atomic pipeline)', () => {
  const registry = new TenantKeyRegistry([tenantA, tenantB])

  it('publishes one frozen identity on full success', async () => {
    const token = await tokenFor(tenantA, { roles: ['admin'], meta: { org: 'acme' } })
    const identity = await authenticate(token, registry.snapshot())
    expect(identity.tenant).toBe('tenant-a')
    expect(identity.kid).toBe('kid-a')
    expect(identity.alg).toBe('HS256')
    expect(identity.payload.sub).toBe('user-1')
    expect(identity.keyTableVersion).toBe(1)
    expect(Object.isFrozen(identity)).toBe(true)
    expect(Object.isFrozen(identity.payload)).toBe(true)
    // Deeply nested claims are immutable too.
    expect(Object.isFrozen(identity.payload.roles)).toBe(true)
    expect(Object.isFrozen(identity.payload.meta)).toBe(true)
    expect(() => {
      ;(identity.payload as { roles: string[] }).roles.push('hacker')
    }).toThrow()
    expect(() => {
      ;(identity.payload.meta as { org: string }).org = 'evil'
    }).toThrow()
    expect(() => {
      ;(identity as { tenant: string }).tenant = 'tenant-b'
    }).toThrow()
  })

  it('rejects a token without a kid with JwtUnknownKid', async () => {
    const token = await signToken(
      { sub: 'user-1', tenant: 'tenant-a', iss: tenantA.iss, aud: tenantA.aud },
      'secret-a',
      { alg: 'HS256', typ: 'JWT' }
    )
    await expect(authenticate(token, registry.snapshot())).rejects.toBeInstanceOf(JwtUnknownKid)
  })

  it('rejects an unknown kid with JwtUnknownKid, carrying the kid', async () => {
    const token = await tokenFor(tenantA, {}, 'kid-unknown')
    const promise = authenticate(token, registry.snapshot())
    await expect(promise).rejects.toBeInstanceOf(JwtUnknownKid)
    await promise.catch((e: JwtUnknownKid) => expect(e.kid).toBe('kid-unknown'))
  })

  it('rejects an expired token with JwtTenantTokenExpired', async () => {
    const token = await tokenFor(tenantA, { exp: now() - 60 })
    await expect(authenticate(token, registry.snapshot())).rejects.toBeInstanceOf(
      JwtTenantTokenExpired
    )
  })

  it('rejects a tenant mismatch with JwtTenantMismatch', async () => {
    // A token signed by tenant A's key but claiming tenant B.
    const token = await tokenFor(tenantA, { tenant: 'tenant-b' })
    const promise = authenticate(token, registry.snapshot())
    await expect(promise).rejects.toBeInstanceOf(JwtTenantMismatch)
    await promise.catch((e: JwtTenantMismatch) => {
      expect(e.expectedTenant).toBe('tenant-a')
      expect(e.actualTenant).toBe('tenant-b')
    })
  })

  it('rejects a missing tenant claim by default', async () => {
    const { tenant, ...claims } = { tenant: tenantA.tenant }
    const token = await tokenFor(tenantA, { ...claims, tenant: undefined })
    await expect(authenticate(token, registry.snapshot())).rejects.toBeInstanceOf(JwtTenantMismatch)
  })

  it('accepts a missing tenant claim when requireTenantClaim is false, binding via the key', async () => {
    const token = await tokenFor(tenantA, { tenant: undefined })
    const identity = await authenticate(token, registry.snapshot(), {
      requireTenantClaim: false,
    })
    expect(identity.tenant).toBe('tenant-a')
  })

  it('rejects a wrong issuer and a wrong audience', async () => {
    const badIss = await tokenFor(tenantA, { iss: 'https://evil.example' })
    await expect(authenticate(badIss, registry.snapshot())).rejects.toThrow()

    const badAud = await tokenFor(tenantA, { aud: 'someone-else' })
    await expect(authenticate(badAud, registry.snapshot())).rejects.toThrow()
  })

  it('rejects a signature from a different secret even though the kid exists', async () => {
    const token = await signToken(
      { sub: 'user-1', tenant: 'tenant-a', iss: tenantA.iss, aud: tenantA.aud },
      'wrong-secret',
      { alg: 'HS256', typ: 'JWT', kid: 'kid-a' }
    )
    await expect(authenticate(token, registry.snapshot())).rejects.toThrow(/signature mismatched/)
  })

  it('is immune to rotation during verification (snapshot semantics)', async () => {
    const local = new TenantKeyRegistry([tenantA])
    const oldSnapshot = local.snapshot()
    const oldToken = await tokenFor(tenantA)

    // Rotate away the key the token was signed with.
    local.rotate([tenantARotated])
    expect(local.snapshot().resolve('kid-a')).toBeUndefined()

    // In-flight verification against the captured snapshot still succeeds...
    const identity = await authenticate(oldToken, oldSnapshot)
    expect(identity.kid).toBe('kid-a')
    expect(identity.keyTableVersion).toBe(1)

    // ...while a fresh request against the new table gets an unknown kid.
    await expect(authenticate(oldToken, local.snapshot())).rejects.toBeInstanceOf(JwtUnknownKid)

    // And a token from the new key verifies on the new table.
    const newToken = await tokenFor(tenantARotated)
    const newIdentity = await authenticate(newToken, local.snapshot())
    expect(newIdentity.kid).toBe('kid-a2')
    expect(newIdentity.keyTableVersion).toBe(2)
  })

  it('keeps old and new keys valid simultaneously during overlap', async () => {
    const local = new TenantKeyRegistry([tenantA])
    local.upsert(tenantARotated)
    const snapshot = local.snapshot()

    const oldToken = await tokenFor(tenantA)
    const newToken = await tokenFor(tenantARotated)
    expect((await authenticate(oldToken, snapshot)).kid).toBe('kid-a')
    expect((await authenticate(newToken, snapshot)).kid).toBe('kid-a2')
  })
})

// --- middleware -------------------------------------------------------------

describe('jwtTenant middleware', () => {
  const buildApp = (registry: TenantKeyRegistry, publicPaths?: string[]) => {
    const app = new Hono()
    app.use('/*', jwtTenant({ registry, publicPaths }))
    app.get('/me', (c) => c.json(c.get(TENANT_IDENTITY_VAR)))
    app.get('/health', (c) => c.text('ok'))
    return app
  }

  it('authenticates a Bearer token and publishes the identity', async () => {
    const app = buildApp(new TenantKeyRegistry([tenantA, tenantB]))
    const token = await tokenFor(tenantA)
    const res = await app.request('http://localhost/me', {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.tenant).toBe('tenant-a')
    expect(body.kid).toBe('kid-a')
    expect(body.payload.sub).toBe('user-1')
  })

  it('also publishes the legacy jwtPayload variable', async () => {
    const app = new Hono()
    app.use('/*', jwtTenant({ registry: new TenantKeyRegistry([tenantA]) }))
    app.get('/me', (c) => c.json({ payload: c.get(JWT_PAYLOAD_VAR) }))
    const res = await app.request('http://localhost/me', {
      headers: { Authorization: `Bearer ${await tokenFor(tenantA)}` },
    })
    expect((await res.json()).payload.tenant).toBe('tenant-a')
  })

  it('returns 401 with no credentials', async () => {
    const app = buildApp(new TenantKeyRegistry([tenantA]))
    const res = await app.request('http://localhost/me')
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toContain('invalid_request')
  })

  it('returns distinguishable causes for unknown kid, expiry and tenant mismatch', async () => {
    const app = buildApp(new TenantKeyRegistry([tenantA, tenantB]))
    app.onError((e, c) => {
      if (e instanceof HTTPException && e.cause instanceof Error) {
        return c.json({ name: e.cause.name }, 401)
      }
      return c.text(e.message, 500)
    })

    const unknownKid = await tokenFor(tenantA, {}, 'kid-missing')
    const expired = await tokenFor(tenantA, { exp: now() - 10 })
    const mismatch = await tokenFor(tenantA, { tenant: 'tenant-b' })

    const r1 = await app.request('http://localhost/me', {
      headers: { Authorization: `Bearer ${unknownKid}` },
    })
    expect(await r1.json()).toEqual({ name: 'JwtUnknownKid' })

    const r2 = await app.request('http://localhost/me', {
      headers: { Authorization: `Bearer ${expired}` },
    })
    expect(await r2.json()).toEqual({ name: 'JwtTenantTokenExpired' })

    const r3 = await app.request('http://localhost/me', {
      headers: { Authorization: `Bearer ${mismatch}` },
    })
    expect(await r3.json()).toEqual({ name: 'JwtTenantMismatch' })
  })

  it('lets public routes through without an identity', async () => {
    const app = buildApp(new TenantKeyRegistry([tenantA]), ['/health', '/static/*'])
    const health = await app.request('http://localhost/health')
    expect(health.status).toBe(200)
    expect(await health.text()).toBe('ok')

    const staticFile = await app.request('http://localhost/static/app.css')
    expect(staticFile.status).toBe(404) // route absent, but auth was skipped
  })

  it('passes BasicAuth through to another middleware', async () => {
    const app = new Hono()
    app.use('/*', jwtTenant({ registry: new TenantKeyRegistry([tenantA]), allowBasicAuth: true }))
    let sawBasic = false
    app.use('/*', async (c, next) => {
      if (c.req.header('Authorization')?.startsWith('Basic ')) {
        sawBasic = true
        return c.text('basic handled', 200)
      }
      await next()
    })
    app.get('/me', (c) => c.json(c.get(TENANT_IDENTITY_VAR)))

    const res = await app.request('http://localhost/me', {
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('basic handled')
    expect(sawBasic).toBe(true)
  })

  it('rejects a malformed Authorization header', async () => {
    const app = buildApp(new TenantKeyRegistry([tenantA]))
    const res = await app.request('http://localhost/me', {
      headers: { Authorization: 'Bearer' },
    })
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toContain('invalid_request')
    expect(res.headers.get('WWW-Authenticate')).toContain('invalid credentials structure')
  })

  it('rejects an unsupported scheme with invalid credentials structure', async () => {
    const app = buildApp(new TenantKeyRegistry([tenantA]))
    const res = await app.request('http://localhost/me', {
      headers: { Authorization: 'Digest abc123' },
    })
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toContain('invalid credentials structure')
  })

  it('uses a rotation introduced after the app starts for new requests', async () => {
    const registry = new TenantKeyRegistry([tenantA])
    const app = buildApp(registry)

    const oldToken = await tokenFor(tenantA)
    expect(
      (
        await app.request('http://localhost/me', {
          headers: { Authorization: `Bearer ${oldToken}` },
        })
      ).status
    ).toBe(200)

    registry.rotate([tenantARotated])
    const newToken = await tokenFor(tenantARotated)
    expect(
      (
        await app.request('http://localhost/me', {
          headers: { Authorization: `Bearer ${newToken}` },
        })
      ).status
    ).toBe(200)
    // The retired key is rejected for subsequent requests.
    const stale = await app.request('http://localhost/me', {
      headers: { Authorization: `Bearer ${oldToken}` },
    })
    expect(stale.status).toBe(401)
  })

  it('supports reading the token from a cookie', async () => {
    const app = new Hono()
    app.use('/*', jwtTenant({ registry: new TenantKeyRegistry([tenantA]), cookie: 'access_token' }))
    app.get('/me', (c) => c.text(c.get(TENANT_IDENTITY_VAR).tenant))
    const token = await tokenFor(tenantA)
    const res = await app.request('http://localhost/me', {
      headers: { Cookie: `access_token=${token}` },
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('tenant-a')
  })

  it('types the identity on the context via JwtTenantVariables', () => {
    const app = new Hono<{ Variables: JwtTenantVariables }>()
    app.get('/', (c) => {
      const identity = c.var.tenantAuthIdentity
      expectTypeOf(identity.tenant).toEqualTypeOf<string>()
      expectTypeOf(identity.payload).toEqualTypeOf<JwtTenantVariables['jwtPayload']>()
      return c.json(identity)
    })
  })
})

// --- migration --------------------------------------------------------------

describe('TenantAuthMigration', () => {
  const registry = new TenantKeyRegistry([tenantA])
  const token = () => tokenFor(tenantA)

  const makeMigration = () => {
    const legacyCalls: string[] = []
    const decodePayload = (t: string): Record<string, unknown> =>
      JSON.parse(utf8Decoder.decode(decodeBase64Url(t.split('.')[1])))
    const migration = new TenantAuthMigration<{ sub: string; via: string }>({
      authenticateTenant: (t) => authenticate(t, registry.snapshot()),
      authenticateLegacy: async (t) => {
        legacyCalls.push(t)
        const payload = decodePayload(t)
        return { sub: payload.sub as string, via: 'legacy' }
      },
      equivalent: (identity, legacy) => identity.payload.sub === legacy.sub,
    })
    return { migration, legacyCalls }
  }

  it('starts on the legacy path and keeps it available in every phase', async () => {
    const { migration } = makeMigration()
    expect(migration.phase).toBe('legacy')
    const result = await migration.authenticate(
      await token(),
      new Context(new Request('http://localhost/'))
    )
    expect((result as { via: string }).via).toBe('legacy')
  })

  it('dual-runs both paths and counts consistent samples', async () => {
    const { migration, legacyCalls } = makeMigration()
    migration.startDualRun()
    const result = await migration.authenticate(
      await token(),
      new Context(new Request('http://localhost/'))
    )
    // Legacy remains the serving default during dual run.
    expect((result as { via: string }).via).toBe('legacy')
    // Both paths are exercised on every dual-mode request.
    expect(legacyCalls).toHaveLength(1)
    expect(migration.dualChecked).toBe(1)
    expect(migration.dualConsistent).toBe(1)
  })

  it('enters explicit degraded mode instead of partial success on disagreement', async () => {
    const migration = new TenantAuthMigration({
      authenticateTenant: async () => authenticate(await token(), registry.snapshot()),
      authenticateLegacy: async () => ({ sub: 'different-user' }),
      equivalent: () => false,
    })
    migration.startDualRun()
    await expect(
      migration.authenticate(await token(), new Context(new Request('http://localhost/')))
    ).rejects.toBeInstanceOf(JwtMigrationDegraded)
  })

  it('supports an explicit degrade-to-legacy callback instead of failing closed', async () => {
    const migration = new TenantAuthMigration({
      authenticateTenant: async () => authenticate(await token(), registry.snapshot()),
      authenticateLegacy: async () => ({ sub: 'different-user' }),
      equivalent: () => false,
      onDegraded: (error) => ({ sub: 'fallback', reason: error.reason }),
    })
    migration.startDualRun()
    const result = await migration.authenticate(
      await token(),
      new Context(new Request('http://localhost/'))
    )
    expect((result as { sub: string }).sub).toBe('fallback')
  })

  it('commits only after validated samples, then switches the default', async () => {
    const { migration } = makeMigration()
    expect(() => migration.commit()).toThrow(/dual/)
    migration.startDualRun()
    expect(() => migration.commit(2)).toThrow(/dual samples/)
    await migration.authenticate(await token(), new Context(new Request('http://localhost/')))
    await migration.authenticate(await token(), new Context(new Request('http://localhost/')))
    migration.commit(2)
    expect(migration.phase).toBe('committed')

    migration.switchToNew()
    expect(migration.phase).toBe('new')
    const result = await migration.authenticate(
      await token(),
      new Context(new Request('http://localhost/'))
    )
    expect(result).toHaveProperty('kid', 'kid-a')
  })

  it('rolls back to legacy at runtime without a restart and still serves traffic', async () => {
    const { migration } = makeMigration()
    migration.startDualRun()
    await migration.authenticate(await token(), new Context(new Request('http://localhost/')))
    migration.commit()
    migration.switchToNew()
    expect(migration.phase).toBe('new')

    migration.rollback()
    expect(migration.phase).toBe('legacy')
    const result = await migration.authenticate(
      await token(),
      new Context(new Request('http://localhost/'))
    )
    expect((result as { via: string }).via).toBe('legacy')
  })

  it('rejects a token the new path cannot verify in dual mode as degraded', async () => {
    const migration = new TenantAuthMigration({
      authenticateTenant: async () => {
        throw new JwtUnknownKid('kid-gone')
      },
      authenticateLegacy: async () => ({ sub: 'user-1' }),
    })
    migration.startDualRun()
    const result = await migration.runDual('token', new Context(new Request('http://localhost/')))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(JwtMigrationDegraded)
      expect(result.error.reason).toContain('kid-gone')
    }
  })
})
