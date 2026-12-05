/**
 * @module
 * Multi-tenant JWT authentication middleware for Hono.
 */

import type { JwtTenantVariables } from './jwt-tenant'

export type { JwtTenantVariables, JwtTenantOptions } from './jwt-tenant'
export { jwtTenant, TENANT_IDENTITY_VAR, JWT_PAYLOAD_VAR } from './jwt-tenant'
export { authenticate } from './authenticate'
export type { AuthenticateOptions } from './authenticate'
export { TenantKeyRegistry, KeyTableSnapshot } from './tenant-keys'
export type { TenantKeyEntry } from './tenant-keys'
export type { AuthIdentity } from './identity'
export { TenantAuthMigration } from './migration'
export type {
  LegacyAuthenticator,
  MigrationOptions,
  MigrationPhase,
  TenantAuthenticator,
} from './migration'
export {
  JwtUnknownKid,
  JwtTenantTokenExpired,
  JwtTenantMismatch,
  JwtMigrationDegraded,
} from './errors'

import type {} from '../..'

declare module '../..' {
  interface ContextVariableMap extends JwtTenantVariables {}
}
