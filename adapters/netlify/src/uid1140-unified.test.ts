import { Hono } from 'hono'
import { handle } from './handler'

describe('@hono/netlify unified edge boundary', () => {
  it('serves a reused Response across repeated invocations and keeps the context env', async () => {
    const shared = new Response('netlify-reused', {
      headers: { 'content-type': 'text/plain' },
    })
    const app = new Hono<{ Bindings: { context: { requestId?: string } } }>()
    app.get('/', () => shared)
    app.get('/ctx', (c) => c.json({ requestId: c.env.context?.requestId }))
    const handler = handle(app)

    for (let i = 0; i < 3; i++) {
      const res = await handler(new Request('http://localhost/'), { requestId: 'ctx-1' })
      expect(await res.text()).toBe('netlify-reused')
    }
    const ctxRes = await handler(new Request('http://localhost/ctx'), {
      requestId: 'ctx-2',
    })
    expect(await ctxRes.json()).toEqual({ requestId: 'ctx-2' })
    expect(shared.bodyUsed).toBe(false)
  })
})
