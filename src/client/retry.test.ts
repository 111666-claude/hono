import { expectTypeOf } from 'vitest'
import { Hono } from '../hono'
import { hc } from './client'
import type { ClientRequestOptions, RetryContext, RetryOptions } from './types'
import { DetailedError, parseResponse } from './utils'

type FetchCall = {
  url: string
  init: RequestInit
  signal: AbortSignal | undefined
}

type FetchMock = {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  calls: FetchCall[]
}

const createFetch = (
  respond: (call: FetchCall, callIndex: number) => Promise<Response> | Response
): FetchMock => {
  const calls: FetchCall[] = []
  const fetchMock = (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      url: String(input),
      init: init ?? {},
      signal: init?.signal ?? undefined,
    }
    calls.push(call)
    return Promise.resolve(respond(call, calls.length - 1))
  }
  return Object.assign(fetchMock, { calls })
}

const networkError = () => new TypeError('Failed to fetch')
const abortError = () => new DOMException('The operation was aborted.', 'AbortError')

const createApp = () =>
  new Hono()
    .get('/get', (c) => c.json({ method: 'GET' as const }))
    .post('/post', (c) => c.json({ method: 'POST' as const }))
    .put('/put', (c) => c.json({ method: 'PUT' as const }))
    .delete('/delete', (c) => c.json({ method: 'DELETE' as const }))
    .patch('/patch', (c) => c.json({ method: 'PATCH' as const }))

type AppType = ReturnType<typeof createApp>

const clientWith = (options: ClientRequestOptions) => hc<AppType>('http://localhost', options)

describe('Retry: compatibility fast path', () => {
  it('Should perform a single fetch and forward the caller signal when retry is not configured', async () => {
    const fetchMock = createFetch(() => new Response('ok'))
    const controller = new AbortController()
    const client = clientWith({ fetch: fetchMock })

    await client.get.$get(undefined, { init: { signal: controller.signal } })

    expect(fetchMock.calls).toHaveLength(1)
    expect(fetchMock.calls[0].signal).toBe(controller.signal)
    expect(fetchMock.calls[0].init.method).toBe('GET')
  })

  it.each([false, 0, { maxRetries: 0 }, undefined])(
    'Should keep the single fetch path for retry=%j',
    async (retry) => {
      const fetchMock = createFetch(() => new Response('ok'))
      const client = clientWith({ fetch: fetchMock, retry: retry as never })

      await client.get.$get()

      expect(fetchMock.calls).toHaveLength(1)
    }
  )

  it('Should not retry an HTTP error response', async () => {
    const fetchMock = createFetch(() => new Response('boom', { status: 500 }))
    const client = clientWith({ fetch: fetchMock, retry: 2 })

    const res = await client.get.$get()

    expect(fetchMock.calls).toHaveLength(1)
    expect(res.status).toBe(500)
    expect(res.ok).toBe(false)
  })

  it('Should not retry an application error', async () => {
    const failure = new Error('application error')
    const fetchMock = createFetch(() => Promise.reject(failure))
    const client = clientWith({ fetch: fetchMock, retry: 2 })

    await expect(client.get.$get()).rejects.toBe(failure)
    expect(fetchMock.calls).toHaveLength(1)
  })

  it('Should not retry an AbortError reported by the fetch implementation', async () => {
    const failure = abortError()
    const fetchMock = createFetch(() => Promise.reject(failure))
    const client = clientWith({ fetch: fetchMock, retry: 2 })

    await expect(client.get.$get()).rejects.toBe(failure)
    expect(fetchMock.calls).toHaveLength(1)
  })
})

