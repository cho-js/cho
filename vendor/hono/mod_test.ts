/**
 * Tests for the Hono adapter: what the adapter itself does. It registers each
 * route with its method and path, and passes the request, the path parameters
 * and Hono's context to the route.
 *
 * Middlewares, error handlers and the conversion of results are
 * `@chojs/web`'s, and are tested there (`web/routes_test.ts`).
 *
 * Decorators are applied as plain function calls, so the tests run on every
 * runtime.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { basicAuth } from "hono/basic-auth";
import { cors } from "hono/cors";
import { etag } from "hono/etag";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import {
  Args,
  Body,
  Catch,
  ChoWeb,
  type ChoWebContext,
  type ChoWebMiddlewareFn,
  type ChoWebSocket,
  Controller,
  Get,
  Head,
  HttpError,
  Middlewares,
  Module,
  Options,
  Param,
  Post,
  Query,
  Sse,
  Ws,
  WsMessage,
} from "@chojs/web";
import type { Route } from "@chojs/web/linker";
import { engine } from "@chojs/core/utils";
import { capture, legacy, loose } from "@chojs/core/utils/test_utils";
import { serve } from "../../web/serve.ts";
import { fromHono, HonoLinked, HonoLinker } from "./mod.ts";

/** Send a request to a `fetch`-style handler, by path and method. */
function send(
  to: { handler: (req: Request) => Promise<Response> },
  path: string,
  method = "GET",
) {
  return to.handler(new Request(`http://localhost${path}`, { method }));
}

/** A route that answers with what it was called with. */
function echo(method: string, path: string): Route {
  return {
    method,
    path,
    name: `echo ${method} ${path}`,
    handle: (req, params, native) =>
      Promise.resolve(Response.json({
        method: req.method,
        params,
        native: typeof (native as { req?: unknown })?.req,
      })),
  };
}

describe("HonoLinker.link", () => {
  it("returns a HonoLinked holding a Hono app and its fetch", async () => {
    const linked = new HonoLinker().link([echo("GET", "/x")]);
    assert.ok(linked instanceof HonoLinked);
    assert.ok(linked.instance instanceof Hono);
    assert.equal((await send(linked, "/x")).status, 200);
  });

  it("registers each route with its method and path", async () => {
    const linked = new HonoLinker().link([
      echo("GET", "/"),
      echo("GET", "/api/users"),
      echo("POST", "/api/users"),
    ]);
    assert.equal((await send(linked, "/")).status, 200);
    assert.equal((await send(linked, "/api/users")).status, 200);
    assert.equal((await send(linked, "/api/users", "POST")).status, 200);
    assert.equal((await send(linked, "/api/users", "PUT")).status, 404);
    assert.equal((await send(linked, "/users")).status, 404);
  });

  for (const method of ["PUT", "PATCH", "DELETE", "OPTIONS"]) {
    it(`supports ${method}`, async () => {
      const linked = new HonoLinker().link([echo(method, "/x")]);
      const response = await send(linked, "/x", method);
      assert.equal((await response.json()).method, method);
    });
  }

  it("passes the request, the decoded parameters and Hono's context", async () => {
    const linked = new HonoLinker().link([
      echo("GET", "/users/:id/posts/:post"),
    ]);
    const response = await send(linked, "/users/a%20b/posts/7");
    assert.deepEqual(await response.json(), {
      method: "GET",
      params: { id: "a b", post: "7" },
      native: "object",
    });
  });

  it("passes a parameter Hono cannot decode as it was sent", async () => {
    // Hono's own behavior, which the README states: the built-in router and
    // Fastify answer 400
    const linked = new HonoLinker().link([echo("GET", "/users/:id")]);
    const response = await send(linked, "/users/%E0%A4%A");
    assert.deepEqual((await response.json()).params, { id: "%E0%A4%A" });
  });

  it("matches routes in declaration order", async () => {
    const named = (path: string, name: string): Route => ({
      ...echo("GET", path),
      handle: () => Promise.resolve(new Response(name)),
    });
    const linked = new HonoLinker().link([
      named("/users/me", "static"),
      named("/users/:id", "param"),
    ]);
    assert.equal(await (await send(linked, "/users/me")).text(), "static");
    assert.equal(await (await send(linked, "/users/42")).text(), "param");
  });

  it("runs a HEAD route for HEAD requests, wherever it is declared", async () => {
    const named = (method: string, path: string, name: string): Route => ({
      ...echo(method, path),
      handle: () =>
        Promise.resolve(new Response(null, { headers: { "x-route": name } })),
    });
    const linked = new HonoLinker().link([
      named("GET", "/file", "get"), // declared first: must not answer HEAD
      named("HEAD", "/file", "head"),
      named("GET", "/other", "get-other"),
    ]);

    const route = async (path: string, method: string) =>
      (await send(linked, path, method)).headers.get("x-route");
    assert.equal(await route("/file", "HEAD"), "head");
    assert.equal(await route("/file", "GET"), "get");
    // without a HEAD route, Hono answers HEAD from the GET route
    assert.equal(await route("/other", "HEAD"), "get-other");
  });

  it("serves one application: a second link() throws", () => {
    const linker = new HonoLinker();
    linker.link([echo("GET", "/x")]);
    assert.throws(() => linker.link([echo("GET", "/y")]), {
      code: "CHO_HONO_ALREADY_LINKED",
      message:
        "HonoLinker.link() was already called: use one linker for one application",
    });
  });

  it("answers 500 when a route rejects, and logs the error", async () => {
    const linked = new HonoLinker().link([{
      ...echo("GET", "/x"),
      handle: () => Promise.reject(new Error("boom")),
    }]);
    // Hono's default error handler logs the error to console.error: capture
    // it, so the test output stays clean.
    const { result, output } = await capture(() => send(linked, "/x"));
    assert.equal(result.status, 500);
    assert.equal((output.error[0] as Error).message, "boom");
  });
});

