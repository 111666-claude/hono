import { Hono } from '../hono'
import { HTTPException } from '../http-exception'
import { encodeBase64 } from '../utils/encode'
import { handle as handleLambdaEdge } from './lambda-edge/handler'
import type { CloudFrontEdgeEvent } from './lambda-edge/handler'
import { handle as handleNetlify } from './netlify/handler'
import { handle as handleSW } from './service-worker/handler'
import type { FetchEvent } from './service-worker/types'
import { handle as handleVercel } from './vercel/handler'

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

const makeCloudFrontEvent = (
  uri = '/',
  extra: {
    querystring?: string
    headers?: CloudFrontEdgeEvent['Records'][number]['cf']['request']['headers']
    method?: string
    body?: CloudFrontEdgeEvent['Records'][number]['cf']['request']['body']
    domain?: string
  } = {}
): CloudFrontEdgeEvent => ({
  Records: [
    {
      cf: {
        config: {
          distributionDomainName: extra.domain ?? 'd111111abcdef8.cloudfront.net',
          distributionId: 'EDFDVBD6EXAMPLE',
          eventType: 'viewer-request',
          requestId: '4TyzHTaYWb1GX1qTfsHhEqV6HUDd_BzoBZnwfnvQc_1oF26ClkoUSEQ==',
        },
        request: {
          clientIp: '1.2.3.4',
          method: extra.method ?? 'GET',
          querystring: extra.querystring ?? '',
          uri,
          headers:
            extra.headers ??
            ({
              host: [{ key: 'Host', value: 'hono.dev' }],
              accept: [{ key: 'accept', value: '*/*' }],
            } as CloudFrontEdgeEvent['Records'][number]['cf']['request']['headers']),
          ...(extra.body ? { body: extra.body } : {}),
        },
      },
    },
  ],
})

/** Invokes a Service Worker handler and returns the Response passed to respondWith. */
const invokeServiceWorker = (
  handler: ReturnType<typeof handleSW>,
  request: Request
): Promise<Response> =>
  new Promise<Response>((resolve, reject) => {
    const evt = {
      request,
      respondWith: (response: Response | PromiseLike<Response>) => {
        Promise.resolve(response).then(resolve, reject)
      },
    } as unknown as FetchEvent
    handler(evt)
  })

const captureServiceWorker = (
  handler: ReturnType<typeof handleSW>,
  request: Request
): { responsePromise: Promise<Response>; respondWithArg: () => unknown } => {
  let captured: unknown
  const responsePromise = new Promise<Response>((resolve, reject) => {
    const evt = {
      request,
      respondWith: (response: Response | PromiseLike<Response>) => {
        captured = response
        Promise.resolve(response).then(resolve, reject)
      },
    } as unknown as FetchEvent
    handler(evt)
  })
  return { responsePromise, respondWithArg: () => captured }
}

describe('unified edge adapters: reused Response', () => {
  it.each([
    ['vercel', (app: Hono) => handleVercel(app)],
    ['netlify', (app: Hono) => handleNetlify(app)],
  ] as const)(
    '$name serves a shared Response across repeated requests',
    async (_name, makeHandler) => {
      const shared = new Response('shared-body', {
        headers: { 'content-type': 'text/plain', 'x-reuse': 'yes' },
      })
      const app = new Hono()
      app.get('/reuse', () => shared)
      const handler = makeHandler(app)

      for (let i = 0; i < 3; i++) {
        const req = new Request('http://localhost/reuse')
        const res =
          _name === 'netlify'
            ? await (handler as (r: Request, c?: unknown) => Promise<Response>)(req, {})
            : await (handler as (r: Request) => Promise<Response>)(req)
        expect(res.status).toBe(200)
        expect(await res.text()).toBe('shared-body')
        expect(res.headers.get('x-reuse')).toBe('yes')
      }
      // The app-owned Response must remain usable after every conversion.
      expect(shared.bodyUsed).toBe(false)
    }
  )

  it('service-worker serves a shared Response across repeated events', async () => {
    const shared = new Response('sw-shared', { headers: { 'x-reuse': 'sw' } })
    const app = new Hono()
    app.get('/reuse', () => shared)
    const handler = handleSW(app)

    for (let i = 0; i < 3; i++) {
      const res = await invokeServiceWorker(handler, new Request('http://localhost/reuse'))
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('sw-shared')
    }
    expect(shared.bodyUsed).toBe(false)
  })

  it('lambda-edge serializes a shared Response for every invocation', async () => {
    const shared = new Response('edge-shared', {
      headers: { 'content-type': 'text/plain' },
    })
    const app = new Hono()
    app.get('/reuse', () => shared)
    const handler = handleLambdaEdge(app)

    for (let i = 0; i < 3; i++) {
      const result = (await handler(makeCloudFrontEvent('/reuse'))) as {
        status: string
        body?: string
      }
      expect(result.status).toBe('200')
      expect(result.body).toBe('edge-shared')
    }
    expect(shared.bodyUsed).toBe(false)
  })
})

