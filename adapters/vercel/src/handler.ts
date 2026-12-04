/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Hono } from 'hono'
import { finalizeWebResponse } from 'hono/adapter/shared'

export const handle =
  (app: Hono<any, any, any>) =>
  (req: Request): Response | Promise<Response> => {
    // Invoke `app.fetch` synchronously: an error escaping a custom `onError`
    // must still be thrown to the platform caller, matching the adapter's
    // historical behavior.
    const fetched = app.fetch(req)
    if (fetched instanceof Promise) {
      return fetched.then((res) => finalizeWebResponse(res, req.signal))
    }
    return finalizeWebResponse(fetched, req.signal)
  }
