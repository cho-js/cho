/**
 * The CORS middleware: {@link cors}.
 *
 * @module
 */

import { vendor_error } from "./errors.ts";
import type { ChoWebContext, ChoWebMiddlewareFn } from "@chojs/web";
import { with_headers } from "./headers.ts";

/** The options of {@link cors}. */
export type CorsOptions = {
  /**
   * The origins that may read the responses:
   *
   * - `"*"`: any origin. Default.
   * - a string: that origin (`"https://example.com"`);
   * - a list of strings: those origins;
   * - a function `(origin, ctx)`: the origins it returns `true` for. It can
   *   be `async`.
   *
   * An origin is compared as it is sent: scheme, host and port, with no
   * trailing slash.
   */
  readonly origin?:
    | string
    | readonly string[]
    | ((origin: string, ctx: ChoWebContext) => boolean | Promise<boolean>);
  /**
   * The methods a cross-origin request may use, sent in answer to a
   * preflight request. Default: `GET`, `HEAD`, `PUT`, `POST`, `DELETE`,
   * `PATCH`.
   */
  readonly methods?: readonly string[];
  /**
   * The request headers a cross-origin request may send, sent in answer to a
   * preflight request. Default: the headers the preflight request asks for.
   */
  readonly allowedHeaders?: readonly string[];
  /**
   * The response headers a script may read, besides the ones every script
   * may. Default: none.
   */
  readonly exposedHeaders?: readonly string[];
  /**
   * Whether a cross-origin request may be sent with credentials (cookies,
   * authorization). Default: `false`.
   *
   * It needs an `origin` that is not `"*"`: a browser refuses `*` on a
   * request with credentials, and naming the origin of every request
   * instead would let any site read the answers with the cookies of the
   * user. List the origins, or give a function.
   */
  readonly credentials?: boolean;
  /**
   * For how long, in seconds, a browser may keep the answer to a preflight
   * request. Default: not sent, so the browser's own default.
   */
  readonly maxAge?: number;
};

/** The default of the `methods` option of {@link cors}. */
const DEFAULT_METHODS = ["GET", "HEAD", "PUT", "POST", "DELETE", "PATCH"];

/** Assert that an option is a list of strings, when it is given. */
function assert_strings(name: string, value: unknown): void {
  if (
    value !== undefined &&
    !(Array.isArray(value) && value.every((one) => typeof one === "string"))
  ) {
    throw vendor_error(
      "CHO_VENDOR_INVALID_OPTION",
      `cors(): ${name} must be a list of strings`,
    );
  }
}

/**
 * Make a CORS (Cross-Origin Resource Sharing) middleware: it lets pages of
 * other origins call the application from a browser.
 *
 * - **A preflight request** (an `OPTIONS` request with
 *   `Access-Control-Request-Method`) is answered `204` by the middleware
 *   itself, with what is allowed. The rest of the chain does not run.
 * - **Any other request** runs the rest of the chain, and the middleware adds
 *   the CORS headers to its response.
 * - A request without an `Origin` header is not a cross-origin request: it
 *   gets no CORS header. A request from an origin that is not allowed gets
 *   none either, so the browser refuses to give its response to the page.
 * - `Vary: Origin` is added whenever the answer depends on the origin of the
 *   request (`origin` is not `"*"`), so that caches keep the answers apart.
 *   It is added to every response then, the one to a request without an
 *   `Origin` header included.
 *
 * **Where to put it.** A browser sends a preflight request to the path of
 * the real request, with the method `OPTIONS`. A middleware of
 * `@Middlewares` only runs for a request that matches a route, so it answers
 * a preflight request only where there is an `@Options` route. To cover every
 * path, give the middleware to the router: `new ChoLinker({ middlewares:
 * [cors()] })`.
 *
 * @param options The origins, methods and headers to allow. Default: any
 *   origin, without credentials.
 * @returns A CHO middleware function.
 * @throws {ChoError} When an option is not of the right type, or when
 *   `credentials` is on and `origin` is `"*"`.
 *
 * @example On every request
 * ```ts
 * import { ChoLinker, ChoWeb } from "@chojs/web";
 * import { cors } from "@chojs/vendor-cho";
 *
 * const app = await ChoWeb.create(AppModule, {
 *   linker: new ChoLinker({
 *     middlewares: [
 *       cors({
 *         origin: ["https://example.com", "https://admin.example.com"],
 *         credentials: true,
 *         maxAge: 600,
 *       }),
 *     ],
 *   }),
 * });
 * ```
 *
 * @example On some routes
 * ```ts
 * @Middlewares(cors({ origin: "https://example.com" }))
 * @Controller({ route: "public" })
 * class PublicController {
 *   @Get("status")
 *   status() {
 *     return { ok: true };
 *   }
 * }
 * ```
 */
