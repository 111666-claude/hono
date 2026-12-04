import { Hono } from 'hono'
import { handle } from './handler'

describe('@hono/vercel unified edge boundary', () => {
  it('serves a reused Response across repeated invocations', async () => {
    const shared = new Response('vercel-reused', {
      headers: { 'content-type': 'text/plain', 'x-shared': '1' },
    })
    const app = new Hono()
    app.get('/', () => shared)
    const handler = handle(app)

    for (let i = 0; i < 3; i++) {
      const res = await handler(new Request('http://localhost/'))
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('vercel-reused')
      expect(res.headers.get('x-shared')).toBe('1')
    }
    expect(shared.bodyUsed).toBe(false)
  })

  it('still throws synchronously when a custom onError rethrows', () => {
    const app = new Hono()
    app.onError((e) => {
      throw e
    })
    app.get('/error', () => {
      throw new Error('Custom Error')
    })
    const handler = handle(app)
    expect(() => handler(new Request('http://localhost/error'))).toThrowError('Custom Error')
  })
})
