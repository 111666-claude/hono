import type { Context } from '../../context'
import { HtmlEscapedCallbackPhase, resolveCallback } from '../../utils/html'
import { StreamingApi } from '../../utils/stream'
import type { StreamingApiOptions } from '../../utils/stream'

export interface SSEMessage {
  data: string | Promise<string>
  event?: string
  id?: string
  retry?: number
}

export class SSEStreamingApi extends StreamingApi {
  constructor(writable: WritableStream, readable: ReadableStream, options?: StreamingApiOptions) {
    super(writable, readable, options)
  }

  async writeSSE(message: SSEMessage) {
    const data = await resolveCallback(message.data, HtmlEscapedCallbackPhase.Stringify, false, {})
    const dataLines = (data as string)
      .split(/\r\n|\r|\n/)
      .map((line) => {
        return `data: ${line}`
      })
      .join('\n')

    for (const key of ['event', 'id', 'retry'] as const) {
      const value = message[key]
      if (value && /[\r\n]/.test(String(value))) {
        throw new Error(`${key} must not contain "\\r" or "\\n"`)
      }
    }

    const sseData =
      [
        message.event && `event: ${message.event}`,
        dataLines,
        message.id !== undefined && `id: ${message.id}`,
        message.retry !== undefined && `retry: ${message.retry}`,
      ]
        .filter(Boolean)
        .join('\n') + '\n\n'

    await this.write(sseData)
  }
}

const run = async (
  stream: SSEStreamingApi,
  cb: (stream: SSEStreamingApi) => Promise<void>,
  onError?: (e: Error, stream: SSEStreamingApi) => void | Promise<void>
): Promise<void> => {
  try {
    await cb(stream)
  } catch (e) {
    // A disconnected client never receives a terminal event, and the abort
    // path has already settled the stream and released its resources.
    if (stream.aborted || (e instanceof DOMException && e.name === 'AbortError')) {
      return
    }
    if (e instanceof Error) {
      stream.fail(e)
      if (onError) {
        await onError(e, stream)
      }
      // The terminal `error` event is written at most once. `write()` after a
      // normal close is a no-op rather than a second frame.
      await stream.writeSSE({
        event: 'error',
        data: e.message,
      })
    } else {
      stream.fail(e)
      console.error(e)
    }
  } finally {
    stream.close()
  }
}

const contextStash: WeakMap<ReadableStream, Context> = new WeakMap<ReadableStream, Context>()

export const streamSSE = (
  c: Context,
  cb: (stream: SSEStreamingApi) => Promise<void>,
  onError?: (e: Error, stream: SSEStreamingApi) => void | Promise<void>,
  options?: StreamingApiOptions
): Response => {
  const { readable, writable } = new TransformStream()
  const stream = new SSEStreamingApi(writable, readable, options)

  // Propagate the response cancellation signal to the event source: on a
  // client disconnect the producing callback's writes/sleeps stop, heartbeat
  // timers are released and onAbort listeners run.
  stream.bindSignal(c.req.raw.signal)

  // in bun, `c` is destroyed when the request is returned, so hold it until the end of streaming
  contextStash.set(stream.responseReadable, c)

  c.header('Transfer-Encoding', 'chunked')
  c.header('Content-Type', 'text/event-stream')
  c.header('Cache-Control', 'no-cache')
  c.header('Connection', 'keep-alive')

  run(stream, cb, onError)

  return c.newResponse(stream.responseReadable)
}
