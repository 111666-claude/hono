/**
 * Handler for Service Worker
 * @module
 */

import type { Hono } from 'hono'
import { finalizeWebResponse } from 'hono/adapter/shared'
import type { Env, Schema } from 'hono/types'
import type { FetchEvent } from './types'

type Handler = (evt: FetchEvent) => void
export type HandleOptions = {
  fetch?: typeof fetch
}

const internalErrorResponse = (): Response =>
  new Response('Internal Server Error', {
    status: 500,
    headers: { 'content-type': 'text/plain; charset=UTF-8' },
  })

/**
 * Adapter for Service Worker
 */
export const handle = <E extends Env, S extends Schema, BasePath extends string>(
  app: Hono<E, S, BasePath>,
  opts: HandleOptions = {
    // To use `fetch` on a Service Worker correctly, bind it to `globalThis`.
    fetch: globalThis.fetch.bind(globalThis),
  }
): Handler => {
  return (evt) => {
    evt.respondWith(
      (async () => {
        try {
          // @ts-expect-error Passing FetchEvent but app.fetch expects ExecutionContext
          const res = await app.fetch(evt.request, {}, evt)
          if (opts.fetch && res.status === 404) {
            return await opts.fetch(evt.request)
          }
          // Terminalize through the shared boundary so cancellation reaches
          // the response stream and each event gets an independent Response.
          return await finalizeWebResponse(res, evt.request.signal)
        } catch (err) {
          // Cancellation is propagated to the runtime rather than turned into
          // an error response; every other boundary failure becomes a
          // platform-recognizable 500 Response.
          if (evt.request.signal.aborted) {
            throw err
          }
          return internalErrorResponse()
        }
      })()
    )
  }
}
