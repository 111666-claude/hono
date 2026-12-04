/**
 * Unified boundary layer for the edge-runtime adapters
 * (Vercel, Netlify, Service Worker and Lambda@Edge).
 *
 * Platform-specific input is converted into Web Standards exactly once at the
 * adapter boundary:
 *
 * - `buildEdgeUrl` / `platformHeadersToHeaders` / `createPlatformBody` /
 *   `createPlatformRequest` turn a platform event into a standard `Request`.
 * - `terminalizeResponse` turns Hono's `Response` into a platform-neutral
 *   terminal state (status, headers, raw bytes and encoding). The body is read
 *   through a clone so a `Response` shared by several requests is never
 *   consumed by the adapter.
 * - `linkAbortSignal` and the abortable read helpers propagate cancellation to
 *   the request and to the response stream, and always release the stream.
 *
 * The module only uses Web Standards and the `hono` encode utility, so it can
 * be shared by the in-package adapters under `src/adapter/*` and the published
 * workspace packages under `adapters/*` (via `hono/adapter/shared`).
 *
 * @module
 */

import { decodeBase64, encodeBase64 } from '../utils/encode'

/** A single platform header value, as used by CloudFront-style events. */
export interface PlatformHeaderPair {
  key: string
  value: string
}

/** Platform multi-value header map: lower-cased name -> ordered header pairs. */
export type PlatformHeaderMap = Record<string, PlatformHeaderPair[]>

/** The body descriptor carried by a CloudFront/Lambda@Edge request event. */
export interface PlatformBody {
  inputTruncated: boolean
  action: string
  encoding: string
  data: string
}

/**
 * Reconstructs the absolute URL for a platform request from its pieces.
 *
 * The query string is kept exactly as the platform encoded it (percent-encoding
 * is preserved); an empty query string omits the `?` suffix.
 */
export const buildEdgeUrl = (url: {
  host: string | undefined
  uri: string
  querystring?: string
}): string => {
  const { host, uri, querystring } = url
  const urlPath = `https://${host}${uri}`
  return querystring ? `${urlPath}?${querystring}` : urlPath
}

/**
 * Converts platform multi-value request headers into a standard `Headers`.
 *
 * Values are appended one by one so repeated headers (e.g. `X-Forwarded-For`)
 * keep every value instead of being collapsed to the last one.
 */
export const platformHeadersToHeaders = (headers: PlatformHeaderMap | undefined): Headers => {
  const result = new Headers()
  if (!headers) {
    return result
  }
  for (const [name, pairs] of Object.entries(headers)) {
    for (const pair of pairs ?? []) {
      if (pair?.value !== undefined) {
        result.append(name, pair.value)
      }
    }
  }
  return result
}

/**
 * Converts a standard `Headers` object into the platform multi-value header
 * shape. `set-cookie` values are emitted as individual entries; every other
 * header follows the Fetch iteration rules (duplicates combined with `, `).
 */
export const headersToPlatform = (headers: Headers): PlatformHeaderMap => {
  const result: PlatformHeaderMap = {}
  headers.forEach((value, key) => {
    const name = key.toLowerCase()
    ;(result[name] ??= []).push({ key: name, value })
  })
  return result
}

/**
 * Converts a platform request body descriptor into a body acceptable by
 * `Request`. GET/HEAD requests never carry a body; base64 payloads are decoded
 * to bytes; everything else is passed through as text.
 */
export const createPlatformBody = (
  method: string,
  requestBody: PlatformBody | undefined
): string | Uint8Array<ArrayBuffer> | undefined => {
  if (!requestBody || !requestBody.data) {
    return undefined
  }
  if (method === 'GET' || method === 'HEAD') {
    return undefined
  }
  if (requestBody.encoding === 'base64') {
    return decodeBase64(requestBody.data)
  }
  return requestBody.data
}

/**
 * Links a platform cancellation signal to a fresh controller.
 *
 * The controller's signal is the one attached to the reconstructed `Request`,
 * so aborting the platform source propagates into Hono and every stream the
 * application derives from `c.req.raw.signal`. If no source is provided (the
 * platform does not expose cancellation, e.g. Lambda@Edge events), a standalone
 * controller is returned and remains under the adapter's control.
 */