describe('unified edge adapters: headers and binary bodies', () => {
  const buildApp = (): Hono => {
    const app = new Hono()
    app.get(
      '/cookies',
      () =>
        new Response('hdr-body', {
          headers: [
            ['content-type', 'text/plain'],
            ['set-cookie', 'cookie1=value1; Path=/'],
            ['set-cookie', 'cookie2=value2; Path=/'],
            ['x-dup', 'one'],
            ['x-dup', 'two'],
          ],
        })
    )
    app.get('/binary', () => new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } }))
    return app
  }

  it('web adapters preserve duplicate set-cookie headers and binary bytes', async () => {
    const app = buildApp()

    const webHandlers: Array<(req: Request, context?: unknown) => Promise<Response>> = [
      (req) => Promise.resolve(handleVercel(app)(req)),
      (req, context) => Promise.resolve(handleNetlify(app)(req, context)),
    ]
    for (const handler of webHandlers) {
      const cookieRes = await handler(new Request('http://localhost/cookies'))
      expect(cookieRes.headers.getSetCookie()).toEqual([
        'cookie1=value1; Path=/',
        'cookie2=value2; Path=/',
      ])

      const binaryRes = await handler(new Request('http://localhost/binary'))
      const bytes = new Uint8Array(await binaryRes.arrayBuffer())
      expect([...bytes]).toEqual([...PNG_BYTES])
    }

    const sw = handleSW(app)
    const cookieRes = await invokeServiceWorker(sw, new Request('http://localhost/cookies'))
    expect(cookieRes.headers.getSetCookie()).toEqual([
      'cookie1=value1; Path=/',
      'cookie2=value2; Path=/',
    ])
    const binaryRes = await invokeServiceWorker(sw, new Request('http://localhost/binary'))
    expect([...new Uint8Array(await binaryRes.arrayBuffer())]).toEqual([...PNG_BYTES])
  })

  it('lambda-edge keeps multi-value headers and base64 binary bodies', async () => {
    const handler = handleLambdaEdge(buildApp())

    const cookies = (await handler(makeCloudFrontEvent('/cookies'))) as {
      headers: Record<string, { key: string; value: string }[]>
    }
    expect(cookies.headers['set-cookie']).toEqual([
      { key: 'set-cookie', value: 'cookie1=value1; Path=/' },
      { key: 'set-cookie', value: 'cookie2=value2; Path=/' },
    ])
    expect(cookies.headers['x-dup']).toEqual([{ key: 'x-dup', value: 'one, two' }])

    const binary = (await handler(makeCloudFrontEvent('/binary'))) as {
      status: string
      body?: string
      bodyEncoding?: string
    }
    expect(binary.status).toBe('200')
    expect(binary.bodyEncoding).toBe('base64')
    expect(binary.body).toBe(encodeBase64(PNG_BYTES.buffer as ArrayBuffer))
  })

  it('rebuilds the Lambda@Edge URL with the encoded query and host', async () => {
    const app = new Hono()
    app.get('/search', (c) => c.text(c.req.url))
    const handler = handleLambdaEdge(app)

    const result = (await handler(
      makeCloudFrontEvent('/search', { querystring: 'q=hello%20world&page=2' })
    )) as { body?: string }
    expect(result.body).toBe('https://hono.dev/search?q=hello%20world&page=2')
  })
})

describe('unified edge adapters: cancellation propagation', () => {
  const buildStreamingApp = (tracker: {
    appSignalAborted: boolean
    streamCanceled: boolean
  }): Hono => {
    const app = new Hono()
    app.get('/stream', (c) => {
      c.req.raw.signal.addEventListener('abort', () => {
        tracker.appSignalAborted = true
      })
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('chunk-0'))
        },
        pull() {
          // Keep the stream open until cancellation.
        },
        cancel() {
          tracker.streamCanceled = true
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/plain' } })
    })
    return app
  }

  it('propagates abort to the app signal and the response stream (vercel)', async () => {
    const tracker = { appSignalAborted: false, streamCanceled: false }
    const handler = handleVercel(buildStreamingApp(tracker))
    const ac = new AbortController()
    const promise = Promise.resolve(
      handler(new Request('http://localhost/stream', { signal: ac.signal }))
    )
    promise.catch(() => {})

    await new Promise((resolve) => setTimeout(resolve, 20))
    ac.abort(new DOMException('client gone', 'AbortError'))

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(tracker.appSignalAborted).toBe(true))
    await vi.waitFor(() => expect(tracker.streamCanceled).toBe(true))
  })

  it('propagates abort to the app signal and the response stream (netlify)', async () => {
    const tracker = { appSignalAborted: false, streamCanceled: false }
    const handler = handleNetlify(buildStreamingApp(tracker))
    const ac = new AbortController()
    const promise = Promise.resolve(
      handler(new Request('http://localhost/stream', { signal: ac.signal }), {})
    )
    promise.catch(() => {})

    await new Promise((resolve) => setTimeout(resolve, 20))
    ac.abort(new DOMException('client gone', 'AbortError'))

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(tracker.appSignalAborted).toBe(true))
    await vi.waitFor(() => expect(tracker.streamCanceled).toBe(true))
  })

  it('propagates abort through the Service Worker respondWith promise and stream', async () => {
    const tracker = { appSignalAborted: false, streamCanceled: false }
    const handler = handleSW(buildStreamingApp(tracker))
    const ac = new AbortController()
    const { responsePromise } = captureServiceWorker(
      handler,
      new Request('http://localhost/stream', { signal: ac.signal })
    )
    responsePromise.catch(() => {})

    await new Promise((resolve) => setTimeout(resolve, 20))
    ac.abort(new DOMException('client gone', 'AbortError'))

    await expect(responsePromise).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(tracker.appSignalAborted).toBe(true))
    await vi.waitFor(() => expect(tracker.streamCanceled).toBe(true))
  })
})