describe('Retry: network errors and idempotency', () => {
  it('Should retry an idempotent GET after a network error', async () => {
    const fetchMock = createFetch((_call, index) =>
      index === 0 ? Promise.reject(networkError()) : new Response('ok')
    )
    const client = clientWith({ fetch: fetchMock, retry: 1 })

    const res = await client.get.$get()

    expect(fetchMock.calls).toHaveLength(2)
    expect(res.ok).toBe(true)
  })

  it('Should retry after a timeout-style network error name', async () => {
    const fetchMock = createFetch((_call, index) =>
      index === 0
        ? Promise.reject(
            Object.assign(new Error('headers timeout'), {
              name: 'HeadersTimeoutError',
              cause: { code: 'UND_ERR_HEADERS_TIMEOUT' },
            })
          )
        : new Response('ok')
    )
    const client = clientWith({ fetch: fetchMock, retry: 1 })

    const res = await client.get.$get()

    expect(fetchMock.calls).toHaveLength(2)
    expect(res.ok).toBe(true)
  })

  it('Should retry the idempotent PUT and DELETE methods', async () => {
    const fetchMock = createFetch((_call, index) =>
      index === 0 ? Promise.reject(networkError()) : new Response('ok')
    )
    const client = clientWith({ fetch: fetchMock, retry: 1 })

    const put = await client.put.$put({ json: { value: 1 } })
    expect(put.ok).toBe(true)

    const del = await client.delete.$delete()
    expect(del.ok).toBe(true)
  })

  it.each(['post', 'patch'] as const)(
    'Should not retry the non-idempotent %s method by default',
    async (method) => {
      const fetchMock = createFetch(() => Promise.reject(networkError()))
      const client = clientWith({ fetch: fetchMock, retry: 2 })

      if (method === 'post') {
        await expect(client.post.$post({ json: { value: 1 } })).rejects.toThrow('Failed to fetch')
      } else {
        await expect(client.patch.$patch()).rejects.toThrow('Failed to fetch')
      }
      expect(fetchMock.calls).toHaveLength(1)
    }
  )

  it('Should retry a non-idempotent method when explicitly allowed', async () => {
    const fetchMock = createFetch((_call, index) =>
      index === 0 ? Promise.reject(networkError()) : new Response('ok')
    )
    const client = clientWith({
      fetch: fetchMock,
      retry: { maxRetries: 1, retryNonIdempotent: true },
    })

    const res = await client.post.$post({ json: { value: 1 } })

    expect(fetchMock.calls).toHaveLength(2)
    expect(res.ok).toBe(true)
  })

  it('Should honor a custom idempotency predicate', async () => {
    const fetchMock = createFetch((_call, index) =>
      index === 0 ? Promise.reject(networkError()) : new Response('ok')
    )
    const client = clientWith({
      fetch: fetchMock,
      retry: { maxRetries: 1, isIdempotent: (method) => method === 'PATCH' },
    })

    const res = await client.patch.$patch()

    expect(fetchMock.calls).toHaveLength(2)
    expect(res.ok).toBe(true)
  })

  it('Should retry until the configured count is exhausted and then reject', async () => {
    const fetchMock = createFetch(() => Promise.reject(networkError()))
    const client = clientWith({ fetch: fetchMock, retry: 2 })

    await expect(client.get.$get()).rejects.toThrow('Failed to fetch')
    expect(fetchMock.calls).toHaveLength(3)
  })

  it('Should consult retryOn and let it veto a retry', async () => {
    const fetchMock = createFetch(() => Promise.reject(networkError()))
    const client = clientWith({
      fetch: fetchMock,
      retry: { maxRetries: 1, retryOn: () => false },
    })

    await expect(client.get.$get()).rejects.toThrow('Failed to fetch')
    expect(fetchMock.calls).toHaveLength(1)
  })

  it('Should not let retryOn make a non-network error retryable', async () => {
    const failure = new Error('application error')
    const fetchMock = createFetch(() => Promise.reject(failure))
    const client = clientWith({
      fetch: fetchMock,
      retry: { maxRetries: 1, retryOn: () => true },
    })

    await expect(client.get.$get()).rejects.toBe(failure)
    expect(fetchMock.calls).toHaveLength(1)
  })

  it('Should pass an increasing attempt index and the error to delay', async () => {
    const contexts: RetryContext[] = []
    const fetchMock = createFetch(() => Promise.reject(networkError()))
    const client = clientWith({
      fetch: fetchMock,
      retry: {
        maxRetries: 2,
        delay: (context) => {
          contexts.push(context)
          return 0
        },
      },
    })

    await expect(client.get.$get()).rejects.toThrow('Failed to fetch')

    expect(fetchMock.calls).toHaveLength(3)
    expect(contexts.map((context) => context.attempt)).toEqual([0, 1])
    expect(contexts[0].maxRetries).toBe(2)
    expect(contexts[0].error).toBeInstanceOf(TypeError)
  })
})

