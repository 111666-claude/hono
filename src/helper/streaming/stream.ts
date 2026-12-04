import type { Context } from '../../context'
import { StreamingApi } from '../../utils/stream'
import type { StreamingApiOptions } from '../../utils/stream'

const contextStash: WeakMap<ReadableStream, Context> = new WeakMap<ReadableStream, Context>()

export const stream = (
  c: Context,
  cb: (stream: StreamingApi) => Promise<void>,
  onError?: (e: Error, stream: StreamingApi) => void | Promise<void>,
  options?: StreamingApiOptions
): Response => {
  const { readable, writable } = new TransformStream()
  const streamApi = new StreamingApi(writable, readable, options)

  // Propagate the response cancellation (client disconnect / request abort)
  // to the event source: the producing callback's pending writes and sleeps
  // reject with an AbortError, so it can stop pulling and release resources.
  streamApi.bindSignal(c.req.raw.signal)

  // in bun, `c` is destroyed when the request is returned, so hold it until the end of streaming
  contextStash.set(streamApi.responseReadable, c)

  ;(async () => {
    try {
      await cb(streamApi)
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError' && streamApi.aborted) {
        // The client disconnected; the abort path already settled the stream
        // and ran the onAbort listeners, so treat this as a cancellation.
      } else if (e === undefined) {
        // If reading is canceled without a reason value (e.g. by StreamingApi)
        // then the .pipeTo() promise will reject with undefined.
        // In this case, do nothing because the stream is already closed.
      } else if (streamApi.aborted) {
        // Errors raised while tearing down a disconnected stream are not
        // application errors.
      } else if (e instanceof Error && onError) {
        streamApi.fail(e)
        await onError(e, streamApi)
      } else {
        streamApi.fail(e)
        console.error(e)
      }
    } finally {
      streamApi.close()
    }
  })()

  return c.newResponse(streamApi.responseReadable)
}