export function cors(options: CorsOptions = {}): ChoWebMiddlewareFn {
  const {
    origin = "*",
    methods = DEFAULT_METHODS,
    allowedHeaders,
    exposedHeaders = [],
    credentials = false,
    maxAge,
  } = options;
  if (
    typeof origin !== "string" && typeof origin !== "function" &&
    !(Array.isArray(origin) && origin.every((one) => typeof one === "string"))
  ) {
    throw vendor_error(
      "CHO_VENDOR_INVALID_OPTION",
      "cors(): origin must be a string, a list of strings or a function",
    );
  }
  assert_strings("methods", methods);
  assert_strings("allowedHeaders", allowedHeaders);
  assert_strings("exposedHeaders", exposedHeaders);
  if (typeof credentials !== "boolean") {
    throw vendor_error(
      "CHO_VENDOR_INVALID_OPTION",
      "cors(): credentials must be a boolean",
    );
  }
  if (maxAge !== undefined && !(Number.isInteger(maxAge) && maxAge >= 0)) {
    throw vendor_error(
      "CHO_VENDOR_INVALID_OPTION",
      "cors(): maxAge must be a whole number of seconds",
    );
  }

  const any = origin === "*";
  if (any && credentials) {
    // Naming the origin of every request instead of `*` would let any site
    // send requests with the cookies of the user, and read the answers.
    throw vendor_error(
      "CHO_VENDOR_INVALID_OPTION",
      'cors(): credentials needs an origin that is not "*": list the origins that may send credentials, or give a function',
    );
  }
  // With `*`, every request gets the same answer.
  const varies = !any;

  /** The value of `Access-Control-Allow-Origin` for a request, if any. */
  async function allow_origin(
    requested: string,
    ctx: ChoWebContext,
  ): Promise<string | undefined> {
    if (any) {
      return "*";
    }
    const allowed = typeof origin === "function"
      ? await origin(requested, ctx)
      : typeof origin === "string"
      ? origin === requested
      : origin.includes(requested);
    return allowed ? requested : undefined;
  }

  return async (ctx, next) => {
    const { headers: sent, method } = ctx.req;
    const requested = sent.get("origin");
    const allowed = requested === null
      ? undefined
      : await allow_origin(requested, ctx);

    if (method === "OPTIONS" && sent.has("access-control-request-method")) {
      const headers = new Headers();
      if (varies) {
        headers.append("vary", "Origin");
      }
      if (allowed !== undefined) {
        headers.set("access-control-allow-origin", allowed);
        if (credentials) {
          headers.set("access-control-allow-credentials", "true");
        }
        headers.set("access-control-allow-methods", methods.join(", "));
        const asked = sent.get("access-control-request-headers");
        if (allowedHeaders) {
          headers.set(
            "access-control-allow-headers",
            allowedHeaders.join(", "),
          );
        } else if (asked !== null) {
          // What is allowed is what was asked: it differs between requests.
          headers.set("access-control-allow-headers", asked);
          headers.append("vary", "Access-Control-Request-Headers");
        }
        if (maxAge !== undefined) {
          headers.set("access-control-max-age", String(maxAge));
        }
      }
      return new Response(null, { status: 204, headers });
    }

    const response = await next();
    if (!varies && allowed === undefined) {
      return response;
    }
    return with_headers(response, (headers) => {
      if (varies) {
        headers.append("vary", "Origin");
      }
      if (allowed !== undefined) {
        headers.set("access-control-allow-origin", allowed);
        if (credentials) {
          headers.set("access-control-allow-credentials", "true");
        }
        if (exposedHeaders.length > 0) {
          headers.set(
            "access-control-expose-headers",
            exposedHeaders.join(", "),
          );
        }
      }
    });
  };
}
