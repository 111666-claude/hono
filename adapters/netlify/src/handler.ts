/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Hono } from 'hono'
import { finalizeWebResponse } from 'hono/adapter/shared'

export const handle = (
  app: Hono<any, any>
): ((req: Request, context: any) => Response | Promise<Response>) => {
  return (req: Request, context: any) => {
    // The platform context is exposed to the app as `c.env.context`
    // (see `getConnInfo`); it is converted at this boundary and nowhere else.
    const fetched = app.fetch(req, { context })
    if (fetched instanceof Promise) {
      return fetched.then((res) => finalizeWebResponse(res, req.signal))
    }
    return finalizeWebResponse(fetched, req.signal)
  }
}