export const linkAbortSignal = (source?: AbortSignal): AbortController => {
  const controller = new AbortController()
  if (!source) {
    return controller
  }
  if (source.aborted) {
    controller.abort(source.reason)
  } else {
    source.addEventListener(
      'abort',
      () => {
        controller.abort(source.reason)
      },
      { once: true }
    )
  }
  return controller
}

export interface PlatformRequestInit {
  url: string
  method: string
  headers: Headers
  body?: string | Uint8Array<ArrayBuffer> | undefined
  /** Platform cancellation source, when the runtime provides one. */
  signal?: AbortSignal
}

export interface BoundPlatformRequest {
  request: Request
  /** Controller backing `request.signal`; abort to cancel the downstream work. */
  controller: AbortController
}

/**
 * Builds the single standard `Request` for a platform event at the boundary.
 * Platform-specific input is converted here and nowhere else.
 */
export const createPlatformRequest = (init: PlatformRequestInit): BoundPlatformRequest => {
  const controller = linkAbortSignal(init.signal)
  const request = new Request(init.url, {
    method: init.method,
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
    signal: controller.signal,
  })
  return { request, controller }
}

/**
 * Determines whether a response content type must be transported as binary
 * (base64) by platforms that only accept text bodies.
 */
export const isBinaryContentType = (contentType: string): boolean => {
  if (/^application\/vnd\.(?:apple\.installer|mozilla\.xul)\+xml\s*(?:;|$)/i.test(contentType)) {
    return true
  }

  return !/^text\/(?:plain|html|css|javascript|csv)|(?:\/|\+)(?:json|xml)\s*(?:;|$)/i.test(
    contentType
  )
}

/** Whether the response body must be base64 encoded for the platform result. */
export const responseRequiresBase64 = (headers: Headers): boolean => {
  const contentEncoding = headers.get('content-encoding')
  return (
    isBinaryContentType(headers.get('content-type') || '') ||
    (!!contentEncoding && !/^identity$/i.test(contentEncoding))
  )
}

const abortError = (signal?: AbortSignal): DOMException =>
  (signal?.reason as DOMException | undefined) ??
  new DOMException('The operation was aborted.', 'AbortError')

/** Best-effort stream cancellation; a locked or closed stream is ignored. */
const cancelBodyQuietly = (
  body: ReadableStream<Uint8Array> | null | undefined,
  reason?: unknown
): void => {
  if (!body) {
    return
  }
  try {
    void body.cancel(reason).catch(() => {
      // The stream may already be closed, locked or errored; cleanup is best effort.
    })
  } catch {
    // cancel() can throw synchronously when the stream is locked.
  }
}

/**
 * Collects a Response body into bytes using a reader we own, so an abort can
 * cancel the reader (and therefore the application stream) instead of being
 * unable to cancel a locked `arrayBuffer()` read.
 */