describe('unified edge adapters: null-body statuses', () => {
  it('keeps 204 responses bodyless and status-recognizable on every adapter', async () => {
    const app = new Hono()
    app.get('/no-content', (c) => c.body(null, 204, { 'content-type': 'text/plain' }))

    const vercelRes = await handleVercel(app)(new Request('http://localhost/no-content'))
    expect(vercelRes.status).toBe(204)
    expect(vercelRes.body).toBeNull()

    const netlifyRes = await handleNetlify(app)(new Request('http://localhost/no-content'), {})
    expect(netlifyRes.status).toBe(204)
    expect(netlifyRes.body).toBeNull()

    const swRes = await invokeServiceWorker(
      handleSW(app),
      new Request('http://localhost/no-content')
    )
    expect(swRes.status).toBe(204)
    expect(swRes.body).toBeNull()

    const edgeRes = (await handleLambdaEdge(app)(makeCloudFrontEvent('/no-content'))) as {
      status: string
      body?: string
    }
    expect(edgeRes.status).toBe('204')
    expect(Object.hasOwn(edgeRes, 'body')).toBe(false)
  })
})

describe('unified edge adapters: error status and recovery', () => {
  it('preserves platform-recognizable status for HTTPException and thrown errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = new Hono()
    app.get('/teapot', () => {
      throw new HTTPException(418, { message: 'teapot' })
    })
    app.get('/boom', () => {
      throw new Error('boom')
    })

    const vercel = handleVercel(app)
    const teapot = await vercel(new Request('http://localhost/teapot'))
    expect(teapot.status).toBe(418)
    const boom = await vercel(new Request('http://localhost/boom'))
    expect(boom.status).toBe(500)

    const edge = handleLambdaEdge(app)
    const edgeTeapot = (await edge(makeCloudFrontEvent('/teapot'))) as { status: string }
    expect(edgeTeapot.status).toBe('418')
    const edgeBoom = (await edge(makeCloudFrontEvent('/boom'))) as { status: string }
    expect(edgeBoom.status).toBe('500')

    vi.restoreAllMocks()
  })

  it('continues serving later requests after a failed request (lambda-edge)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let calls = 0
    const app = new Hono()
    app.get('/flaky', (c) => {
      calls++
      if (calls === 1) {
        throw new Error('first request fails')
      }
      return c.text('recovered')
    })
    const handler = handleLambdaEdge(app)

    const first = (await handler(makeCloudFrontEvent('/flaky'))) as { status: string }
    expect(first.status).toBe('500')

    const second = (await handler(makeCloudFrontEvent('/flaky'))) as {
      status: string
      body?: string
    }
    expect(second.status).toBe('200')
    expect(second.body).toBe('recovered')
    vi.restoreAllMocks()
  })

  it('continues serving later requests after a failed request (vercel)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let calls = 0
    const app = new Hono()
    app.get('/flaky', (c) => {
      calls++
      if (calls === 1) {
        throw new Error('first request fails')
      }
      return c.text('recovered')
    })
    const handler = handleVercel(app)

    const first = await handler(new Request('http://localhost/flaky'))
    expect(first.status).toBe(500)
    const second = await handler(new Request('http://localhost/flaky'))
    expect(second.status).toBe(200)
    expect(await second.text()).toBe('recovered')
    vi.restoreAllMocks()
  })

  it('handles concurrent duplicate invocations without shared state corruption', async () => {
    const app = new Hono()
    app.get('/', (c) => c.json({ ok: true }))
    const edge = handleLambdaEdge(app)
    const event = makeCloudFrontEvent('/')
    const results = await Promise.all([edge(event), edge(event), edge(event)])
    for (const result of results) {
      const r = result as { status: string; body?: string }
      expect(r.status).toBe('200')
      expect(JSON.parse(r.body ?? '{}')).toEqual({ ok: true })
    }
  })

  it('netlify exposes the platform context as c.env.context', async () => {
    const app = new Hono<{ Bindings: { context: { requestId?: string } } }>()
    app.get('/', (c) => c.json({ requestId: c.env.context?.requestId }))
    const handler = handleNetlify(app)
    const res = await handler(new Request('http://localhost/'), { requestId: 'ctx-123' })
    expect(await res.json()).toEqual({ requestId: 'ctx-123' })
  })
})
