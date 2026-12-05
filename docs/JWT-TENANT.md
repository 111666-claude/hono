# Multi-tenant JWT Authentication (`hono/jwt-tenant`)

The `hono/jwt-tenant` middleware authenticates JWTs against a **rotatable,
tenant-bound key table**. It is additive: the existing `hono/jwt`, `hono/jwk`,
`hono/bearer-auth` and `hono/basic-auth` middlewares and their typings are
unchanged and keep working.

## Why a separate middleware

When a service rotates JWT signing keys, the old and new key both need to
validate tokens for a while. In a multi-tenant deployment each key belongs to a
tenant, and a request context must never reuse a cached identity from a
different tenant. `hono/jwt-tenant` addresses this by making authentication a
single atomic operation:

1. **Signature verification** against the key selected by the token's `kid`.
2. **Issuer / audience validation** using values bound to that key.
3. **Tenant binding** — the token's tenant claim must match the tenant that
   owns the verifying key.

Only when all three pass does the middleware publish **one immutable
identity** into the context. There is no intermediate state where a partially
validated token is visible.

## The key table and rotation

```ts
import { TenantKeyRegistry, jwtTenant } from 'hono/jwt-tenant'

const registry = new TenantKeyRegistry([
  {
    kid: 'tenant-a-key-1',
    tenant: 'tenant-a',
    key: 'tenant-a-secret',
    alg: 'HS256',
    iss: 'https://issuer-a.example',
    aud: 'api-a',
  },
  {
    kid: 'tenant-b-key-1',
    tenant: 'tenant-b',
    key: 'tenant-b-secret',
    alg: 'HS256',
    iss: 'https://issuer-b.example',
    aud: 'api-b',
  },
])

const app = new Hono()
app.use('/*', jwtTenant({ registry }))

app.get('/me', (c) => {
  const identity = c.get('tenantAuthIdentity')
  return c.json({ tenant: identity.tenant, payload: identity.payload })
})
```

Each request captures an **immutable snapshot** of the key table. Rotating the
table swaps the snapshot atomically, so:

- new requests use the new table;
- a request already authenticating finishes against the snapshot it captured;
- a key-table switch never changes an in-flight verification.

### Rotation flow: overlap then retire

```ts
// Introduce the new key while keeping the old one valid.
registry.upsert({
  kid: 'tenant-a-key-2',
  tenant: 'tenant-a',
  key: 'tenant-a-new-secret',
  alg: 'HS256',
  iss: 'https://issuer-a.example',
  aud: 'api-a',
})

// Once every old token has expired, retire the old key.
registry.revoke('tenant-a-key-1')
```

`upsert`, `revoke`, `update` and `rotate` all replace the snapshot atomically.

## Distinguishable errors

Failures throw an `HTTPException` (status `401`) whose `cause` is a specific
error class, so callers do not have to parse messages:

| Cause class               | Meaning                                            |
| ------------------------- | -------------------------------------------------- |
| `JwtUnknownKid`           | the `kid` is missing or not in the key table       |
| `JwtTenantTokenExpired`   | the token's `exp` has passed                       |
| `JwtTenantMismatch`       | the token's tenant does not match the key's tenant |
| core JWT errors           | bad signature, issuer, audience, header, and so on |

```ts
import { JwtUnknownKid, JwtTenantMismatch, JwtTenantTokenExpired } from 'hono/jwt-tenant'

app.onError((err, c) => {
  const cause = err instanceof HTTPException ? err.cause : undefined
  if (cause instanceof JwtUnknownKid) {
    return c.json({ error: 'unknown_key' }, 401)
  }
  if (cause instanceof JwtTenantTokenExpired) {
    return c.json({ error: 'expired' }, 401)
  }
  if (cause instanceof JwtTenantMismatch) {
    return c.json({ error: 'tenant_mismatch' }, 401)
  }
  return c.json({ error: 'unauthorized' }, 401)
})
```

## The published identity

On success the middleware sets two context variables:

- `tenantAuthIdentity` — a deeply frozen `AuthIdentity`
  (`tenant`, `kid`, `alg`, `payload`, `keyTableVersion`).
- `jwtPayload` — the verified claims, so code written against the classic
  `jwt` middleware's `jwtPayload` variable keeps working.

The identity is frozen before it is published and a fresh object is created per
request, so an identity can never be mutated or reused across requests.

## Public routes, BasicAuth and Bearer compatibility

```ts
app.use(
  '/*',
  jwtTenant({
    registry,
    publicPaths: ['/health', '/static/*'], // skip authentication entirely
    allowBasicAuth: true, // pass `Authorization: Basic …` through (default)
  })
)
```

- Public paths proceed without an identity.
- A `Basic` scheme is passed through so a separate BasicAuth middleware can
  handle it. Set `allowBasicAuth: false` to reject it instead.
- Ordinary `Bearer` tokens and cookie-based tokens use the same extraction
  rules as the `jwt` middleware.

## Migrating without a partial cut-over

`TenantAuthMigration` runs the legacy and new paths together and only switches
the default after complete validation. Every transition is an in-memory state
change, so rollback never requires a restart.

```ts
import { TenantAuthMigration } from 'hono/jwt-tenant'

const migration = new TenantAuthMigration({
  authenticateTenant: (token, ctx) =>
    authenticate(token, registry.snapshot()),
  // Reproduce the pre-migration behavior; it stays available in every phase.
  authenticateLegacy: async (token) => legacyVerify(token),
  equivalent: (identity, legacy) => identity.payload.sub === legacy.sub,
})

migration.startDualRun() // both paths run; legacy still serves, disagreements
                         // fail closed with JwtMigrationDegraded
// ...after observing enough consistent traffic...
migration.commit(100) // refuses unless all samples were consistent
migration.switchToNew() // new path becomes the default

migration.rollback() // back to legacy at any time, no restart
```

Phases: `legacy` → `dual` → `committed` → `new`.

- In `dual` mode a disagreement (or either path rejecting the token) produces
  an explicit `JwtMigrationDegraded` rather than a half-validated success.
  Provide an `onDegraded` callback to deliberately fall back to the legacy
  result instead of failing closed.
- `commit` refuses unless a configurable number of dual-mode samples were all
  consistent, so the default never moves onto an unvalidated path.
- The legacy authenticator remains callable in every phase via
  `migration.authenticateLegacy(...)`, keeping the old public behavior
  available.
