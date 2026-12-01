/**
 * @chojs/vendor-hono — runs CHO web applications on Hono.
 *
 * {@link HonoLinker} registers the routes of a `@chojs/web` application on a
 * Hono application. Pass it to `ChoWeb.create` as `linker`.
 *
 * {@link fromHono} turns a Hono middleware (`cors()`, `basicAuth()`, ...)
 * into a CHO middleware, for `@Middlewares`.
 *
 * @example
 * ```ts
 * import { ChoWeb } from "@chojs/web";
 * import { HonoLinker } from "@chojs/vendor-hono";
 *
 * const app = await ChoWeb.create(AppModule, { linker: new HonoLinker() });
 * Deno.serve(app.handler);
 * ```
 *
 * @module
 */

import { hono_error } from "./errors.ts";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import type { ChoWebContext, ChoWebMiddlewareFn, ChoWebNext } from "@chojs/web";
import type { Linked, Linker, Route } from "@chojs/web/linker";

// The `@chojs/web` types this module refers to. (`Hono` and
// `MiddlewareHandler` are types of the `hono` package: import them from
// there.)
export type {
  ChoWebContext,
  ChoWebMiddlewareFn,
  ChoWebNext,
  Linked,
  Linker,
  Route,
};

/**
 * The bodies Hono drops: that of a `GET` route which answered a `HEAD`
 * request, by request.
 */
const DROPPED = new WeakMap<Request, ReadableStream<Uint8Array>>();

/**
 * A Hono application linked by {@link HonoLinker}.
 *
 * @example
 * ```ts
 * const app = await ChoWeb.create(AppModule, { linker: new HonoLinker() });
 * app.linked.instance; // the Hono application
 * Deno.serve(app.linked.handler);
 * ```
 */
export class HonoLinked implements Linked<Hono> {
  /** The Hono application. */
  readonly instance: Hono;
  /** The `HEAD` routes, by path: the `GET` route of the path gives way. */
  readonly #heads = new Map<string, Route>();

  /**
   * Wrap a Hono application.
   *
   * @param instance The Hono application.
   */
  constructor(instance: Hono) {
    this.instance = instance;
  }

  /**
   * Register one more route on the Hono application, after the routes it
   * has: what `app.mount` of `ChoWeb` calls.
   *
   * Hono takes routes until it answers its first request: after it, this
   * throws Hono's error.
   *
   * @param route The route to register.
   * @throws {ChoError} When the Hono application already answered a request.
   */
  mount(route: Route): void {
    const app = this.instance;
    // Hono answers a HEAD request by running the GET routes. So a HEAD route
    // is registered as a GET route that only answers HEAD requests, and the
    // GET route of the same path, which may be registered before it, gives
    // way to it.
    if (route.method === "HEAD") {
      this.#heads.set(route.path, route);
      app.on(
        "GET",
        route.path,
        (ctx, next) =>
          ctx.req.raw.method === "HEAD"
            ? route.handle(ctx.req.raw, ctx.req.param(), ctx)
            : next(),
      );
    } else if (route.method === "GET") {
      app.on("GET", route.path, async (ctx) => {
        const request = ctx.req.raw;
        if (request.method !== "HEAD") {
          return route.handle(request, ctx.req.param(), ctx);
        }
        const head = this.#heads.get(route.path);
        if (head) {
          return head.handle(request, ctx.req.param(), ctx);
        }
        // Hono sends the answer of a GET route without its body, and leaves
        // the body open: the handler cancels it once Hono has answered.
        const response = await route.handle(request, ctx.req.param(), ctx);
        if (response.body !== null) {
          DROPPED.set(request, response.body);
        }
        return response;
      });
    } else {
      app.on(
        route.method,
        route.path,
        (ctx) => route.handle(ctx.req.raw, ctx.req.param(), ctx),
      );
    }
  }

  /**
   * The Hono application's `fetch`, as a request handler.
   *
   * It also cancels the body of a `GET` route that answered a `HEAD`
   * request, which Hono drops: what produces the body is told to stop.
   */
  get handler(): (req: Request) => Promise<Response> {
    return this.#handler;
  }

