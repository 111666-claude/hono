import type { RetryContext, RetryOptions, RetryPolicy } from './types'

/**
 * Signature accepted for the underlying fetch implementation.
 *
 * It is intentionally narrower than the global `fetch` signature so that both
 * the platform `fetch` and `Hono.prototype.request` can be used here.
 */
export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Response | Promise<Response>

/** Methods that are safe to replay because HTTP defines them as idempotent. */
export const IDEMPOTENT_METHODS = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PUT', 'TRACE'])

/** Node.js and undici network error codes that indicate a transport failure. */
const NETWORK_ERROR_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
])

const NETWORK_ERROR_NAMES = new Set([
  'FetchError',
  'HeadersTimeoutError',
  'BodyTimeoutError',
  'NetworkError',
])

const isObjectLike = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * Returns whether `error` is an explicit network/transport failure rather
 * than an `AbortError` or an application error.
 *
 * A retry must never happen for a cancellation, and it must not silently turn
 * an arbitrary application error into extra requests. `fetch` reports a
 * transport failure as a `TypeError` in every supported runtime; Node.js
 * additionally exposes a `code` on its cause.
 */
export const isNetworkError = (error: unknown): boolean => {
  if (!isObjectLike(error)) {
    return false
  }

  const name = (error as { name?: unknown }).name
  if (typeof name === 'string' && name === 'AbortError') {
    return false
  }
  if (error instanceof TypeError) {
    return true
  }
  if (typeof name === 'string' && NETWORK_ERROR_NAMES.has(name)) {
    return true
  }

  const cause = (error as { cause?: unknown }).cause
  if (isObjectLike(cause)) {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string' && NETWORK_ERROR_CODES.has(code)) {
      return true
    }
    const causeName = (cause as { name?: unknown }).name
    if (typeof causeName === 'string' && NETWORK_ERROR_NAMES.has(causeName)) {
      return true
    }
  }

  return false
}

/**
 * Returns whether a request body can be sent again without having been
 * consumed by a previous network attempt.
 *
 * Strings, `FormData`, `URLSearchParams`, `Blob` and buffer-like values are
 * serialized afresh by each `fetch` call. A `ReadableStream` (or any unknown
 * body value) may only be read once and therefore cannot be replayed.
 */
export const isReplayableBody = (body: unknown): boolean => {
  if (body === undefined || body === null) {
    return true
  }
  if (typeof body === 'string') {
    return true
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    return true
  }
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return true
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return true
  }
  if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) {
    return true
  }
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(body)) {
    return true
  }
  return false
}

const createAbortException = (): unknown => {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('This operation was aborted', 'AbortError')
  }
  const error = new Error('This operation was aborted') as Error & { name: string }
  error.name = 'AbortError'
  return error
}

const createAbortError = (signal: AbortSignal): unknown => {
  const reason = signal.reason
  return reason === undefined ? createAbortException() : reason
}

const discardResponseBody = (value: unknown): void => {
  if (!isObjectLike(value)) {
    return
  }
  const body = (value as { body?: unknown }).body
  if (body === null || typeof body !== 'object') {
    return
  }
  const cancel = (body as { cancel?: unknown }).cancel
  if (typeof cancel !== 'function') {
    return
  }
  if (
    typeof (body as { locked?: unknown }).locked === 'boolean' &&
    (body as { locked: boolean }).locked
  ) {
    return
  }
  try {
    const cancelled = cancel.call(body) as Promise<void> | undefined
    if (cancelled && typeof cancelled.catch === 'function') {
      cancelled.catch(() => {})
    }
  } catch {
    // A response body that cannot be cancelled is already unusable; ignore it.
  }
}

/**
 * Combines the logical call's signal with a fresh per-attempt controller.
 *
 * `AbortSignal.any()` keeps the composed signal linked to the caller's signal
 * for the whole lifetime of the response, so cancelling a call also cancels
 * the body stream it was reading. When the runtime lacks `AbortSignal.any`,
 * the caller falls back to {@link linkAbort} for in-flight cancellation.
 */
const combineSignals = (
  signal: AbortSignal,
  controller: AbortController
): AbortSignal | undefined => {
  const AbortSignalWithAny = AbortSignal as unknown as {
    any?: (signals: AbortSignal[]) => AbortSignal
  }
  return typeof AbortSignalWithAny.any === 'function'
    ? AbortSignalWithAny.any([signal, controller.signal])
    : undefined
}

/**
 * Attaches the logical call's cancellation to a single attempt so that the
 * in-flight request is aborted as well.
 */
const linkAbort = (signal: AbortSignal | undefined, controller: AbortController): (() => void) => {
  if (!signal) {
    return () => {}
  }
  if (signal.aborted) {
    controller.abort(signal.reason)
    return () => {}
  }
  const onAbort = () => {
    controller.abort(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return () => signal.removeEventListener('abort', onAbort)
}

/**
 * Waits for an attempt to settle, but rejects immediately when the logical
 * call is cancelled. A response that arrives after cancellation is discarded
 * so that it can neither overwrite the terminated call nor leak its body.
 */
const raceWithAbort = <T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
  if (!signal) {
    return promise
  }
  if (signal.aborted) {
    promise.then(
      (value) => discardResponseBody(value),
      () => {}
    )
    return Promise.reject(createAbortError(signal))
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) {
        return
      }
      settled = true
      signal.removeEventListener('abort', onAbort)
      reject(createAbortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) {
          // The logical call was already aborted; drop the late response.
          discardResponseBody(value)
          return
        }
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (reason) => {
        if (settled) {
          return
        }
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(reason)
      }
    )
  })
}

