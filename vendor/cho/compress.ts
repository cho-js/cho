/**
 * The compression middleware: {@link compress}.
 *
 * @module
 */

import { vendor_error } from "./errors.ts";
import type { ChoWebMiddlewareFn } from "@chojs/web";
import { is_event_stream } from "./headers.ts";

/** The options of {@link compress}. */
export type CompressOptions = {
  /**
   * The smallest body worth compressing, in bytes, for a response that
   * declares its size. Default: `1024`.
   */
  readonly threshold?: number;
};

/** The encodings `CompressionStream` has, in order of preference. */
const ENCODINGS = ["gzip", "deflate"] as const;

/** Media types that are text, whatever their name says. */
const TEXT_TYPES =
  /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded|wasm)|image\/svg\+xml)|\+(json|xml)$/i;

/**
 * The media type of a `Content-Type` header, without its parameters:
 * `application/ld+json` for `application/ld+json; charset=utf-8`.
 */
function media_type(content_type: string | null): string {
  return (content_type ?? "").split(";")[0]!.trim();
}

/** Whether a `Vary` header names `Accept-Encoding` already, or everything. */
function varies_on_encoding(vary: string | null): boolean {
  return (vary ?? "").split(",").some((name) => {
    const field = name.trim().toLowerCase();
    return field === "accept-encoding" || field === "*";
  });
}

/** The encoding to use for a request, from its `Accept-Encoding`, if any. */
function pick_encoding(accept: string | null): "gzip" | "deflate" | undefined {
  if (accept === null) {
    return undefined;
  }
  const accepted = new Map<string, number>();
  for (const part of accept.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    accepted.set(name!.trim(), q === undefined ? 1 : Number(q.slice(2)));
  }
  return ENCODINGS.find((encoding) =>
    (accepted.get(encoding) ?? accepted.get("*") ?? 0) > 0
  );
}

/**
 * Make a middleware that compresses the body of a response, with `gzip` or
 * `deflate`, for a client that accepts it (`Accept-Encoding`).
 *
 * A response is compressed when it has a body of a text type (text, JSON,
 * XML, JavaScript, SVG), is not compressed already, does not forbid it
 * (`Cache-Control: no-transform`), and is not smaller than the threshold. The
 * body is compressed as a stream: a streamed response stays streamed. A stream
 * of server-sent events (`text/event-stream`, an `@Sse` handler) is never
 * compressed: its events must go out as they come.
 *
 * It uses the standard `CompressionStream`. On a runtime that does not have
 * it, the middleware changes nothing.
 *
 * @param options The smallest body worth compressing.
 * @returns A CHO middleware function.
 * @throws {ChoError} When `threshold` is not a whole number of bytes.
 *
 * @example
 * ```ts
 * import { ChoLinker, ChoWeb } from "@chojs/web";
 * import { compress } from "@chojs/vendor-cho";
 *
 * const app = await ChoWeb.create(AppModule, {
 *   linker: new ChoLinker({ middlewares: [compress()] }),
 * });
 * ```
 */
export function compress(options: CompressOptions = {}): ChoWebMiddlewareFn {
  const threshold = options.threshold ?? 1024;
  if (!(Number.isInteger(threshold) && threshold >= 0)) {
    throw vendor_error(
      "CHO_VENDOR_INVALID_OPTION",
      "compress(): threshold must be a whole number of bytes",
    );
  }
  return async (ctx, next) => {
    const response = await next();
    const { headers } = response;
    const length = headers.get("content-length");
    if (
      typeof CompressionStream !== "function" ||
      response.body === null ||
      ctx.req.method === "HEAD" ||
      // A part of a body: its `Content-Range` counts the bytes as they are.
      response.status === 206 ||
      headers.has("content-range") ||
      headers.has("content-encoding") ||
      // Compressed events would wait for the compressor to fill a block.
      is_event_stream(response) ||
      !TEXT_TYPES.test(media_type(headers.get("content-type"))) ||
      /\bno-transform\b/i.test(headers.get("cache-control") ?? "") ||
      (length !== null && Number(length) < threshold)
    ) {
      return response;
    }
    // From here the answer depends on `Accept-Encoding`: a cache is told so,
    // also for the client that gets the body as it is.
    const encoding = pick_encoding(ctx.req.headers.get("accept-encoding"));
    const compressed = new Response(
      encoding === undefined
        ? response.body
        : response.body.pipeThrough(new CompressionStream(encoding)),
      response,
    );
    if (!varies_on_encoding(compressed.headers.get("vary"))) {
      compressed.headers.append("vary", "Accept-Encoding");
    }
    if (encoding === undefined) {
      return compressed;
    }
    compressed.headers.set("content-encoding", encoding);
    compressed.headers.delete("content-length");
    // The bytes changed: a strong tag of the original no longer holds.
    const tag = compressed.headers.get("etag");
    if (tag !== null && !tag.startsWith("W/")) {
      compressed.headers.set("etag", `W/${tag}`);
    }
    return compressed;
  };
}
