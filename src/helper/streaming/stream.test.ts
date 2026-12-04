import { stream } from '.'
import { Context } from '../../context'
import type { StreamingApi } from '../../utils/stream'

describe('Basic Streaming Helper', () => {
  const req = new Request('http://localhost/')
  let c: Context
  beforeEach(() => {
    c = new Context(req)
  })

  it('Check stream Response', async () => {
    const res = stream(c, async (stream) => {
      for (let i = 0; i < 3; i++) {
        await stream.write(new Uint8Array([i]))
        await stream.sleep(1)
      }
    })
    if (!res.body) {
      throw new Error('Body is null')
    }
    const reader = res.body.getReader()
    for (let i = 0; i < 3; i++) {
      const { value } = await reader.read()
      expect(value).toEqual(new Uint8Array([i]))
    }
  })

  it('Check stream Response if aborted by client', async () => {
    let aborted = false
    const res = stream(c, async (stream) => {
      stream.onAbort(() => {
        aborted = true
      })
      for (let i = 0; i < 3; i++) {
        await stream.write(new Uint8Array([i]))
        await stream.sleep(1)
      }
    })
    if (!res.body) {
      throw new Error('Body is null')
    }
    const reader = res.body.getReader()
    const { value } = await reader.read()
    expect(value).toEqual(new Uint8Array([0]))
    reader.cancel()
    expect(aborted).toBeTruthy()
  })

  it('Check stream Response if aborted by abort signal', async () => {
    // Emulate an old version of Bun (version 1.1.0) for this specific test case
    // @ts-expect-error Bun is not typed
    global.Bun = {
      version: '1.1.0',
    }
    const ac = new AbortController()
    const req = new Request('http://localhost/', { signal: ac.signal })
    const c = new Context(req)

    let aborted = false
    const res = stream(c, async (stream) => {
      stream.onAbort(() => {
        aborted = true
      })
      for (let i = 0; i < 3; i++) {
        await stream.write(new Uint8Array([i]))
        await stream.sleep(1)
      }
    })
    if (!res.body) {
      throw new Error('Body is null')
    }
    const reader = res.body.getReader()
    const { value } = await reader.read()
    expect(value).toEqual(new Uint8Array([0]))
    ac.abort()
    expect(aborted).toBeTruthy()
    // @ts-expect-error Bun is not typed
    delete global.Bun
  })

  it('Check stream Response if pipe is aborted by abort signal', async () => {
    // Emulate an old version of Bun (version 1.1.0) for this specific test case
    // @ts-expect-error Bun is not typed
    global.Bun = {
      version: '1.1.0',
    }
    const ac = new AbortController()
    const req = new Request('http://localhost/', { signal: ac.signal })
    const c = new Context(req)

    let aborted = false
    const res = stream(c, async (stream) => {
      stream.onAbort(() => {
        aborted = true
      })
      await stream.pipe(new ReadableStream())
    })
    if (!res.body) {
      throw new Error('Body is null')
    }
    const reader = res.body.getReader()
    const pReading = reader.read()
    ac.abort()
    await pReading
    expect(aborted).toBeTruthy()
    // @ts-expect-error Bun is not typed
    delete global.Bun
  })

  it('Check stream Response if error occurred', async () => {
    const onError = vi.fn()
    const res = stream(
      c,
      async () => {
        throw new Error('error')
      },
      onError
    )
    if (!res.body) {
      throw new Error('Body is null')
    }
    const reader = res.body.getReader()
    const { value } = await reader.read()
    expect(value).toBeUndefined()
    expect(onError).toBeCalledTimes(1)
    expect(onError).toBeCalledWith(new Error('error'), expect.anything()) // 2nd argument is StreamingApi instance
  })

  it('Check stream Response if error occurred with a sync onError', async () => {
    const res = stream(
      c,
      async () => {
        throw new Error('error')
      },
      (e, stream) => {
        stream.write(`caught: ${e.message}`)
      }
    )
    if (!res.body) {
      throw new Error('Body is null')
    }
    const { value } = await res.body.getReader().read()
    expect(new TextDecoder().decode(value)).toBe('caught: error')
  })

  it('settles with an observable success result', async () => {
    let api: StreamingApi | undefined
    const res = stream(c, async (s) => {
      api = s
      await s.write('ok')
    })
    const reader = res.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('ok')
    expect(await reader.read()).toMatchObject({ done: true })
    expect(await api!.settled).toEqual({ state: 'success' })
  })

  it('settles with an observable failure result including the reason', async () => {
    let api: StreamingApi | undefined
    const error = new Error('boom')
    stream(
      c,
      async (s) => {
        api = s
        throw error
      },
      () => {}
    )
    expect(await api!.settled).toEqual({ state: 'failure', reason: error })
  })

  it('settles with an observable canceled result on client disconnect', async () => {
    let api: StreamingApi | undefined
    const res = stream(c, async (s) => {
      api = s
      for (;;) {
        await s.write('tick')
        await s.sleep(10_000)
      }
    })
    const reader = res.body!.getReader()
    await reader.read()
    await reader.cancel()
    expect(await api!.settled).toEqual({ state: 'canceled' })
  })

  it('stops the producing loop and releases the heartbeat after a disconnect', async () => {
    vi.useFakeTimers()
    try {
      let api: StreamingApi | undefined
      let iterations = 0
      const res = stream(c, async (s) => {
        api = s
        s.heartbeat(100, () => {
          s.write(': ping\n\n').catch(() => {})
        })
        for (let i = 0; i < 100; i++) {
          iterations++
          await s.write(`event ${i}`)
        }
      })
      const reader = res.body!.getReader()
      await reader.read()
      await vi.advanceTimersByTimeAsync(250)
      const before = iterations
      reader.cancel()
      await vi.advanceTimersByTimeAsync(500)
      // The loop stops advancing once disconnected.
      expect(iterations).toBe(before)
      expect(await api!.settled).toEqual({ state: 'canceled' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not accumulate abort listeners across repeated requests', async () => {
    const controller = new AbortController()
    const req = new Request('http://localhost/', { signal: controller.signal })
    const localCtx = new Context(req)
    // The Request wraps the controller signal in its own signal; spy on the
    // signal the stream actually binds to.
    const spy = vi.spyOn(localCtx.req.raw.signal, 'removeEventListener')

    for (let i = 0; i < 3; i++) {
      const res = stream(localCtx, async (s) => {
        await s.write('x')
      })
      // Drain to completion so the callback finishes and the stream closes.
      const reader = res.body!.getReader()
      for (;;) {
        const { done } = await reader.read()
        if (done) {
          break
        }
      }
    }
    // Each request removes its own listener on close.
    expect(spy).toHaveBeenCalledTimes(3)
  })

  it('removes the abort listener when the client cancels', async () => {
    const req = new Request('http://localhost/')
    const localCtx = new Context(req)
    const spy = vi.spyOn(localCtx.req.raw.signal, 'removeEventListener')
    const res = stream(localCtx, async (s) => {
      for (;;) {
        await s.write('tick')
        await s.sleep(10_000)
      }
    })
    const reader = res.body!.getReader()
    await reader.read()
    await reader.cancel()
    expect(spy).toHaveBeenCalledOnce()
  })
})