describe("HonoLinked.mount", () => {
  /** A route that answers with a name, in the body and in `x-route`. */
  const named = (method: string, path: string, name: string): Route => ({
    ...echo(method, path),
    handle: () =>
      Promise.resolve(new Response(name, { headers: { "x-route": name } })),
  });

  it("registers one more route, like those of link()", async () => {
    const linked = new HonoLinker().link([echo("GET", "/a")]);
    linked.mount(echo("POST", "/b/:id"));

    const response = await send(linked, "/b/a%20b", "POST");
    assert.deepEqual(await response.json(), {
      method: "POST",
      params: { id: "a b" },
      native: "object",
    });
    assert.equal((await send(linked, "/a")).status, 200);
    assert.equal((await send(linked, "/b/1")).status, 404);
  });

  it("matches a mounted route after the others", async () => {
    const linked = new HonoLinker().link([named("GET", "/:slug", "declared")]);
    linked.mount(named("GET", "/docs", "mounted"));
    linked.mount(named("GET", "/docs/openapi.json", "document"));
    assert.equal(await (await send(linked, "/docs")).text(), "declared");
    assert.equal(
      await (await send(linked, "/docs/openapi.json")).text(),
      "document",
    );
  });

  it("answers a HEAD request with a mounted GET route, without the body", async () => {
    const linked = new HonoLinker().link([]);
    linked.mount(named("GET", "/x", "get x"));
    const response = await send(linked, "/x", "HEAD");
    assert.deepEqual(
      [response.status, response.headers.get("x-route"), response.body],
      [200, "get x", null],
    );
  });

  it("cancels the body of a GET route that answers a HEAD request", async () => {
    let cancelled = 0;
    const linked = new HonoLinker().link([{
      ...echo("GET", "/stream"),
      handle: () =>
        Promise.resolve(
          new Response(
            new ReadableStream({ cancel: () => void cancelled++ }),
            { headers: { "x-route": "stream" } },
          ),
        ),
    }]);
    const head = await send(linked, "/stream", "HEAD");
    assert.deepEqual(
      [head.status, head.headers.get("x-route"), head.body],
      [200, "stream", null],
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(cancelled, 1);
    // a GET request has its body
    const get = await send(linked, "/stream");
    assert.notEqual(get.body, null);
    await get.body?.cancel();
    assert.equal(cancelled, 2);
  });

  it("runs a mounted HEAD route, though the GET route of its path came first", async () => {
    const linked = new HonoLinker().link([
      named("GET", "/x", "get x"),
      named("GET", "/y/:id", "get y"),
    ]);
    linked.mount(named("HEAD", "/x", "head x"));
    linked.mount(named("HEAD", "/y/:id", "head y"));

    const head = await send(linked, "/x", "HEAD");
    assert.deepEqual(
      [head.headers.get("x-route"), head.body],
      ["head x", null],
    );
    assert.equal(
      (await send(linked, "/y/7", "HEAD")).headers.get("x-route"),
      "head y",
    );
    // the GET routes still answer GET requests
    assert.equal(await (await send(linked, "/x")).text(), "get x");
    assert.equal(await (await send(linked, "/y/7")).text(), "get y");
  });

  it("runs a mounted HEAD route that has no GET route", async () => {
    const linked = new HonoLinker().link([]);
    linked.mount(named("HEAD", "/only", "head only"));
    assert.equal(
      (await send(linked, "/only", "HEAD")).headers.get("x-route"),
      "head only",
    );
    assert.equal((await send(linked, "/only")).status, 404);
  });

  it("throws Hono's error once the application has answered a request", async () => {
    const linked = new HonoLinker().link([echo("GET", "/a")]);
    await send(linked, "/a");
    assert.throws(() => linked.mount(echo("GET", "/b")), {
      message: /Can not add a route since the matcher is already built/,
    });
  });

  it("serves the routes ChoWeb mounts, under the middlewares of Hono", async () => {
    class App {}
    Module({})(App);
    const hono = new Hono();
    hono.use(async (ctx, next) => {
      await next();
      ctx.header("x-hono", "yes");
    });
    const app = await ChoWeb.create(App, {
      linker: new HonoLinker(hono),
      prefix: "api",
    });
    app.mount("GET", "docs/:page", (ctx) => ({
      page: ctx.params.page,
      native: typeof (ctx.native as { req?: unknown }).req,
    }));

    const response = await send(app, "/docs/intro");
    assert.deepEqual(await response.json(), {
      page: "intro",
      native: "object",
    });
    assert.equal(response.headers.get("x-hono"), "yes");
    assert.equal((await send(app, "/api/docs/intro")).status, 404);
    assert.deepEqual(app.routes.map((r) => r.path), ["/docs/:page"]);
  });
});

describe("HonoLinker, HEAD and OPTIONS with ChoWeb", () => {
  it("serves @Head and @Options handlers", async () => {
    class Files {
      get() {
        return { name: "report" };
      }
      stat() {
        return new Response("no body", { headers: { "x-size": "42" } });
      }
      options() {
        return new Response(null, { status: 204, headers: { allow: "GET" } });
      }
    }
    legacy(Get(":name"), Files, "get");
    legacy(Head(":name"), Files, "stat");
    legacy(Options(":name"), Files, "options");
    Controller({ route: "files" })(Files);
    class App {}
    Module({ controllers: [Files] })(App);
    const app = await ChoWeb.create(App, { linker: new HonoLinker() });

    const head = await send(app, "/files/report", "HEAD");
    assert.equal(head.headers.get("x-size"), "42");
    assert.equal(await head.text(), "");
    assert.deepEqual(await (await send(app, "/files/report")).json(), {
      name: "report",
    });
    const options = await send(app, "/files/report", "OPTIONS");
    assert.deepEqual(
      [options.status, options.headers.get("allow")],
      [204, "GET"],
    );
  });
});

describe("HonoLinker, with ChoWeb", () => {
  /** `GET users`, `GET users/:id` and `POST users`, behind a middleware. */
  function users_app() {
    const stamp: ChoWebMiddlewareFn = async (_ctx, next) => {
      const response = await next();
      response.headers.set("x-stamp", "1");
      return response;
    };
    class Users {
      prefix = "user-";
      list() {
        return [1, 2];
      }
      get(ctx: ChoWebContext) {
        return {
          id: this.prefix + ctx.params.id,
          hono: typeof (ctx.native as { req: { path: string } }).req.path,
        };
      }
      create() {
        throw new Error("read only");
      }
    }
    legacy(Get(""), Users, "list");
    legacy(Get(":id"), Users, "get");
    legacy(Post(""), Users, "create");
    Controller({ route: "users" })(Users);
    Middlewares(stamp)(Users);
    Catch((error) => new Response((error as Error).message, { status: 405 }))(
      Users,
    );
    class App {}
    Module({ route: "v1", controllers: [Users] })(App);
    return App;
  }

  it("serves an application end to end, with the global prefix", async () => {
    const app = await ChoWeb.create(users_app(), {
      linker: new HonoLinker(),
      prefix: "api",
    });
    assert.ok(app.linked.instance instanceof Hono);

    const list = await send(app, "/api/v1/users");
    assert.deepEqual(await list.json(), [1, 2]);
    assert.equal(list.headers.get("x-stamp"), "1");
    assert.deepEqual(await (await send(app, "/api/v1/users/42")).json(), {
      id: "user-42",
      hono: "string",
    });
    const failed = await send(app, "/api/v1/users", "POST");
    assert.deepEqual([failed.status, await failed.text()], [405, "read only"]);
    assert.equal((await send(app, "/v1/users")).status, 404);
  });

  it("registers the routes on a given Hono app, after its middlewares", async () => {
    const hono = new Hono();
    hono.use(cors({ origin: "https://example.com" }));
    hono.notFound((ctx) => ctx.text("nothing here", 404));
    const app = await ChoWeb.create(users_app(), {
      linker: new HonoLinker(hono),
    });

    assert.equal(app.linked.instance, hono);
    const list = await app.handler(
      new Request("http://localhost/v1/users", {
        headers: { origin: "https://example.com" },
      }),
    );
    assert.deepEqual(await list.json(), [1, 2]);
    assert.equal(
      list.headers.get("access-control-allow-origin"),
      "https://example.com",
    );
    assert.equal(await (await send(app, "/nope")).text(), "nothing here");
  });
});

describe("HonoLinker, handler arguments", () => {
  it("gives a handler its path parameters, its query and its body", async () => {
    class Users {
      update(
        id: string,
        notify: string | undefined,
        body: unknown,
        ctx: ChoWebContext,
      ) {
        return {
          id,
          notify,
          body,
          hono: typeof (ctx.native as { req: { path: string } }).req.path,
        };
      }
    }
    legacy(Post(":id"), Users, "update");
    legacy(loose(Args(Param("id"), Query("notify"), Body())), Users, "update");
    Controller({ route: "users" })(Users);
    class App {}
    Module({ controllers: [Users] })(App);
    const app = await ChoWeb.create(App, { linker: new HonoLinker() });

    const response = await app.handler(
      new Request("http://localhost/users/a%20b?notify=1", {
        method: "POST",
        body: '{"name":"Ada"}',
      }),
    );
    assert.deepEqual(await response.json(), {
      id: "a b",
      notify: "1",
      body: { name: "Ada" },
      hono: "string",
    });
  });
});

describe("fromHono", () => {
  type Class = new () => object;

  /** A controller with `GET x` and `OPTIONS x`, which answer with what `handler` returns. */
  function controller(
    handler: (ctx: ChoWebContext) => unknown,
    ...middlewares: ChoWebMiddlewareFn[]
  ) {
    class Ctrl {
      run(ctx: ChoWebContext) {
        return handler(ctx);
      }
      options(ctx: ChoWebContext) {
        return handler(ctx);
      }
    }
    legacy(Get(""), Ctrl, "run");
    legacy(Options(""), Ctrl, "options");
    Controller({ route: "x" })(Ctrl);
    if (middlewares.length > 0) {
      Middlewares(...middlewares)(Ctrl);
    }
    return Ctrl;
  }

  /** The application of one controller, on Hono. */
  function create(ctrl: Class, hono = new Hono()) {
    class App {}
    Module({ controllers: [ctrl] })(App);
    return ChoWeb.create(App, { linker: new HonoLinker(hono) });
  }

  const get = (app: ChoWeb<unknown>, init: RequestInit = {}) =>
    app.handler(new Request("http://localhost/x", init));

  it("runs a Hono middleware that adds headers to the response", async () => {
    const app = await create(
      controller(
        () => ({ ok: true }),
        fromHono(cors({ origin: "https://example.com" })),
        fromHono(secureHeaders()),
      ),
    );
    const response = await get(app, {
      headers: { origin: "https://example.com" },
    });
    assert.deepEqual(await response.json(), { ok: true });
    // Bun adds a charset to the content type of a JSON response
    assert.match(
      response.headers.get("content-type") ?? "",
      /^application\/json/,
    );
    assert.equal(
      response.headers.get("access-control-allow-origin"),
      "https://example.com",
    );
    assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN");
  });

  it("keeps the headers of a middleware of the Hono application, when a Hono middleware answers before the handler", async () => {
    // CORS for the whole application, and a route that needs a password: a
    // browser reads the 401 only when it has the CORS headers.
    const answers = async (middleware: MiddlewareHandler) => {
      let called = 0;
      const hono = new Hono();
      hono.use(cors({ origin: "https://example.com", credentials: true }));
      const app = await create(
        controller(() => void called++, fromHono(middleware)),
        hono,
      );
      const response = await get(app, {
        headers: { origin: "https://example.com" },
      });
      return [
        response.status,
        response.headers.get("access-control-allow-origin"),
        response.headers.get("access-control-allow-credentials"),
        response.headers.get("www-authenticate") ??
          response.headers.get("x-own"),
        await response.text(),
        called,
      ];
    };
    // an HTTPException
    assert.deepEqual(
      await answers(basicAuth({ username: "ada", password: "secret" })),
      [
        401,
        "https://example.com",
        "true",
        'Basic realm="Secure Area"',
        "Unauthorized",
        0,
      ],
    );
    // a Response
    assert.deepEqual(
      await answers(() =>
        Promise.resolve(
          new Response("no", { status: 403, headers: { "x-own": "kept" } }),
        )
      ),
      [403, "https://example.com", "true", "kept", "no", 0],
    );
  });

  it("lets a Hono middleware answer by itself", async () => {
    let called = 0;
    const app = await create(
      controller(
        () => ++called,
        fromHono(cors({ origin: "https://example.com" })),
      ),
    );
    // a CORS preflight request: answered by the middleware, not the handler
    const preflight = await get(app, {
      method: "OPTIONS",
      headers: {
        origin: "https://example.com",
        "access-control-request-method": "GET",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(
      preflight.headers.get("access-control-allow-origin"),
      "https://example.com",
    );
    assert.equal(called, 0);
  });

  it("answers an HTTPException with its response, as Hono does", async () => {
    const caught: unknown[] = [];
    const ctrl = controller(
      () => "secret",
      fromHono(basicAuth({ username: "ada", password: "pw" })),
    );
    Catch((error) => {
      caught.push(error);
      return new Response("caught", { status: 500 });
    })(ctrl);
    const app = await create(ctrl);

    const refused = await get(app);
    assert.equal(refused.status, 401);
    assert.match(refused.headers.get("www-authenticate") ?? "", /^Basic/);
    const allowed = await get(app, {
      headers: { authorization: `Basic ${btoa("ada:pw")}` },
    });
    assert.deepEqual([allowed.status, await allowed.text()], [200, "secret"]);
    // the exception is a response: the error handler never saw it
    assert.deepEqual(caught, []);
  });

  it("answers an HttpError of a handler or of a middleware, before Hono sees an error", async () => {
    const hono = new Hono();
    const seen: unknown[] = [];
    hono.onError((error) => {
      seen.push(error);
      return new Response("hono", { status: 500 });
    });
    const refused = controller(() => {
      throw new HttpError(404, "no such thing", {
        headers: { "x-reason": "missing" },
      });
    });
    const response = await get(await create(refused, hono));
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("x-reason"), "missing");
    assert.deepEqual(await response.json(), { error: "no such thing" });

    const guard: ChoWebMiddlewareFn = () => {
      throw new HttpError(401);
    };
    const guarded = await get(await create(controller(() => "never", guard)));
    assert.deepEqual([guarded.status, await guarded.json()], [401, {
      error: "Unauthorized",
    }]);

    // A HEAD request is answered by the GET route, without the body.
    const head = await get(await create(refused, new Hono()), {
      method: "HEAD",
    });
    assert.deepEqual([head.status, await head.text()], [404, ""]);
    assert.deepEqual(seen, []);
  });

  it("gives other errors of the middleware to the CHO error handlers", async () => {
    const failing: MiddlewareHandler = () => {
      throw new Error("broken middleware");
    };
    const ctrl = controller(() => "never", fromHono(failing));
    Catch((error) =>
      new Response(`caught: ${(error as Error).message}`, { status: 502 })
    )(ctrl);
    const response = await get(await create(ctrl));
    assert.deepEqual([response.status, await response.text()], [
      502,
      "caught: broken middleware",
    ]);
  });

  it("refuses to run on another adapter", async () => {
    const pass: MiddlewareHandler = (_c, next) => next();
    const ctrl = controller(() => "never", fromHono(pass));
    Catch((error) => {
      const { code, message } = error as { code?: string; message: string };
      return new Response(`${code}: ${message}`, { status: 500 });
    })(ctrl);
    class App {}
    Module({ controllers: [ctrl] })(App);
    // a linker with no Hono context: `ctx.native` is undefined
    const app = await ChoWeb.create(App, {
      linker: {
        link: (routes) => ({
          instance: routes,
          handler: (req) => routes[0]!.handle(req, {}),
          mount: () => {},
        }),
      },
    });
    const response = await app.handler(new Request("http://localhost/x"));
    assert.equal(
      await response.text(),
      "CHO_HONO_WRONG_ADAPTER: fromHono(): a Hono middleware runs on the Hono adapter only: create the application with a HonoLinker",
    );
  });

  it("lets a Hono middleware read and replace the response after next()", async () => {
    const seen: string[] = [];
    const wrap: MiddlewareHandler = async (c, next) => {
      seen.push(`before ${c.req.path}`);
      await next();
      seen.push(`after ${c.res.status} ${await c.res.clone().text()}`);
      c.res = new Response(`wrapped(${await c.res.text()})`, { status: 201 });
    };
    const app = await create(controller(() => "inner", fromHono(wrap)));
    const response = await get(app);
    assert.deepEqual([response.status, await response.text()], [
      201,
      "wrapped(inner)",
    ]);
    assert.deepEqual(seen, ["before /x", "after 200 inner"]);
  });

  it("runs an ETag middleware: a conditional request is answered 304", async () => {
    const app = await create(controller(() => "content", fromHono(etag())));
    const first = await get(app);
    const tag = first.headers.get("etag");
    assert.ok(tag);
    assert.equal(await first.text(), "content");
    const second = await get(app, { headers: { "if-none-match": tag } });
    assert.deepEqual([second.status, await second.text()], [304, ""]);
  });

  it("shares the Hono context with the handler", async () => {
    const login: MiddlewareHandler = async (c, next) => {
      c.set("user", "ada");
      await next();
    };
    const app = await create(
      controller(
        (ctx) => ({ user: (ctx.native as Context).get("user") }),
        fromHono(login),
      ),
    );
    assert.deepEqual(await (await get(app)).json(), { user: "ada" });
  });

  it("keeps its place among the CHO middlewares", async () => {
    const seen: string[] = [];
    const cho = (name: string): ChoWebMiddlewareFn => async (_ctx, next) => {
      seen.push(`${name} in`);
      const response = await next();
      seen.push(`${name} out`);
      // a new response: what the outer middleware returns is what is sent
      return new Response(`${name}(${await response.text()})`, response);
    };
    const hono = (name: string): MiddlewareHandler => async (c, next) => {
      seen.push(`${name} in`);
      await next();
      seen.push(`${name} out`);
      c.header(`x-${name}`, "1");
    };
    const app = await create(
      controller(
        () => "handler",
        cho("a"),
        fromHono(hono("b")),
        cho("c"),
        fromHono(hono("d")),
      ),
    );
    const response = await get(app);
    assert.equal(await response.text(), "a(c(handler))");
    assert.deepEqual(
      [response.headers.get("x-b"), response.headers.get("x-d")],
      ["1", "1"],
    );
    assert.deepEqual(seen, [
      "a in",
      "b in",
      "c in",
      "d in",
      "d out",
      "c out",
      "b out",
      "a out",
    ]);
  });

  it("keeps the cookies of the handler's response", async () => {
    const app = await create(
      controller(
        () =>
          new Response("ok", {
            headers: [["set-cookie", "a=1"], ["set-cookie", "b=2"]],
          }),
        fromHono(cors()),
      ),
    );
    const response = await get(app, { headers: { origin: "https://a.b" } });
    assert.deepEqual(response.headers.getSetCookie(), ["a=1", "b=2"]);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
  });

  it("works under the middlewares of the Hono application itself", async () => {
    const hono = new Hono();
    hono.use(async (c, next) => {
      await next();
      c.header("x-app", String(c.res.status));
    });
    const app = await create(
      controller(() => "ok", fromHono(secureHeaders())),
      hono,
    );
    const response = await get(app);
    assert.equal(response.headers.get("x-app"), "200");
    assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(await response.text(), "ok");
  });

  it("fails a middleware that neither answers nor calls next", async () => {
    const silent: MiddlewareHandler = () => Promise.resolve();
    const ctrl = controller(() => "never", fromHono(silent));
    Catch((error) => new Response((error as Error).message, { status: 500 }))(
      ctrl,
    );
    const response = await get(await create(ctrl));
    assert.match(
      await response.text(),
      /returned no response: return a Response or call next\(\)/,
    );
  });

  it("keeps a thrown HTTPException out of the context of later requests", async () => {
    let fail = true;
    const sometimes: MiddlewareHandler = async (_c, next) => {
      if (fail) {
        throw new HTTPException(418, { message: "teapot" });
      }
      await next();
    };
    const app = await create(controller(() => "ok", fromHono(sometimes)));
    assert.equal((await get(app)).status, 418);
    fail = false;
    const response = await get(app);
    assert.deepEqual([response.status, await response.text()], [200, "ok"]);
  });

  it("refuses to run on another adapter", async () => {
    const ctrl = controller(() => "never", fromHono(cors()));
    Catch((error) => new Response((error as Error).message, { status: 500 }))(
      ctrl,
    );
    class App {}
    Module({ controllers: [ctrl] })(App);
    // a linker with no Hono context: `ctx.native` is undefined
    const app = await ChoWeb.create(App, {
      linker: {
        link: (routes) => ({
          instance: routes,
          handler: (req) => routes[0]!.handle(req),
          mount: () => {},
        }),
      },
    });
    assert.equal(
      await (await get(app)).text(),
      "fromHono(): a Hono middleware runs on the Hono adapter only: create the application with a HonoLinker",
    );
  });
});

/** Read the events of a stream, one at a time, as they were written. */
function events_of(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return async (): Promise<string | undefined> => {
    while (!text.includes("\n\n")) {
      const { done, value } = await reader.read();
      if (done) {
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
    const end = text.indexOf("\n\n") + 2;
    const event = text.slice(0, end);
    text = text.slice(end);
    return event;
  };
}

/**
 * An application with `GET feed/events`, a stream that sends one event, then
 * waits for the client to go away. `ended` resolves, when the iteration is
 * ended, to whether the signal of the request was aborted.
 */
function feed_app() {
  const ended = Promise.withResolvers<boolean>();
  let started = 0;
  class Feed {
    async *events(ctx: ChoWebContext) {
      started++;
      try {
        yield { event: "first", data: { n: 1 } };
        await new Promise((resolve) =>
          ctx.req.signal.addEventListener("abort", resolve)
        );
      } finally {
        ended.resolve(ctx.req.signal.aborted);
      }
    }
    async *short() {
      yield "one";
      yield "two";
    }
  }
  legacy(loose(Sse("events")), Feed, "events");
  legacy(loose(Sse("short")), Feed, "short");
  Controller({ route: "feed" })(Feed);
  class App {}
  Module({ controllers: [Feed] })(App);
  return { App, ended: ended.promise, started: () => started };
}

describe("HonoLinker, server-sent events", () => {
  it("sends the events of an @Sse handler as they come, over a connection", {
    // `serve` has no server on Cloudflare Workers.
    skip: !["deno", "node", "bun"].includes(engine()) &&
      "this runtime has no server",
  }, async () => {
    const { App, ended, started } = feed_app();
    const app = await ChoWeb.create(App, { linker: new HonoLinker() });
    const server = await serve(app.handler, { port: 0, hostname: "127.0.0.1" });
    try {
      const url = `http://127.0.0.1:${server.port}/feed/events`;
      // a HEAD request gets the headers, and reads no event
      const head = await fetch(url, { method: "HEAD" });
      assert.equal(head.headers.get("content-type"), "text/event-stream");
      assert.equal(await head.text(), "");
      assert.equal(started(), 0);

      const client = new AbortController();
      const response = await fetch(url, { signal: client.signal });
      assert.equal(response.headers.get("content-type"), "text/event-stream");
      // read while the handler is still waiting: nothing is held back
      assert.equal(
        await events_of(response)(),
        'event: first\ndata: {"n":1}\n\n',
      );
      // the client goes away: the iteration is ended, the signal aborted
      client.abort();
      assert.equal(await ended, true);
    } finally {
      await server.close();
    }
  });

  it("answers a whole stream through app.handler", async () => {
    const app = await ChoWeb.create(feed_app().App, {
      linker: new HonoLinker(),
    });
    const response = await send(app, "/feed/short");
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(await response.text(), "data: one\n\ndata: two\n\n");
  });
});

describe("HonoLinker, WebSockets", () => {
  /** An application with a socket at `chat/:room`, behind a Hono middleware. */
  function chat_app() {
    const seen: unknown[] = [];
    class Chat {
      join(room: string) {
        return `joined ${room}`;
      }
      message(data: string, socket: ChoWebSocket) {
        seen.push([socket.ctx.params.room, data]);
        return `echo ${data}`;
      }
    }
    legacy(Ws(":room"), Chat, "join");
    legacy(loose(Args(Param("room"))), Chat, "join");
    legacy(loose(WsMessage()), Chat, "message");
    loose(Controller)({ route: "chat" })(Chat);
    class App {}
    loose(Module)({ controllers: [Chat] })(App);
    const hono = new Hono();
    // A Hono middleware around every route, as an application has.
    hono.use(secureHeaders());
    return { App, hono, seen };
  }

  it("gives the upgrade a route accepted, through Hono and its middlewares", async () => {
    const { App, hono, seen } = chat_app();
    const app = await ChoWeb.create(App, { linker: new HonoLinker(hono) });
    const upgrade = await app.upgrade(
      new Request("http://localhost/chat/lobby", {
        headers: { upgrade: "websocket" },
      }),
    );
    assert.ok(!(upgrade instanceof Response));
    // what the Hono middleware added is for the 101
    assert.equal(upgrade.headers.get("x-content-type-options"), "nosniff");
    const sent: unknown[] = [];
    const events = upgrade.accept({
      send: (data) => void sent.push(data),
      close() {},
      native: undefined,
    });
    events.message("hi");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(sent, ["joined lobby", "echo hi"]);
    assert.deepEqual(seen, [["lobby", "hi"]]);
    // and a request that does not ask for it
    const plain = await send(app, "/chat/lobby");
    assert.equal(plain.status, 426);
  });

  it("opens a socket over a connection", {
    skip: !["deno", "node", "bun"].includes(engine()) &&
      "this runtime has no server",
  }, async () => {
    const { App, hono } = chat_app();
    const app = await ChoWeb.create(App, { linker: new HonoLinker(hono) });
    const server = await serve(app, { port: 0, hostname: "127.0.0.1" });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/chat/kitchen`);
      const received: unknown[] = [];
      const done = new Promise<void>((resolve, reject) => {
        ws.onerror = () => reject(new Error("the socket failed"));
        ws.onmessage = (event) => {
          received.push(event.data);
          if (received.length === 1) {
            ws.send("hi");
          } else {
            ws.close();
          }
        };
        ws.onclose = () => resolve();
      });
      await done;
      assert.deepEqual(received, ["joined kitchen", "echo hi"]);
    } finally {
      await server.close();
      await app.close();
    }
  });
});