const readBodyBytes = async (
  res: Response,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> => {
  const body = res.body
  if (!body) {
    return new Uint8Array(new ArrayBuffer(0))
  }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  const onAbort = (): void => {
    cancelBodyQuietly(body, signal?.reason)
    void reader.cancel(signal?.reason).catch(() => {})
  }

  if (signal) {
    if (signal.aborted) {
      await reader.cancel(signal.reason).catch(() => {})
      throw abortError(signal)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (value) {
        chunks.push(value)
        total += value.byteLength
      }
    }
  } catch (err) {
    void reader.cancel(err).catch(() => {})
    throw err
  } finally {
    signal?.removeEventListener('abort', onAbort)
    try {
      reader.releaseLock()
    } catch {
      // The reader may already be released/closed.
    }
  }

  // A cancel triggered by the abort listener can make the pending read settle
  // as `done`; surface the cancellation instead of returning partial bytes.
  if (signal?.aborted) {
    throw abortError(signal)
  }

  const bytes = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/**
 * Reads a `Response` body into bytes without consuming the caller's Response.
 *
 * The read happens on a `clone()`: adapters serialize the body for the
 * platform, but an application may return the same `Response` instance for
 * several requests (e.g. a cached/static response). Reading the clone leaves
 * the shared Response usable for the next request. If cloning is impossible
 * (the body is already disturbed), the original is read directly.
 *
 * When `signal` aborts the read is rejected and the response streams are
 * canceled end-to-end (the clone reader plus the untouched app-owned branch)
 * so no reader/lock or half-open stream is left behind.
 */
export const readResponseBytes = async (
  res: Response,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> => {
  let readTarget: Response = res
  let appResponse: Response | undefined
  let cloned: Response | undefined
  try {
    cloned = res.clone()
    readTarget = cloned
    appResponse = res
  } catch {
    // The body is already disturbed or locked; read the original directly.
    readTarget = res
  }

  try {
    return await readBodyBytes(readTarget, signal)
  } catch (err) {
    // The reader on the read target is canceled inside `readBodyBytes`. When we
    // read a clone, also cancel the app-owned tee branch so the application's
    // underlying stream receives the cancellation too.
    if (appResponse && appResponse !== readTarget && !appResponse.body?.locked) {
      cancelBodyQuietly(appResponse.body, signal?.reason ?? err)
    }
    throw err
  }
}

/**
 * The unified terminal state of an app response, shared by every edge adapter.
 */
export interface ResponseTerminal {
  status: number
  statusText: string
  /** The response headers (duplicate `set-cookie` values preserved). */
  headers: Headers
  /** Raw body bytes, read clone-safely. */
  bytes: Uint8Array<ArrayBuffer>
  /** Whether the platform must transport the body as base64. */
  base64Encoded: boolean
  /** UTF-8 decoding of the bytes; `ignoreBOM` keeps a leading BOM intact. */
  text: string
}

/**
 * Converts Hono's `Response` into the unified terminal state.
 *
 * Platform adapters map this descriptor to their own result shape instead of
 * touching the live `Response` themselves.
 */
export const terminalizeResponse = async (
  res: Response,
  signal?: AbortSignal
): Promise<ResponseTerminal> => {
  const bytes = await readResponseBytes(res, signal)
  return {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    bytes,
    base64Encoded: responseRequiresBase64(res.headers),
    text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes),
  }
}

/** Statuses that must not carry a response body (Fetch null-body statuses). */
const NULL_BODY_STATUSES = new Set([204, 205, 304])

/**
 * Builds a fresh, self-owned `Response` from the terminal state for runtimes
 * that speak the Web `Response` directly (Vercel, Netlify, Service Worker).
 *
 * The returned Response owns its byte body, so each adapter invocation hands
 * the platform an independent terminal response even when the app returned a
 * shared `Response`. Null-body statuses (204/205/304) are reconstructed with
 * `null`, since the Response constructor rejects a body for those statuses.
 */
export const toTerminalResponse = (terminal: ResponseTerminal): Response =>
  new Response(NULL_BODY_STATUSES.has(terminal.status) ? null : terminal.bytes, {
    status: terminal.status,
    statusText: terminal.statusText || undefined,
    headers: terminal.headers,
  })

/** Convenience: terminalize an app response and return a fresh Web Response. */
export const finalizeWebResponse = async (res: Response, signal?: AbortSignal): Promise<Response> =>
  toTerminalResponse(await terminalizeResponse(res, signal))

/**
 * Maps the unified terminal state to a Lambda@Edge `CloudFrontResult`-shaped
 * object. The caller keeps ownership of the platform-specific result type.
 *
 * A `204` response never carries a body (CloudFront answers 502 otherwise).
 */
export const toCloudFrontResult = (
  terminal: ResponseTerminal,
  options: { omitBodyForStatuses?: readonly number[] } = {}
): {
  status: string
  headers: PlatformHeaderMap
  body?: string
  bodyEncoding?: 'text' | 'base64'
} => {
  const headers = headersToPlatform(terminal.headers)
  const omitBody = (options.omitBodyForStatuses ?? [204]).includes(terminal.status)
  if (omitBody) {
    return { status: terminal.status.toString(), headers }
  }

  if (terminal.base64Encoded) {
    return {
      status: terminal.status.toString(),
      headers,
      body: encodeBase64(terminal.bytes.buffer as ArrayBuffer),
      bodyEncoding: 'base64',
    }
  }

  return {
    status: terminal.status.toString(),
    headers,
    body: terminal.text,
  }
}