  // The request is a declared parameter: a server may read the `length` of
  // its handler. What a server gives besides (an env, a context) is passed on.
  readonly #handler = async (
    req: Request,
    ...rest: unknown[]
  ): Promise<Response> => {
    type Fetch = (req: Request, ...rest: unknown[]) => Promise<Response>;
    try {
      return await (this.instance.fetch as Fetch)(req, ...rest);
    } finally {
      const body = DROPPED.get(req);
      if (body) {
        DROPPED.delete(req);
        // A body that a middleware of Hono read is its own: nothing to do.
        body.cancel().catch(() => {});
      }
    }
  };
}

/**
 * Registers the routes of a CHO web application on a Hono application.
 *
 * Hono only matches requests: each route is registered with its method and
 * its full path, and answers through `Route.handle`, which `@chojs/web`
 * built. Middlewares, error handlers and the conversion of results to
 * responses are `@chojs/web`'s, so they behave the same on every adapter.
 *
 * - Handlers receive a `ChoWebContext`; Hono's own `Context` is its `native`
 *   property.
 * - Routes are matched in declaration order, `HEAD` routes first.
 * - A `HEAD` request runs the `@Head` handler of the route; without one, Hono
 *   answers it from the `@Get` handler, without the body.
 * - A route that fails without a `@Catch` handler goes to Hono's error
 *   handler, which logs the error and answers `500` (see `app.onError`).
 * - A route mounted on the application (`app.mount`) is registered after the
 *   others, until Hono answers its first request: after it, Hono throws.
 * - Hono middlewares (`cors()`, `logger()`, ...) are not CHO middlewares. To
 *   use them, add them to a Hono application and give it to the linker: the
 *   routes are registered after them, so they wrap every route.
 *
 * @example
 * ```ts
 * import { ChoWeb } from "@chojs/web";
 * import { HonoLinker } from "@chojs/vendor-hono";
 *
 * const app = await ChoWeb.create(AppModule, { linker: new HonoLinker() });
 * Deno.serve(app.handler);
 * ```
 *
 * @example With Hono middlewares
 * ```ts
 * import { Hono } from "hono";
 * import { cors } from "hono/cors";
 *
 * const hono = new Hono();
 * hono.use(cors());
 * const app = await ChoWeb.create(AppModule, { linker: new HonoLinker(hono) });
 * ```
 */
export class HonoLinker implements Linker<Hono> {
  /** The Hono application the routes are registered on. */
  readonly #app: Hono;
  /** Whether {@link link} was called: a linker serves one application. */
  #linked = false;

  /**
   * Create a linker.
   *
   * @param app The Hono application to register the routes on. Default: a new
   *   one. Give your own to add Hono middlewares, an error handler or a
   *   not-found handler first. Use a linker for one application only.
   */
  constructor(app: Hono = new Hono()) {
    this.#app = app;
  }