/** Sleeps between attempts, waking up immediately when the call is cancelled. */
const sleep = (ms: number, signal: AbortSignal | undefined): Promise<void> => {
  if (!(ms > 0)) {
    return signal?.aborted ? Promise.reject(createAbortError(signal)) : Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const activeSignal = signal as AbortSignal
    if (activeSignal.aborted) {
      reject(createAbortError(activeSignal))
      return
    }
    const cleanup = () => activeSignal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(createAbortError(activeSignal))
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    activeSignal.addEventListener('abort', onAbort, { once: true })
  })
}

const normalizeMaxRetries = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0
  }
  return Math.max(0, Math.floor(value))
}

const normalizeDelayValue = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0
  }
  return Math.max(0, value)
}

/** Internal, fully resolved form of a {@link RetryPolicy}. */
export type NormalizedRetryPolicy = {
  /** Maximum number of retries after the initial attempt. */
  maxRetries: number
  /** Whether non-idempotent methods may be retried. */
  retryNonIdempotent: boolean
  /** Method predicate; defaults to {@link IDEMPOTENT_METHODS}. */
  isIdempotent: (method: string) => boolean
  /** Decides whether a failed attempt may be retried. */
  isRetryable: (context: RetryContext) => boolean
  /** Computes the delay before the next retry. */
  delay: (context: RetryContext) => number
}

/**
 * Turns the user-facing retry option into a complete policy.
 *
 * Disabled (`undefined`, `false`, zero or a negative count) returns
 * `undefined`, which keeps the caller on the single-`fetch` fast path.
 */
export const resolveRetryPolicy = (
  retry: RetryPolicy | undefined
): NormalizedRetryPolicy | undefined => {
  if (retry === undefined || retry === false) {
    return undefined
  }

  let options: RetryOptions
  if (retry === true) {
    options = {}
  } else if (typeof retry === 'number') {
    options = { maxRetries: retry }
  } else if (isObjectLike(retry)) {
    options = retry
  } else {
    return undefined
  }

  const maxRetries = normalizeMaxRetries(options.maxRetries ?? options.retries ?? 1)
  if (maxRetries === 0) {
    return undefined
  }

  const baseDelay = typeof options.delay === 'function' ? options.delay : undefined
  const fixedDelay = typeof options.delay === 'number' ? normalizeDelayValue(options.delay) : 0
  const backoff = typeof options.backoff === 'number' && options.backoff > 0 ? options.backoff : 1
  const maxDelay = normalizeDelayValue(options.maxDelay ?? 30_000)
  const retryOn = options.retryOn
  const isIdempotent =
    options.isIdempotent ?? ((method: string) => IDEMPOTENT_METHODS.has(method.toUpperCase()))

  return {
    maxRetries,
    retryNonIdempotent: options.retryNonIdempotent === true,
    isIdempotent,
    isRetryable: (context) => {
      if (!isNetworkError(context.error)) {
        return false
      }
      return retryOn === undefined || retryOn(context)
    },
    delay: (context) => {
      const requested = baseDelay ? normalizeDelayValue(baseDelay(context)) : fixedDelay
      const scaled = requested * Math.pow(backoff, Math.max(0, context.attempt))
      return Math.min(scaled, maxDelay)
    },
  }
}

/**
 * Runs a logical call as a sequence of network attempts.
 *
 * The caller's signal belongs to the logical call: it is forwarded to every
 * attempt through a fresh per-attempt controller, so a retry never inherits
 * an already-aborted attempt signal. Only explicit transport failures are
 * retried, and only for idempotent requests unless the caller opts in.
 */
export const fetchWithRetry = async (
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  policy: NormalizedRetryPolicy
): Promise<Response> => {
  const signal = init.signal ?? undefined
  const method = String(init.method ?? 'GET').toUpperCase()
  const idempotent = policy.isIdempotent(method)

  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) {
      throw createAbortError(signal)
    }

    const controller = new AbortController()
    // Prefer a composed signal: it stays linked to the caller's signal for
    // the lifetime of the response, so reading a response body also stops
    // when the logical call is cancelled. Older runtimes fall back to
    // `linkAbort`, which only covers the in-flight request.
    const attemptSignal = signal ? combineSignals(signal, controller) : undefined
    const unlink = signal && !attemptSignal ? linkAbort(signal, controller) : () => {}
    let response: Response | undefined
    let fulfilled = false
    let error: unknown

    try {
      const pending = Promise.resolve(
        fetchImpl(url, { ...init, signal: attemptSignal ?? controller.signal })
      )
      response = await raceWithAbort(pending, signal)
      fulfilled = true
    } catch (caught) {
      error = caught
    } finally {
      unlink()
    }

    if (signal?.aborted) {
      if (fulfilled) {
        discardResponseBody(response)
      }
      throw createAbortError(signal)
    }
    if (fulfilled) {
      return response as Response
    }

    if (attempt >= policy.maxRetries) {
      throw error
    }
    if (!idempotent && !policy.retryNonIdempotent) {
      throw error
    }

    const context: RetryContext = {
      method,
      url,
      attempt,
      maxRetries: policy.maxRetries,
      error,
    }
    if (!policy.isRetryable(context)) {
      throw error
    }

    await sleep(policy.delay(context), signal)
  }
}
