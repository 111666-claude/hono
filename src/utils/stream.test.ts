import { StreamingApi } from './stream'

describe('StreamingApi', () => {
  it('write(string)', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const reader = api.responseReadable.getReader()
    api.write('foo')
    expect((await reader.read()).value).toEqual(new TextEncoder().encode('foo'))
    api.write('bar')
    expect((await reader.read()).value).toEqual(new TextEncoder().encode('bar'))
  })

  it('write(Uint8Array)', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const reader = api.responseReadable.getReader()
    api.write(new Uint8Array([1, 2, 3]))
    expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3]))
    api.write(new Uint8Array([4, 5, 6]))
    expect((await reader.read()).value).toEqual(new Uint8Array([4, 5, 6]))
  })

  it('writeln(string)', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const reader = api.responseReadable.getReader()
    api.writeln('foo')
    expect((await reader.read()).value).toEqual(new TextEncoder().encode('foo\n'))
    api.writeln('bar')
    expect((await reader.read()).value).toEqual(new TextEncoder().encode('bar\n'))
  })

  it('pipe()', async () => {
    const { readable: senderReadable, writable: senderWritable } = new TransformStream()

    // send data to readable in other scope
    ;(async () => {
      const writer = senderWritable.getWriter()
      await writer.write(new TextEncoder().encode('foo'))
      await writer.write(new TextEncoder().encode('bar'))
      // await writer.close()
    })()

    const { readable: receiverReadable, writable: receiverWritable } = new TransformStream()

    const api = new StreamingApi(receiverWritable, receiverReadable)

    // pipe readable to api in other scope
    ;(async () => {
      await api.pipe(senderReadable)
    })()

    // read data from api
    const reader = api.responseReadable.getReader()
    expect((await reader.read()).value).toEqual(new TextEncoder().encode('foo'))
    expect((await reader.read()).value).toEqual(new TextEncoder().encode('bar'))
  })

  it('pipe() re-acquires writer lock when pipeTo() throws', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const reader = api.responseReadable.getReader()

    const erroringReadable = new ReadableStream({
      start(controller) {
        controller.error(new Error('upstream error'))
      },
    })

    await expect(api.pipe(erroringReadable)).rejects.toThrow('upstream error')
    api.write('after pipe')
    expect((await reader.read()).value).toEqual(new TextEncoder().encode('after pipe'))
  })

  it('pipe() can be called again after a previous pipe() throws', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const reader = api.responseReadable.getReader()

    const erroringReadable = new ReadableStream({
      start(controller) {
        controller.error(new Error('upstream error'))
      },
    })
    await expect(api.pipe(erroringReadable)).rejects.toThrow('upstream error')

    const src = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('second pipe'))
        controller.close()
      },
    })
    await api.pipe(src)
    expect((await reader.read()).value).toEqual(new TextEncoder().encode('second pipe'))
  })

  it('close()', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const reader = api.responseReadable.getReader()
    await api.close()
    expect((await reader.read()).done).toBe(true)
  })

  it('should not throw an error in write()', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    await api.close()
    const write = () => api.write('foo')
    expect(write).not.toThrow()
  })

  it('should not throw an error in close()', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const close = async () => {
      await api.close()
      await api.close()
    }
    expect(close).not.toThrow()
  })

  it('onAbort()', async () => {
    const { readable, writable } = new TransformStream()
    const handleAbort1 = vi.fn()
    const handleAbort2 = vi.fn()
    const api = new StreamingApi(writable, readable)
    api.onAbort(handleAbort1)
    api.onAbort(handleAbort2)
    expect(handleAbort1).not.toBeCalled()
    expect(handleAbort2).not.toBeCalled()
    await api.responseReadable.cancel()
    expect(handleAbort1).toBeCalled()
    expect(handleAbort2).toBeCalled()
  })

  it('abort()', async () => {
    const { readable, writable } = new TransformStream()
    const handleAbort1 = vi.fn()
    const handleAbort2 = vi.fn()
    const api = new StreamingApi(writable, readable)
    api.onAbort(handleAbort1)
    api.onAbort(handleAbort2)
    expect(handleAbort1).not.toBeCalled()
    expect(handleAbort2).not.toBeCalled()
    expect(api.aborted).toBe(false)

    api.abort()
    expect(handleAbort1).toHaveBeenCalledOnce()
    expect(handleAbort2).toHaveBeenCalledOnce()
    expect(api.aborted).toBe(true)

    api.abort()
    expect(handleAbort1).toHaveBeenCalledOnce()
    expect(handleAbort2).toHaveBeenCalledOnce()
    expect(api.aborted).toBe(true)
  })

  it('abort() continues when an abort listener throws', async () => {
    const { readable, writable } = new TransformStream()
    const handleAbort = vi.fn()
    const api = new StreamingApi(writable, readable)
    api.onAbort(() => {
      throw new Error('cleanup failed')
    })
    api.onAbort(handleAbort)
    api.abort()
    expect(api.aborted).toBe(true)
    expect(handleAbort).toHaveBeenCalledOnce()
  })

  it('abort() handles a rejecting thenable returned by a listener', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      api.onAbort(
        () =>
          ({
            then: (_resolve: unknown, reject: (reason: unknown) => void) =>
              reject(new Error('thenable cleanup failed')),
          }) as unknown as Promise<void>
      )
      api.abort()
      expect(api.aborted).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('abort() does not leave an unhandled rejection when an async listener rejects', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      api.onAbort(async () => {
        throw new Error('async cleanup failed')
      })
      api.abort()
      expect(api.aborted).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('bounded buffer: write() blocks once the buffer fills and resumes on pull', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable, { highWaterMark: 1 })
    const reader = api.responseReadable.getReader()

    // The runtime holds one prefetch demand, satisfied by the first write;
    // the second write fills the single buffer slot. The third write blocks
    // until the consumer has pulled enough chunks to free the slot.
    await api.write('a')
    await api.write('b')
    let blocked = true
    const third = api.write('c').then(() => {
      blocked = false
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(blocked).toBe(true)

    // Pulling the prefetched chunk and then the buffered chunk frees a slot,
    // which releases the blocked write. Ordering is fully preserved.
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('a')
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('b')
    await third
    expect(blocked).toBe(false)
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('c')
  })

  it('bounded buffer: aborting rejects the blocked write and stops the loop', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable, { highWaterMark: 1 })
    const reader = api.responseReadable.getReader()

    // Saturate the prefetch demand and the bounded buffer.
    await api.write('a')
    await api.write('b')
    const blocked = api.write('stuck')
    await new Promise((resolve) => setTimeout(resolve, 0))

    // A disconnect rejects the blocked write instead of leaking it.
    reader.cancel()
    await expect(blocked).rejects.toThrow('The stream has been aborted')
    await expect(api.write('after abort')).rejects.toThrow('The stream has been aborted')
    expect(await api.settled).toEqual({ state: 'canceled' })
  })

  it('slow consumer: all chunks arrive in order without silent drops', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable, { highWaterMark: 1 })
    const reader = api.responseReadable.getReader()

    const producer = (async () => {
      for (let i = 0; i < 10; i++) {
        await api.write(String(i))
      }
      await api.close()
    })()

    const received: string[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      received.push(new TextDecoder().decode(value))
      // Pace the consumer well below the producer.
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    await producer
    expect(received).toEqual(Array.from({ length: 10 }, (_, i) => String(i)))
    expect(await api.settled).toEqual({ state: 'success' })
  })

  it('settled resolves with success after close()', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    await api.close()
    expect(await api.settled).toEqual({ state: 'success' })
    // Repeated close/abort cannot settle a second time or change the result.
    await api.close()
    api.abort()
    expect(await api.settled).toEqual({ state: 'success' })
  })

  it('settled resolves with failure after fail() and keeps the reason', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const error = new Error('boom')
    api.fail(error)
    expect(await api.settled).toEqual({ state: 'failure', reason: error })
    // The first failure wins; later settlement is ignored.
    api.fail(new Error('second'))
    expect(await api.settled).toEqual({ state: 'failure', reason: error })
  })

  it('settled resolves with canceled after abort()', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    api.abort()
    expect(await api.settled).toEqual({ state: 'canceled' })
  })

  it('bindSignal() propagates an abort and removes the listener once', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const controller = new AbortController()
    const spy = vi.spyOn(controller.signal, 'removeEventListener')
    api.bindSignal(controller.signal)

    controller.abort()
    expect(api.aborted).toBe(true)
    expect(await api.settled).toEqual({ state: 'canceled' })
    // The listener is released on termination, so repeated requests do not
    // accumulate listeners.
    expect(spy).toHaveBeenCalledOnce()
  })

  it('bindSignal() aborts immediately when the signal is already aborted', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const controller = new AbortController()
    controller.abort()
    api.bindSignal(controller.signal)
    expect(api.aborted).toBe(true)
  })

  it('bindSignal() releases the listener on normal close', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const controller = new AbortController()
    const spy = vi.spyOn(controller.signal, 'removeEventListener')
    api.bindSignal(controller.signal)
    await api.close()
    expect(spy).toHaveBeenCalledOnce()
    // Aborting after close must not flip the observable result.
    controller.abort()
    expect(await api.settled).toEqual({ state: 'success' })
  })

  it('heartbeat() ticks while open and is cleared on abort', async () => {
    vi.useFakeTimers()
    try {
      const { readable, writable } = new TransformStream()
      const api = new StreamingApi(writable, readable)
      const beat = vi.fn()
      api.heartbeat(100, beat)
      await vi.advanceTimersByTimeAsync(250)
      expect(beat).toHaveBeenCalledTimes(2)

      api.abort()
      await vi.advanceTimersByTimeAsync(300)
      expect(beat).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('heartbeat() is cleared on normal close and replaced on re-invocation', async () => {
    vi.useFakeTimers()
    try {
      const { readable, writable } = new TransformStream()
      const api = new StreamingApi(writable, readable)
      const first = vi.fn()
      const second = vi.fn()
      api.heartbeat(100, first)
      api.heartbeat(50, second)
      await vi.advanceTimersByTimeAsync(100)
      expect(first).not.toHaveBeenCalled()
      expect(second).toHaveBeenCalledTimes(2)

      await api.close()
      await vi.advanceTimersByTimeAsync(200)
      expect(second).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('sleep() rejects on abort and resolves on close', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const controller = new AbortController()
    api.bindSignal(controller.signal)
    const sleeping = api.sleep(10_000)
    controller.abort()
    await expect(sleeping).rejects.toThrow('The stream has been aborted')

    const { readable: r2, writable: w2 } = new TransformStream()
    const api2 = new StreamingApi(w2, r2)
    const sleeping2 = api2.sleep(10_000)
    await api2.close()
    await expect(sleeping2).resolves.toBeUndefined()
  })

  it('onAbort() returns an unsubscribe function and fires listeners only once', async () => {
    const { readable, writable } = new TransformStream()
    const api = new StreamingApi(writable, readable)
    const listener = vi.fn()
    const unsubscribe = api.onAbort(listener)
    unsubscribe()
    api.abort()
    expect(listener).not.toHaveBeenCalled()

    const { readable: r2, writable: w2 } = new TransformStream()
    const api2 = new StreamingApi(w2, r2)
    const once = vi.fn()
    api2.onAbort(once)
    api2.abort()
    api2.abort()
    expect(once).toHaveBeenCalledOnce()
  })
})