describe('Retry: logical call and network attempts', () => {
  it('Should use a fresh signal for every attempt', async () => {
    const controller = new AbortController()
    const fetchMock = createFetch((_call, index) =>
      index === 0 ? Promise.reject(networkError()) : new Response('ok')
    )
    const client = clientWith({ fetch: fetchMock, retry: 1 })

    await client.get.$get(undefined, { init: { signal: controller.signal } })

    expect(fetchMock.calls).toHaveLength(2)
    expect(fetchMock.calls[0].signal).toBeInstanceOf(AbortSignal)
    expect(fetchMock.calls[1].signal).toBeInstanceOf(AbortSignal)
    expect(fetchMock.calls[0].signal).not.toBe(fetchMock.calls[1].signal)
    expect(fetchMock.calls[0].signal).not.toBe(controller.signal)
    // The attempt signal is still tied to the caller's logical signal.
    controller.abort()
    expect(fetchMock.calls[0].signal?.aborted).toBe(true)
    expect(fetchMock.calls[1].signal?.aborted).toBe(true)
  })

  it('Should keep the caller signal relevant for the response body', async () => {
    const controller = new AbortController()
    let attemptSignal: AbortSignal | undefined
    const fetchMock = createFetch((call) => {
      attemptSignal = call.signal
      return new Response('ok')
    })
    const client = clientWith({ fetch: fetchMock, retry: 1 })
    const res = await client.get.$get(undefined, { init: { signal: controller.signal } })

    expect(res.ok).toBe(true)
    expect(attemptSignal).toBeInstanceOf(AbortSignal)
    controller.abort()
    expect(attemptSignal?.aborted).toBe(true)
  })

  it('Should abort the in-flight attempt and stop retrying', async () => {
    const controller = new AbortController()
    const fetchMock = createFetch(() => {
      controller.abort()
      return Promise.reject(networkError())
    })
    const client = clientWith({ fetch: fetchMock, retry: 3 })

    await expect(
      client.get.$get(undefined, { init: { signal: controller.signal } })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock.calls).toHaveLength(1)
  })

  it('Should wake up from the retry delay when the call is cancelled', async () => {
    const controller = new AbortController()
    const fetchMock = createFetch(() => {
      setTimeout(() => controller.abort(), 0)
      return Promise.reject(networkError())
    })
    const client = clientWith({
      fetch: fetchMock,
      retry: { maxRetries: 2, delay: 1000 },
    })

    const startedAt = Date.now()
    await expect(
      client.get.$get(undefined, { init: { signal: controller.signal } })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(Date.now() - startedAt).toBeLessThan(500)
    expect(fetchMock.calls).toHaveLength(1)
  })

  it('Should reject immediately on cancellation even if the fetch response arrives late', async () => {
    let resolveLate: ((response: Response) => void) | undefined
    let cancelled = false
    const lateBody = new ReadableStream({
      cancel() {
        cancelled = true
      },
    })
    const fetchMock = createFetch(
      () =>
        new Promise<Response>((resolve) => {
          resolveLate = resolve
        })
    )
    const controller = new AbortController()
    const client = clientWith({ fetch: fetchMock, retry: 1 })

    let resolved = false
    let rejected = false
    const promise = client.get.$get(undefined, { init: { signal: controller.signal } })
    promise.then(
      () => {
        resolved = true
      },
      () => {
        rejected = true
      }
    )
    // Suppress the rejection until the assertions below await it.
    promise.catch(() => {})

    await Promise.resolve()
    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(rejected).toBe(true)

    // The late response must not resolve the terminated call, and its body
    // must be released rather than left dangling.
    resolveLate!(new Response(lateBody))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(resolved).toBe(false)
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancelled).toBe(true)
  })

  it('Should keep cancellation independent between concurrent calls', async () => {
    const controllerA = new AbortController()
    const controllerB = new AbortController()
    const perCallAttempts = new Map<string, number>()
    const fetchMock = createFetch((call) => {
      const tag = call.url.includes('q=a') ? 'a' : 'b'
      const count = (perCallAttempts.get(tag) ?? 0) + 1
      perCallAttempts.set(tag, count)
      if (tag === 'a') {
        controllerA.abort()
        return Promise.reject(networkError())
      }
      return count > 1 ? new Response('ok') : Promise.reject(networkError())
    })
    const client = clientWith({ fetch: fetchMock, retry: 1 })

    const promiseA = client.get.$get(
      { query: { q: 'a' } },
      { init: { signal: controllerA.signal } }
    )
    // Suppress the rejection until the assertion below awaits it.
    promiseA.catch(() => {})

    // B's initial attempt fails, then its retry succeeds. A's abort must not
    // cancel B's future attempts even though both calls share one client.
    const resB = await client.get.$get(
      { query: { q: 'b' } },
      { init: { signal: controllerB.signal } }
    )

    await expect(promiseA).rejects.toMatchObject({ name: 'AbortError' })
    expect(resB.ok).toBe(true)
    expect(fetchMock.calls.filter((call) => call.url.includes('q=a'))).toHaveLength(1)
    expect(fetchMock.calls.filter((call) => call.url.includes('q=b'))).toHaveLength(2)
  })

  it('Should not leak state after a failed logical call', async () => {
    let shouldFail = true
    const fetchMock = createFetch(() =>
      shouldFail ? Promise.reject(networkError()) : Promise.resolve(new Response('ok'))
    )
    const client = clientWith({ fetch: fetchMock, retry: 2 })

    await expect(client.get.$get({ query: { q: 'first' } })).rejects.toThrow('Failed to fetch')
    expect(fetchMock.calls).toHaveLength(3)
    expect(fetchMock.calls[0].url).toBe('http://localhost/get?q=first')

    shouldFail = false
    const res = await client.get.$get({ query: { q: 'second' } })

    expect(res.ok).toBe(true)
    expect(fetchMock.calls).toHaveLength(4)
    expect(fetchMock.calls[3].url).toBe('http://localhost/get?q=second')
  })
})

