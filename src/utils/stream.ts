/**
 * @module
 * Stream utility.
 */

/**
 * Outcome of a streaming session.
 *
 * - `success`: the producing callback finished and the stream closed normally.
 * - `failure`: the producing callback threw an error (attached as `reason`).
 * - `canceled`: the client disconnected or the request was aborted.
 */
export type StreamState = 'success' | 'failure' | 'canceled'

export interface StreamResult {
  state: StreamState
  /** The thrown error when `state` is `failure`, otherwise `undefined`. */
  reason?: unknown
}

interface PendingWrite {
  chunk: Uint8Array
  /**
   * Undefined for a chunk that fit inside the bounded buffer (the writer did
   * not block); present when the writer is awaiting room. Only awaited writes
   * are rejected on abort, so fire-and-forget writes cannot produce unhandled
   * rejections.
   */
  resolve?: () => void
  reject?: (reason?: unknown) => void
}

export interface StreamingApiOptions {
  /**
   * Maximum number of chunks buffered while the consumer is not reading.
   * Once the buffer is full, `write()` waits for the consumer to pull the
   * next chunk, so a slow client applies backpressure instead of causing
   * unbounded memory growth. Events are never silently dropped.
   *
   * @default 1
   */
  highWaterMark?: number
}

export class StreamingApi {
  private encoder: TextEncoder
  private abortSubscribers: (() => void | Promise<void>)[] = []
  responseReadable: ReadableStream<Uint8Array>

  /**
   * Maximum number of chunks buffered while the consumer is not reading.
   */
  readonly highWaterMark: number

  private controller: ReadableStreamDefaultController<Uint8Array> | undefined
  private queue: PendingWrite[] = []
  private pendingPull: (() => void) | undefined
  private pipeReader: ReadableStreamDefaultReader<Uint8Array> | undefined

  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private abortSignal: AbortSignal | undefined
  private abortSignalHandler: (() => void) | undefined
  private sleepers: Set<{
    timer: ReturnType<typeof setTimeout>
    resolve: () => void
    reject: (e: unknown) => void
  }> = new Set()

  private settleResult!: (result: StreamResult) => void
  private resultState: StreamState | undefined

  /**
   * Whether the stream has been aborted.
   */
  aborted: boolean = false
  /**
   * Whether the stream has been closed normally.
   */
  closed: boolean = false

  /**
   * Resolves exactly once when the streaming session terminates, with an
   * observable success/failure/canceled result. A second settlement attempt
   * (e.g. a callback that runs twice) is ignored.
   */
  settled: Promise<StreamResult>

