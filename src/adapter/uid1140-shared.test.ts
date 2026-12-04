import { decodeBase64, encodeBase64 } from '../utils/encode'
import {
  buildEdgeUrl,
  createPlatformBody,
  headersToPlatform,
  isBinaryContentType,
  linkAbortSignal,
  platformHeadersToHeaders,
  readResponseBytes,
  terminalizeResponse,
  toCloudFrontResult,
  finalizeWebResponse,
} from './shared'

describe('edge adapter shared boundary', () => {
  describe('buildEdgeUrl', () => {
    it('reconstructs the URL from host, uri and query string', () => {
      expect(buildEdgeUrl({ host: 'hono.dev', uri: '/test-path', querystring: '' })).toBe(
        'https://hono.dev/test-path'
      )
      expect(
        buildEdgeUrl({
          host: 'hono.dev',
          uri: '/search',
          querystring: 'q=hello%20world&x=1',
        })
      ).toBe('https://hono.dev/search?q=hello%20world&x=1')
      expect(buildEdgeUrl({ host: 'hono.dev', uri: '/a/b', querystring: undefined })).toBe(
        'https://hono.dev/a/b'
      )
    })
  })

  describe('platform header conversion', () => {
    it('appends every request header value instead of collapsing duplicates', () => {
      const headers = platformHeadersToHeaders({
        'x-forwarded-for': [
          { key: 'X-Forwarded-For', value: '10.0.0.1' },
          { key: 'X-Forwarded-For', value: '192.168.1.1' },
        ],
        host: [{ key: 'Host', value: 'hono.dev' }],
      })
      expect(headers.get('x-forwarded-for')).toBe('10.0.0.1, 192.168.1.1')
      expect(headers.get('host')).toBe('hono.dev')
    })

    it('keeps every set-cookie value as a separate platform entry', () => {
      const headers = new Headers()
      headers.append('set-cookie', 'cookie1=value1; Path=/')
      headers.append('set-cookie', 'cookie2=value2; Path=/')
      headers.append('x-custom', 'one')
      headers.append('x-custom', 'two')

      const platform = headersToPlatform(headers)
      expect(platform['set-cookie']).toEqual([
        { key: 'set-cookie', value: 'cookie1=value1; Path=/' },
        { key: 'set-cookie', value: 'cookie2=value2; Path=/' },
      ])
      expect(platform['x-custom']).toEqual([{ key: 'x-custom', value: 'one, two' }])
    })
  })

  describe('createPlatformBody', () => {
    const baseBody = {
      inputTruncated: false,
      action: 'read-only',
      encoding: 'base64',
      data: encodeBase64(new TextEncoder().encode('test').buffer),
    }

    it('omits bodies for GET and HEAD', () => {
      expect(createPlatformBody('GET', baseBody)).toBeUndefined()
      expect(createPlatformBody('HEAD', baseBody)).toBeUndefined()
    })

    it('decodes base64 bodies and passes text through', () => {
      const decoded = createPlatformBody('POST', baseBody)
      expect(decoded).toBeInstanceOf(Uint8Array)
      expect(new TextDecoder().decode(decoded as Uint8Array)).toBe('test')

      expect(createPlatformBody('POST', { ...baseBody, encoding: 'text', data: 'plain' })).toBe(
        'plain'
      )
      expect(createPlatformBody('POST', undefined)).toBeUndefined()
      expect(createPlatformBody('POST', { ...baseBody, data: '' })).toBeUndefined()
    })
  })

  describe('isBinaryContentType', () => {
    it.each([
      ['image/png', true],
      ['font/woff2', true],
      ['application/octet-stream', true],
      ['text/plain', false],
      ['text/html; charset=UTF-8', false],
      ['application/json', false],
      ['application/ld+json', false],
      ['image/svg+xml', false],
      ['APPLICATION/VND.APPLE.INSTALLER+XML', true],
    ])('classifies %s as binary=%s', (contentType, expected) => {
      expect(isBinaryContentType(contentType)).toBe(expected)
    })
  })

  describe('linkAbortSignal', () => {
    it('returns a live controller when no source signal is given', () => {
      const controller = linkAbortSignal()
      expect(controller.signal.aborted).toBe(false)
      controller.abort()
      expect(controller.signal.aborted).toBe(true)
    })

    it('follows an already-aborted source', () => {
      const reason = new Error('gone')
      const source = new AbortController()
      source.abort(reason)
      const controller = linkAbortSignal(source.signal)
      expect(controller.signal.aborted).toBe(true)
      expect(controller.signal.reason).toBe(reason)
    })

    it('propagates a later abort to the linked signal', () => {
      const source = new AbortController()
      const controller = linkAbortSignal(source.signal)
      expect(controller.signal.aborted).toBe(false)
      source.abort(new DOMException('aborted', 'AbortError'))
      expect(controller.signal.aborted).toBe(true)
      expect(controller.signal.reason.name).toBe('AbortError')
    })
  })

  describe('terminalizeResponse', () => {
    it('reads text bytes while preserving a leading UTF-8 BOM', async () => {
      const bomChar = '﻿'
      const res = new Response(`${bomChar}name\r\nexample\r\n`, {
        headers: { 'content-type': 'text/csv; charset=utf-8' },
      })
      const terminal = await terminalizeResponse(res)
      expect(terminal.status).toBe(200)
      expect(terminal.text).toBe(`${bomChar}name\r\nexample\r\n`)
      expect(terminal.base64Encoded).toBe(false)
    })

    it('classifies binary and encoded responses for base64 transport', async () => {
      const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
      const binary = await terminalizeResponse(
        new Response(bytes, { headers: { 'content-type': 'image/png' } })
      )
      expect(binary.base64Encoded).toBe(true)
      expect([...binary.bytes]).toEqual([...bytes])

      const gzipped = new TextEncoder().encode('compressed')
      const encoded = await terminalizeResponse(
        new Response(gzipped, {
          headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' },
        })
      )
      expect(encoded.base64Encoded).toBe(true)
    })

    it('does not consume a Response shared across requests', async () => {
      const shared = new Response('shared-body', {
        headers: { 'content-type': 'text/plain' },
      })
      const first = await terminalizeResponse(shared)
      const second = await terminalizeResponse(shared)
      const third = await finalizeWebResponse(shared)

      expect(first.text).toBe('shared-body')
      expect(second.text).toBe('shared-body')
      expect(await third.text()).toBe('shared-body')
      expect(shared.bodyUsed).toBe(false)
    })

    it('produces independent Responses from the terminal state', async () => {
      const terminal = await terminalizeResponse(
        new Response('one', { headers: { 'x-test': 'yes' } })
      )
      const a = toCloudFrontResult(terminal)
      const b = toCloudFrontResult(terminal)
      expect(a).not.toBe(b)
      expect(a.body).toBe('one')
      expect(b.body).toBe('one')
    })

    it('aborts the read and cancels the response stream on signal abort', async () => {
      let canceled = false
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'))
        },
        pull() {
          // Never closes: simulates a long-lived stream.
        },
        cancel() {
          canceled = true
        },
      })
      const res = new Response(stream)
      const ac = new AbortController()

      const promise = readResponseBytes(res, ac.signal)
      await new Promise((resolve) => setTimeout(resolve, 10))
      ac.abort(new DOMException('client disconnected', 'AbortError'))

      await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => {
        expect(canceled).toBe(true)
      })
    })
  })

  describe('toCloudFrontResult', () => {
    it('omits the body for 204 while keeping headers', async () => {
      const terminal = await terminalizeResponse(
        new Response(null, { status: 204, headers: { 'content-type': 'text/plain' } })
      )
      const result = toCloudFrontResult(terminal)
      expect(result).toEqual({
        status: '204',
        headers: { 'content-type': [{ key: 'content-type', value: 'text/plain' }] },
      })
      expect(Object.hasOwn(result, 'body')).toBe(false)
    })

    it('encodes binary terminal bodies as base64', async () => {
      const bytes = new Uint8Array([1, 2, 3, 250])
      const terminal = await terminalizeResponse(
        new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } })
      )
      const result = toCloudFrontResult(terminal)
      expect(result.status).toBe('200')
      expect(result.bodyEncoding).toBe('base64')
      expect(result.body).toBe(encodeBase64(bytes.buffer))
      expect(decodeBase64(result.body as string)).toEqual(bytes)
    })

    it('keeps text bodies verbatim with a string status', async () => {
      const terminal = await terminalizeResponse(
        new Response('ok', { status: 418, headers: { 'content-type': 'text/plain' } })
      )
      const result = toCloudFrontResult(terminal)
      expect(result).toMatchObject({ status: '418', body: 'ok' })
      expect(result.bodyEncoding).toBeUndefined()
    })
  })
})