describe('Retry: replayable bodies', () => {
  it('Should replay a JSON body on each attempt', async () => {
    const body = JSON.stringify({ value: 42 })
    let attempts = 0
    const seenBodies: string[] = []
    const fetchMock = createFetch(async (call) => {
      attempts += 1
      seenBodies.push(String(call.init.body))
      if (attempts === 1) {
        throw networkError()
      }
      // Consume the body copy the attempt would have sent.
      await new Request(call.url, call.init).text()
      return new Response('ok')
    })
    const client = clientWith({
      fetch: fetchMock,
      retry: { maxRetries: 1, retryNonIdempotent: true },
    })

    const res = await client.post.$post({ json: { value: 42 } })

    expect(res.ok).toBe(true)
    expect(attempts).toBe(2)
    expect(seenBodies).toEqual([body, body])
  })

  it('Should replay a FormData body on each attempt', async () => {
    let attempts = 0
    const values: string[] = []
    const fetchMock = createFetch(async (call) => {
      attempts += 1
      if (attempts === 1) {
        throw networkError()
      }
      const form = await new Request(call.url, call.init).formData()
      values.push(String(form.get('field')))
      return new Response('ok')
    })
    const client = clientWith({
      fetch: fetchMock,
      retry: { maxRetries: 1, retryNonIdempotent: true },
    })

    const res = await client.post.$post({ form: { field: 'value' } })

    expect(res.ok).toBe(true)
    expect(values).toEqual(['value'])
  })

  it('Should not retry a stream body because it can only be consumed once', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('payload'))
        controller.close()
      },
    })
    const fetchMock = createFetch(() => Promise.reject(networkError()))
    const client = clientWith({
      fetch: fetchMock,
      retry: { maxRetries: 2, retryNonIdempotent: true },
    })

    await expect(
      client.post.$post(undefined, { init: { body: stream, duplex: 'half' } as RequestInit })
    ).rejects.toThrow('Failed to fetch')

    expect(fetchMock.calls).toHaveLength(1)
  })
})

describe('Retry: parseResponse and error categories', () => {
  it('Should expose the successful response after a retry to parseResponse', async () => {
    const fetchMock = createFetch((_call, index) =>
      index === 0
        ? Promise.reject(networkError())
        : new Response(JSON.stringify({ ok: true }), {
            headers: { 'content-type': 'application/json' },
          })
    )
    const client = clientWith({ fetch: fetchMock, retry: 1 })

    const data = await parseResponse(client.get.$get())

    expect(data).toEqual({ ok: true })
  })

  it('Should still throw DetailedError for a non-ok response', async () => {
    const fetchMock = createFetch(
      () => new Response('missing', { status: 404, statusText: 'Not Found' })
    )
    const client = clientWith({ fetch: fetchMock, retry: 2 })

    const error = await parseResponse(client.get.$get()).catch((e) => e)

    expect(error).toBeInstanceOf(DetailedError)
    expect(error.statusCode).toBe(404)
    expect(fetchMock.calls).toHaveLength(1)
  })

  it('Should keep the type surface of the client response unchanged', async () => {
    const fetchMock = createFetch(() => new Response('{}'))
    const client = clientWith({ fetch: fetchMock, retry: 1 })

    const res = await client.get.$get()

    expectTypeOf(res.json()).toEqualTypeOf<Promise<{ method: 'GET' }>>()
  })
})

describe('Retry: option typing', () => {
  it('Should accept the documented option shapes', () => {
    const context: RetryContext = {
      method: 'GET',
      url: 'http://localhost/get',
      attempt: 0,
      maxRetries: 1,
      error: networkError(),
    }
    const options: RetryOptions = {
      maxRetries: 2,
      delay: (ctx) => (ctx.attempt === 0 ? 0 : 100),
      retryOn: (ctx) => ctx.maxRetries > ctx.attempt,
    }
    const fetchMock = createFetch(() => new Response('ok'))

    clientWith({ fetch: fetchMock, retry: true })
    clientWith({ fetch: fetchMock, retry: 3 })
    clientWith({ fetch: fetchMock, retry: options })

    expect(context.url).toBe('http://localhost/get')
  })
})