  constructor(_writable: WritableStream, _readable: ReadableStream, options?: StreamingApiOptions) {
    this.encoder = new TextEncoder()
    this.highWaterMark = Math.max(0, options?.highWaterMark ?? 1)

    this.settled = new Promise<StreamResult>((resolve) => {
      this.settleResult = resolve
    })

    this.responseReadable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller
      },
      // The cursor only advances while the consumer is ready: each pull
      // drains at most one queued chunk, so a slow reader blocks further
      // writes instead of letting the buffer grow without bounds.
      pull: () => {
        const pending = this.queue.shift()
        if (pending) {
          this.controller?.enqueue(pending.chunk)
          pending.resolve?.()
          return
        }
        if (this.aborted || this.closed) {
          try {
            this.controller?.close()
          } catch {
            // The controller may already be closed; ignore.
          }
          return
        }
        // Nothing buffered yet: park the demand until the next write() adds
        // a chunk, or until the stream terminates.
        return new Promise<void>((resolve) => {
          this.pendingPull = resolve
        })
      },
      cancel: () => {
        if (!this.closed) {
          this.abort()
        }
      },
    })
  }

  /**
   * Propagate an external abort signal (typically the request signal) to the
   * stream. The listener is removed as soon as the session ends, so repeated
   * requests never accumulate listeners on a long-lived signal.
   */
  bindSignal(signal: AbortSignal): void {
    if (this.abortSignal || this.aborted || this.closed) {
      return
    }
    if (signal.aborted) {
      this.abort()
      return
    }
    this.abortSignal = signal
    this.abortSignalHandler = () => {
      this.abort()
    }
    signal.addEventListener('abort', this.abortSignalHandler, { once: true })
  }

  private releaseSignal(): void {
    if (this.abortSignal && this.abortSignalHandler) {
      this.abortSignal.removeEventListener('abort', this.abortSignalHandler)
    }
    this.abortSignal = undefined
    this.abortSignalHandler = undefined
  }

  async write(input: Uint8Array | string): Promise<StreamingApi> {
    if (this.aborted) {
      throw new DOMException('The stream has been aborted', 'AbortError')
    }
    if (this.closed) {
      // Preserve the historical no-throw behavior for writes after close.
      return this
    }
    if (typeof input === 'string') {
      input = this.encoder.encode(input)
    }

    if (this.queue.length < this.highWaterMark) {
      this.queue.push({ chunk: input })
    } else {
      // Bounded buffer full: block until the consumer pulls, so a slow reader
      // exerts backpressure and no event is silently dropped.
      await new Promise<void>((resolve, reject) => {
        this.queue.push({ chunk: input, resolve, reject })
      })
    }

    // The runtime keeps at most one parked pull (its initial prefetch, or a
    // later consumer read). Delivering the head chunk resolves it; the next
    // pull re-enters and drains the following chunk when the consumer reads.
    if (this.pendingPull && this.queue.length > 0) {
      const pull = this.pendingPull
      this.pendingPull = undefined
      const pending = this.queue.shift() as PendingWrite
      this.controller?.enqueue(pending.chunk)
      pending.resolve?.()
      pull()
    }
    return this
  }

  async writeln(input: string): Promise<StreamingApi> {
    await this.write(input + '\n')
    return this
  }

  sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const entry = {
        timer: setTimeout(() => {
          this.sleepers.delete(entry)
          resolve()
        }, ms),
        resolve,
        reject,
      }
      this.sleepers.add(entry)
    })
  }

  /**
   * Start a heartbeat. The callback writes a keep-alive frame on every tick.
   * The timer is replaced on re-invocation and cleared on close or abort, so
   * a disconnected stream never keeps emitting heartbeats.
   */
  heartbeat(intervalMs: number, writeHeartbeat: () => void | Promise<void>): void {
    this.clearHeartbeat()
    if (intervalMs <= 0 || this.aborted || this.closed) {
      return
    }
    this.heartbeatTimer = setInterval(() => {
      if (this.aborted || this.closed) {
        this.clearHeartbeat()
        return
      }
      void Promise.resolve(writeHeartbeat()).catch(() => {
        // A failing heartbeat (e.g. a write after disconnect) must not crash
        // the process; the abort/close path handles resource cleanup.
      })
    }, intervalMs)
  }

  clearHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  async close(): Promise<void> {
    if (this.closed || this.aborted) {
      return
    }
    this.closed = true
    this.clearHeartbeat()
    this.releaseSignal()
    this.wakeSleepers(false)

    // Flush buffered chunks before closing the response stream.
    for (const pending of this.queue) {
      this.controller?.enqueue(pending.chunk)
      pending.resolve?.()
    }
    this.queue = []
    if (this.pendingPull) {
      const pull = this.pendingPull
      this.pendingPull = undefined
      pull()
    }
    try {
      this.controller?.close()
    } catch {
      // Do nothing. If you want to handle errors, create a stream by yourself.
    }
    this.settle('success')
  }

  /**
   * Pipe a readable body into the stream. Reads honor the same backpressure
   * and abort rules as `write()`: pulling stops while the buffer is full and
   * a client disconnect cancels the upstream body.
   */
  async pipe(body: ReadableStream): Promise<void> {
    const reader = body.getReader()
    this.pipeReader = reader
    const abortError = new DOMException('The stream has been aborted', 'AbortError')
    try {
      for (;;) {
        if (this.aborted) {
          await reader.cancel(abortError).catch(() => {})
          throw abortError
        }
        const { done, value } = await reader.read()
        if (done) {
          return
        }
        await this.write(value)
      }
    } finally {
      reader.releaseLock()
      if (this.pipeReader === reader) {
        this.pipeReader = undefined
      }
    }
  }

  onAbort(listener: () => void | Promise<void>): () => void {
    if (this.aborted || this.closed) {
      // Late registration after termination: report the current state once
      // instead of registering a listener that can never fire.
      void Promise.resolve(listener()).catch(() => {})
      return () => {}
    }
    this.abortSubscribers.push(listener)
    return () => {
      const index = this.abortSubscribers.indexOf(listener)
      if (index !== -1) {
        this.abortSubscribers.splice(index, 1)
      }
    }
  }

  /**
   * Abort the stream.
   * You can call this method when stream is aborted by external event.
   */
  abort(): void {
    if (this.aborted || this.closed) {
      return
    }
    this.aborted = true
    this.clearHeartbeat()
    this.releaseSignal()
    this.wakeSleepers(true)

    // Stop the producing loop: writes awaiting room reject with an
    // AbortError instead of blocking forever on a disconnected consumer.
    // Chunks that merely sat in the bounded buffer were never awaited and are
    // simply discarded, so fire-and-forget writes cannot reject unhandled.
    const abortError = new DOMException('The stream has been aborted', 'AbortError')
    const pending = this.queue
    this.queue = []
    for (const item of pending) {
      item.reject?.(abortError)
    }
    if (this.pipeReader) {
      void this.pipeReader.cancel(abortError).catch(() => {})
    }
    if (this.pendingPull) {
      // Release a consumer blocked in pull(); the next pull then sees the
      // aborted state and closes the response stream, so the client's read
      // resolves with `done` instead of an unhandled rejection.
      const pull = this.pendingPull
      this.pendingPull = undefined
      pull()
    }

    const subscribers = this.abortSubscribers
    this.abortSubscribers = []
    for (const subscriber of subscribers) {
      try {
        void Promise.resolve(subscriber()).catch(() => {})
      } catch {
        // Ignore synchronous listener errors.
      }
    }
    this.settle('canceled')
  }

  private wakeSleepers(aborted: boolean): void {
    const abortError = new DOMException('The stream has been aborted', 'AbortError')
    for (const entry of this.sleepers) {
      clearTimeout(entry.timer)
      if (aborted) {
        entry.reject(abortError)
      } else {
        entry.resolve()
      }
    }
    this.sleepers.clear()
  }

  private settle(state: StreamState, reason?: unknown): void {
    if (this.resultState) {
      return
    }
    this.resultState = state
    this.settleResult({ state, reason })
  }

  /**
   * Record a producing-callback failure. Used by the streaming helpers; user
   * code normally only observes the `settled` promise.
   */
  fail(reason: unknown): void {
    if (this.aborted || this.closed) {
      return
    }
    this.settle('failure', reason)
  }
}
