import { Hono } from 'hono'
import { handle } from './handler'
import type { FetchEvent } from './types'

const invoke = (handler: ReturnType<typeof handle>, request: Request): Promise<Response> =>
  new Promise<Response>((resolve, reject) => {
    const evt = {
      request,
      respondWith: (response: Response | PromiseLike<Response>) => {
        Promise.resolve(response).then(resolve, reject)
      },
    } as unknown as FetchEvent
    handler(evt)
  })

describe('@hono/service-worker unified edge boundary', () => {
  it('serves a reused Response across repeated fetch events', async () => {
    const shared = new Response('sw-reused', { headers: { 'x-reuse': 'sw' } })
    const app = new Hono()
    app.get('/', () => shared)
    const handler = handle(app)

    for (let i = 0; i < 3; i++) {
      const res = await invoke(handler, new Request('http://localhost/'))
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('sw-reused')
      expect(res.headers.get('x-reuse')).toBe('sw')
    }
    expect(shared.bodyUsed).toBe(false)
  })

  it('returns a platform-recognizable 500 when the app throws and no fallback applies', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = new Hono()
    app.get('/', () => {
      throw new Error('sw boom')
    })
    const handler = handle(app, { fetch: undefined })
    const res = await invoke(handler, new Request('http://localhost/'))
    expect(res.status).toBe(500)
    vi.restoreAllMocks()
  })
})
