/**
 * Route validation, shared by the decorators and the graph builder.
 *
 * @module
 */

import { web_error } from "./errors.ts";
import { describe } from "@chojs/core/utils";

/** A parameter segment: `:` and a name (letters, digits, `_`; no leading digit). */
const ROUTE_PARAMETER = /^:[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * One path segment: RFC 3986 `pchar` characters (unreserved, sub-delims, `:`
 * and `@`) or percent-encoded bytes. `:` keeps route parameters (`:id`) valid.
 */
const ROUTE_SEGMENT = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})+$/;

/**
 * The name two parameters of a path share, if any. A path has each parameter
 * once: `ctx.params` holds one value for a name, and `URLPattern` refuses a
 * name it has twice.
 *
 * @param path A route, or a full path.
 * @returns The first name that is there twice, or `undefined`.
 */
export function repeated_parameter(path: string): string | undefined {
  const names = new Set<string>();
  for (const segment of path.split("/")) {
    if (!segment.startsWith(":")) {
      continue;
    }
    if (names.has(segment)) {
      return segment.slice(1);
    }
    names.add(segment);
  }
  return undefined;
}

/**
 * Assert that a route is valid. The empty string is valid: there is no route
 * at that level. Otherwise the route is one or more path segments separated by
 * `/`, where:
 *
 * - the route does not start or end with `/`;
 * - no segment is empty (`a//b`), `.` or `..`;
 * - every segment contains only characters a URL path allows, or
 *   percent-encoded bytes (no spaces, `?` or `#`);
 * - a segment that starts with `:` is a parameter, `:name`, and matches one
 *   segment. It is the only pattern: there are no wildcards (`*`), so a route
 *   means the same on every adapter;
 * - a parameter name is there once.
 *
 * @param route The route to check.
 * @param where Where the route is declared, for the error message.
 * @throws {ChoError} When the route is not a string.
 * @throws {ChoError} When the route is not valid.
 */
export function assert_route(
  route: unknown,
  where: string,
): asserts route is string {
  if (typeof route !== "string") {
    throw web_error(
      "CHO_WEB_INVALID_ROUTE",
      `Invalid route of ${where}: expected a string, got ${describe(route)}`,
    );
  }
  if (route === "") {
    return;
  }
  const invalid = (reason: string) =>
    web_error(
      "CHO_WEB_INVALID_ROUTE",
      `Invalid route ${describe(route)} of ${where}: ${reason}`,
    );
  if (route.startsWith("/") || route.endsWith("/")) {
    throw invalid('it must not start or end with "/"');
  }
  for (const segment of route.split("/")) {
    if (segment === "") {
      throw invalid('it must not contain an empty segment ("//")');
    }
    if (segment === "." || segment === "..") {
      throw invalid(`it must not contain a "${segment}" segment`);
    }
    if (!ROUTE_SEGMENT.test(segment)) {
      throw invalid(
        `${describe(segment)} is not a valid URL path segment`,
      );
    }
    if (segment.includes("*")) {
      throw invalid(
        `${
          describe(segment)
        } has a "*": wildcards are not part of the route syntax`,
      );
    }
    if (segment.startsWith(":") && !ROUTE_PARAMETER.test(segment)) {
      throw invalid(
        `${
          describe(segment)
        } is not a valid parameter: write ":name", with letters, digits and "_"`,
      );
    }
  }
  const twice = repeated_parameter(route);
  if (twice !== undefined) {
    throw invalid(`the parameter ":${twice}" is there twice`);
  }
}

/**
 * Trim a route and assert that it is valid (see {@link assert_route}).
 *
 * @param route The route as declared.
 * @param where Where the route is declared, for the error message.
 * @returns The trimmed route.
 */
export function normalize_route(route: unknown, where: string): string {
  const trimmed = typeof route === "string" ? route.trim() : route;
  assert_route(trimmed, where);
  return trimmed;
}
