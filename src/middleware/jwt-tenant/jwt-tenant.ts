/**
 * @module
 * Multi-tenant JWT authentication middleware for Hono.
 *
 * Unlike the single-secret {@link jwt} middleware, this middleware verifies
 * tokens against a rotatable, tenant-bound key table. Each request captures an
 * immutable snapshot of the table, so rotating keys affects only subsequent
 * requests and never changes an authentication already in progress. On success
 * it publishes exactly one frozen identity; on failure it throws an
 * {@link HTTPException} whose `cause` is one of the distinguishable error
 * classes (unknown kid, expired token, tenant mismatch, …).
 *
 * Public routes, the BasicAuth scheme and ordinary Bearer tokens keep behaving
 * the way the existing auth middlewares do.
 */

import type { Context } from '../../context'
import { getCookie, getSignedCookie } from '../../helper/cookie'
import { HTTPException } from '../../http-exception'
import type { MiddlewareHandler } from '../../types'
import type { CookiePrefixOptions } from '../../utils/cookie'
import '../../context'
import { authenticate } from './authenticate'
import type { AuthenticateOptions } from './authenticate'
import type { AuthIdentity } from './identity'
import type { TenantKeyRegistry } from './tenant-keys'

/** Context variable name under which the frozen identity is published. */
export const TENANT_IDENTITY_VAR = 'tenantAuthIdentity' as const
/**
 * The legacy JWT payload variable is also set to the verified claims so code
 * written against `jwtPayload` keeps working.
 */
export const JWT_PAYLOAD_VAR = 'jwtPayload' as const

export type JwtTenantVariables = {
  tenantAuthIdentity: AuthIdentity
  jwtPayload: AuthIdentity['payload']
}

export type JwtTenantOptions = AuthenticateOptions & {
  /** The rotatable tenant key table to verify against. */
  registry: TenantKeyRegistry
  /**
   * Retrieve the token from this cookie when the Authorization header is
   * absent, with the same semantics as the `jwt` middleware.
   */
  cookie?:
    | string
    | { key: string; secret?: string | BufferSource; prefixOptions?: CookiePrefixOptions }
  /** Header to read the credentials from. Defaults to `Authorization`. */
  headerName?: string
  /** Realm used in the `WWW-Authenticate` challenge. Defaults to the request URL. */
  realm?: string
  /**
   * Public paths that skip authentication entirely. A request whose path
   * matches one of these patterns proceeds with no identity published. Match
   * strings support a trailing `/*` wildcard, mirroring Hono route syntax.
   */
  publicPaths?: readonly string[]
  /**
   * When true, requests that use the `Basic` scheme are passed through so a
   * separate BasicAuth middleware can handle them. Defaults to true.
   */
  allowBasicAuth?: boolean
}

const pathMatches = (pathname: string, pattern: string): boolean => {
  if (pattern === pathname) {
    return true
  }
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -2)
    return pathname === prefix || pathname.startsWith(prefix + '/')
  }
  return false
}

const isPublic = (ctx: Context, publicPaths: readonly string[]): boolean =>
  publicPaths.some((pattern) => pathMatches(new URL(ctx.req.url).pathname, pattern))

/**
 * Create the multi-tenant JWT authentication middleware.
 */
export const jwtTenant = (options: JwtTenantOptions): MiddlewareHandler => {
  if (!options || !options.registry) {
    throw new Error('jwt-tenant middleware requires options for "registry"')
  }
  if (!crypto.subtle || !crypto.subtle.importKey) {
    throw new Error('`crypto.subtle.importKey` is undefined. jwt-tenant middleware requires it.')
  }

  const {
    registry,
    cookie,
    headerName = 'Authorization',
    realm,
    publicPaths = [],
    allowBasicAuth = true,
    ...authenticateOptions
  } = options

  return async function jwtTenant(ctx, next) {
    // Public routes never authenticate and never get an identity.
    if (publicPaths.length && isPublic(ctx, publicPaths)) {
      return next()
    }

    const credentials = ctx.req.raw.headers.get(headerName)
    let token: string | undefined

    if (credentials) {
      const parts = credentials.split(/\s+/)
      if (parts.length !== 2) {
        throw invalidCredentials(ctx, realm)
      }
      const scheme = parts[0].toLowerCase()
      if (scheme !== 'bearer') {
        // BasicAuth is delegated to a dedicated middleware; any other scheme
        // (or a malformed structure) is rejected.
        if (scheme === 'basic' && allowBasicAuth) {
          return next()
        }
        throw invalidCredentials(ctx, realm)
      }
      token = parts[1]
    } else if (cookie) {
      token = await readCookie(ctx, cookie)
    }

    if (!token) {
      throw new HTTPException(401, {
        message: 'no authorization included in request',
        res: unauthorizedResponse(
          ctx,
          'invalid_request',
          'no authorization included in request',
          realm
        ),
      })
    }

    // Capture the snapshot once: every check below runs against this exact,
    // immutable view, so a rotation during verification cannot affect it.
    const snapshot = registry.snapshot()

    let identity: AuthIdentity
    try {
      identity = await authenticate(token, snapshot, authenticateOptions)
    } catch (cause) {
      throw new HTTPException(401, {
        message: 'Unauthorized',
        res: unauthorizedResponse(ctx, 'invalid_token', 'token verification failure', realm),
        cause,
      })
    }

    // Publish exactly one immutable identity, plus the legacy payload var.
    ctx.set(TENANT_IDENTITY_VAR, identity)
    ctx.set(JWT_PAYLOAD_VAR, identity.payload)

    await next()
  }
}

const readCookie = async (
  ctx: Context,
  cookie: NonNullable<JwtTenantOptions['cookie']>
): Promise<string | undefined> => {
  const value = await readCookieValue(ctx, cookie)
  return value === false ? undefined : value
}

const readCookieValue = async (
  ctx: Context,
  cookie: NonNullable<JwtTenantOptions['cookie']>
): Promise<string | false | undefined> => {
  if (typeof cookie === 'string') {
    return getCookie(ctx, cookie)
  }
  if (cookie.secret) {
    if (cookie.prefixOptions) {
      return await getSignedCookie(ctx, cookie.secret, cookie.key, cookie.prefixOptions)
    }
    return await getSignedCookie(ctx, cookie.secret, cookie.key)
  }
  if (cookie.prefixOptions) {
    return getCookie(ctx, cookie.key, cookie.prefixOptions)
  }
  return getCookie(ctx, cookie.key)
}

const invalidCredentials = (ctx: Context, realm?: string): HTTPException =>
  new HTTPException(401, {
    message: 'invalid credentials structure',
    res: unauthorizedResponse(ctx, 'invalid_request', 'invalid credentials structure', realm),
  })

const unauthorizedResponse = (
  ctx: Context,
  error: string,
  errDescription: string,
  realm?: string
): Response => {
  const resolvedRealm = (realm ?? ctx.req.url).replace(/[\\"]/g, '\\$&')
  const escapedDescription = errDescription.replace(/[\\"]/g, '\\$&')
  return new Response('Unauthorized', {
    status: 401,
    statusText: 'Unauthorized',
    headers: {
      'WWW-Authenticate': `Bearer realm="${resolvedRealm}",error="${error}",error_description="${escapedDescription}"`,
    },
  })
}