  /**
   * Register routes on the linker's Hono application.
   *
   * @param routes The routes of the application.
   * @returns The linked Hono application.
   * @throws {ChoError} When the linker was already used: its Hono application
   *   holds the routes of the first application.
   */
  link(routes: readonly Route[]): HonoLinked {
    // A second application would add its routes to the first one's.
    if (this.#linked) {
      throw hono_error(
        "CHO_HONO_ALREADY_LINKED",
        "HonoLinker.link() was already called: use one linker for one application",
      );
    }
    this.#linked = true;
    const linked = new HonoLinked(this.#app);
    // The HEAD routes first: Hono answers a HEAD request by running the GET
    // routes, and a GET route that matches the same request, with another
    // path (`/users/:id` for `/users/me`), must not answer before them.
    for (const route of routes.filter((r) => r.method === "HEAD")) {
      linked.mount(route);
    }
    for (const route of routes.filter((r) => r.method !== "HEAD")) {
      linked.mount(route);
    }
    return linked;
  }
}

/** The Hono context of a request, or an error when the adapter is not Hono's. */
function hono_context(ctx: ChoWebContext): Context {
  const native = ctx.native as Partial<Context> | undefined;
  if (
    native === null || typeof native !== "object" ||
    typeof native.newResponse !== "function" || !("finalized" in native)
  ) {
    throw hono_error(
      "CHO_HONO_WRONG_ADAPTER",
      "fromHono(): a Hono middleware runs on the Hono adapter only: create the application with a HonoLinker",
    );
  }
  return native as Context;
}

/**
 * Turn a Hono middleware into a CHO middleware, so that the middlewares that
 * come with Hono (`cors()`, `basicAuth()`, `etag()`, `secureHeaders()`, ...)
 * can be given to `@Middlewares`, on a handler, a controller or a feature
 * module.
 *
 * The Hono middleware runs with the Hono context of the request, at the
 * place of the CHO middleware in the chain:
 *
 * - its `next()` runs the rest of the CHO chain (the next middlewares, then
 *   the handler), and sets `c.res` to the response, which the middleware can
 *   read and change;
 * - a `Response` it returns answers the request;
 * - an `HTTPException` it throws is answered with the exception's response,
 *   as Hono does. Any other error goes to the CHO error handlers;
 * - when it answers before `next()`, in either way, the answer has the
 *   headers that a middleware of the Hono application set on the context
 *   before (`hono.use(cors())`), as an answer of Hono's own chain has.
 *
 * It only works for an application created with a {@link HonoLinker}: on
 * another adapter the middleware throws.
 *
 * A middleware that must also cover the requests no route matches (CORS
 * preflight requests of paths without an `OPTIONS` route, say) belongs on the
 * Hono application given to the linker instead (`hono.use(cors())`).
 *
 * @param middleware The Hono middleware.
 * @returns A CHO middleware function.
 *
 * @example
 * ```ts
 * import { basicAuth } from "hono/basic-auth";
 * import { etag } from "hono/etag";
 * import { Controller, Get, Middlewares } from "@chojs/web";
 * import { fromHono } from "@chojs/vendor-hono";
 *
 * @Middlewares(fromHono(basicAuth({ username: "ada", password: "secret" })))
 * @Controller({ route: "admin" })
 * class AdminController {
 *   @Middlewares(fromHono(etag()))
 *   @Get("report")
 *   report() {
 *     return { users: 3 };
 *   }
 * }
 * ```
 */
export function fromHono(middleware: MiddlewareHandler): ChoWebMiddlewareFn {
  return async (ctx, next) => {
    const c = hono_context(ctx);
    try {
      const result = await middleware(c, async () => {
        // What the middleware set on the context before (CORS headers, say)
        // is merged into the response by Hono's setter.
        c.res = await next();
      });
      if (result instanceof Response) {
        // Answered before `next()`: the headers that were set on the context
        // before, by a middleware of the Hono application (`hono.use(cors())`),
        // are merged by Hono's setter, as when Hono's own chain is answered.
        if (!c.finalized) {
          c.res = result;
          return c.res;
        }
        return result;
      }
      // Nothing returned: the response is the context's, when it has one
      // (`next()` was called, or the middleware set `c.res`).
      return c.finalized ? c.res : undefined;
    } catch (error) {
      // An HTTPException is a response, not a failure.
      const get_response = (error as { getResponse?: unknown } | null)
        ?.getResponse;
      if (typeof get_response === "function") {
        const response = get_response.call(error) as Response;
        // Thrown before `next()`: answered with the headers of the context,
        // as Hono's own error handler does.
        return c.finalized ? response : c.newResponse(response.body, response);
      }
      throw error;
    } finally {
      // Give the context back as Hono expects it at this point: without a
      // response. The response of the route is what the CHO chain returns,
      // and Hono ignores it when the context already has one.
      c.res = undefined;
      c.finalized = false;
    }
  };
}

/** The codes of the errors of this package. */
export type { ChoHonoErrorCode } from "./errors.ts";
