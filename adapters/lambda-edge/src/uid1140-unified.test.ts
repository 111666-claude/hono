import { Hono } from 'hono'
import { encodeBase64 } from 'hono/utils/encode'
import { handle } from './handler'
import type { CloudFrontEdgeEvent } from './handler'

const event = (uri: string): CloudFrontEdgeEvent =>
  ({
    Records: [
      {
        cf: {
          config: {
            distributionDomainName: 'd111111abcdef8.cloudfront.net',
            distributionId: 'EDFDVBD6EXAMPLE',
            eventType: 'viewer-request',
            requestId: 'req-id',
          },
          request: {
            clientIp: '1.2.3.4',
            method: 'GET',
            querystring: '',
            uri,
            headers: {
              host: [{ key: 'Host', value: 'hono.dev' }],
            },
          },
        },
      },
    ],
  }) as CloudFrontEdgeEvent

describe('@hono/lambda-edge unified edge boundary', () => {
  it('serializes a reused Response for every invocation', async () => {
    const shared = new Response('edge-reused', {
      headers: { 'content-type': 'text/plain' },
    })
    const app = new Hono()
    app.get('/reuse', () => shared)
    const handler = handle(app)

    for (let i = 0; i < 3; i++) {
      const result = (await handler(event('/reuse'))) as { status: string; body?: string }
      expect(result.status).toBe('200')
      expect(result.body).toBe('edge-reused')
    }
    expect(shared.bodyUsed).toBe(false)
  })

  it('preserves binary bodies and multi-value set-cookie headers', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02])
    const app = new Hono()
    app.get('/binary', () => new Response(png, { headers: { 'content-type': 'image/png' } }))
    app.get(
      '/cookies',
      () =>
        new Response('ok', {
          headers: [
            ['set-cookie', 'a=1; Path=/'],
            ['set-cookie', 'b=2; Path=/'],
          ],
        })
    )
    const handler = handle(app)

    const binary = (await handler(event('/binary'))) as {
      status: string
      body?: string
      bodyEncoding?: string
    }
    expect(binary.status).toBe('200')
    expect(binary.bodyEncoding).toBe('base64')
    expect(binary.body).toBe(encodeBase64(png.buffer as ArrayBuffer))

    const cookies = (await handler(event('/cookies'))) as {
      headers: Record<string, { key: string; value: string }[]>
    }
    expect(cookies.headers['set-cookie']).toHaveLength(2)
  })

  it('keeps a platform-recognizable status for app errors and recovers afterwards', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let calls = 0
    const app = new Hono()
    app.get('/flaky', (c) => {
      calls++
      if (calls === 1) {
        throw new Error('first fails')
      }
      return c.text('recovered')
    })
    const handler = handle(app)

    const first = (await handler(event('/flaky'))) as { status: string }
    expect(first.status).toBe('500')
    const second = (await handler(event('/flaky'))) as { status: string; body?: string }
    expect(second.status).toBe('200')
    expect(second.body).toBe('recovered')
    vi.restoreAllMocks()
  })
})
