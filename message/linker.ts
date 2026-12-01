/**
 * Linkers connect the routes of an application to a broker, such as Kafka.
 * Each broker adapter, such as `@chojs/vendor-kafka`, implements
 * {@link Linker} and {@link Linked}.
 *
 * A linker does no plumbing: every {@link Route} is ready to call.
 * `@chojs/message` creates the context of a message, runs the middlewares,
 * the handler and the error handler, and makes the reply; the adapter only
 * subscribes to the topic of each route, gives it its messages, acknowledges
 * the ones that were handled and, when its broker has replies, sends the
 * {@link Reply} of a message to who asked for it.
 *
 * `@chojs/message` does not depend on any adapter: the application passes the
 * linker to `ChoMessage.create`, and the adapters depend on `@chojs/message`.
 *
 * An adapter also gives a {@link Sender}: what a `ChoMessageClient` sends
 * its messages with.
 *
 * @module
 */

// What a sender throws: the error of the other side, and of no answer.
export { isReplyError, ReplyError } from "./reply-error.ts";
export { request_error } from "./errors.ts";
export type { ChoMessageErrorCode } from "./errors.ts";
export type { ChoError } from "@chojs/core";

/** One message, as plain data: what an adapter gives to a route. */
export type Delivery = {
  /**
   * The value of the message: its bytes, or a string, which is encoded as
   * UTF-8. A message without a value has none, or `null`.
   */
  readonly value?: Uint8Array | string | null | undefined;
  /** The key of the message, when it has one. */
  readonly key?: string | undefined;
  /** The headers of the message, when it has some. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
};

/**
 * The reply of a message, as plain data: what a route gives back to an
 * adapter. It is a {@link Delivery} in the other direction.
 *
 * A handler does not make one: it returns a value, and `@chojs/message`
 * makes the reply of it (bytes and strings as they are, anything else as
 * JSON). A handler that returns a `ChoMessageReply` gives the headers.
 */
export type Reply = {
  /** The value of the reply, as bytes. */
  readonly value: Uint8Array;
  /**
   * The headers of the reply, when the handler gave some: absent otherwise.
   * An adapter whose broker has no headers for a reply ignores them.
   */
  readonly headers?: Readonly<Record<string, string>> | undefined;
};

/** A route of the application: a topic, ready to subscribe to. */
export type Route = {
  /** The full topic, global prefix included: `"staging.orders.created"`. */
  readonly topic: string;
  /** Where the route is declared, for logs: `"OrdersController.created"`. */
  readonly name: string;
  /**
   * Handle one message of the topic. It runs the route's middlewares, its
   * handler and, on an error, its error handler.
   *
   * @param delivery The message.
   * @param native The adapter's own message, if any; handlers see it as
   *   `ctx.native`.
   * @returns A promise that resolves when the message is handled: the adapter
   *   acknowledges it. It resolves with the reply of the message, when its
   *   handler returned one: an adapter whose broker has replies sends it to
   *   who asked, and any other adapter ignores it. It rejects, with the
   *   error, when the message failed: the adapter does what its broker does
   *   with such a message.
   */
  handle(delivery: Delivery, native?: unknown): Promise<Reply | undefined>;
};

/**
 * An application linked by a {@link Linker}: the adapter's own object, and
 * what connects it to the broker.
 *
 * @typeParam T The adapter's own object, such as the client of the broker.
 *
 * Adapters can return a plain object, or an instance of their own class.
 */
export interface Linked<T> {
  /** The adapter's own object. */
  readonly instance: T;

  /**
   * Connect to the broker, and subscribe to the topic of each route.
   *
   * @returns A promise that resolves once the application is subscribed, and
   *   rejects when the broker cannot be reached.
   */
  start(): Promise<void>;

  /**
   * Stop receiving messages, wait for the ones that are being handled, and
   * disconnect. It is also called when `start()` was not, or failed: it then
   * releases what was opened, such as the connection a sender made.
   */
  stop(): Promise<void>;
}

/**
 * Connects the routes of an application to a broker.
 *
 * @typeParam T The adapter's own object, such as the client of the broker.
 *
 * @example
 * ```ts
 * class MyLinker implements Linker<MyClient> {
 *   link(routes: readonly Route[]): Linked<MyClient> {
 *     const client = new MyClient();
 *     return {
 *       instance: client,
 *       start: async () => {
 *         await client.connect();
 *         for (const route of routes) {
 *           await client.subscribe(route.topic, async (message) => {
 *             try {
 *               const reply = await route.handle(
 *                 { value: message.data },
 *                 message,
 *               );
 *               await message.ack();
 *               // only for a broker that has replies
 *               if (reply && message.replyTo) {
 *                 await client.publish(message.replyTo, reply.value, {
 *                   headers: reply.headers ?? {},
 *                 });
 *               }
 *             } catch {
 *               await message.retryLater();
 *             }
 *           });
 *         }
 *       },
 *       stop: () => client.close(),
 *     };
 *   }
 * }
 *
 * const app = await ChoMessage.create(AppModule, { linker: new MyLinker() });
 * ```
 */
export interface Linker<T> {
  /**
   * Prepare the routes for a broker. It does no I/O: `ChoMessage.create`
   * calls it, and must not need a broker. {@link Linked.start} connects.
   *
   * @param routes The routes of the application, in declaration order.
   * @returns The linked application.
   */
  link(routes: readonly Route[]): Linked<T>;
}

/** The options of a request. */
export type RequestOptions = {
  /** The milliseconds to wait for the answer. Default: the adapter's. */
  readonly timeout?: number | undefined;
};

/**
 * Sends messages to a broker: what a `ChoMessageClient` is built on. Each
 * adapter gives one, made of the client of its broker.
 *
 * A {@link Delivery} is the message to send: its value, as bytes or as a
 * string, its key and its headers. A sender ignores what its broker has not
 * (a key, on NATS).
 *
 * @example
 * ```ts
 * const sender: Sender = {
 *   publish: (topic, { value }) => client.publish(topic, value),
 *   async request(topic, { value }, options) {
 *     const answer = await client.request(topic, value, options?.timeout);
 *     if (answer.error) {
 *       throw new ReplyError(answer.error.code, answer.error.text);
 *     }
 *     return { value: answer.data };
 *   },
 * };
 * ```
 */
export interface Sender {
  /**
   * Send a message that asks for no reply.
   *
   * @param topic The full topic.
   * @param delivery The message.
   * @returns A promise that resolves when the message is given to the
   *   broker, as far as its client tells.
   */
  publish(topic: string, delivery: Delivery): Promise<void>;

  /**
   * Send a message that asks for a reply, and wait for it. A sender whose
   * broker has no replies has no `request`.
   *
   * @param topic The full topic.
   * @param delivery The message.
   * @param options How long to wait.
   * @returns The reply; `undefined`, or a reply with no bytes, when it is
   *   empty.
   * @throws {ReplyError} (as a rejection) When the other side answered with
   *   an error: its code, and its description.
   * @throws {ChoError} (as a rejection) `CHO_MESSAGE_NO_RESPONDERS` when the
   *   broker says that nobody listens, and `CHO_MESSAGE_REQUEST_TIMEOUT` when
   *   no answer came in time: see `request_error`.
   */
  request?(
    topic: string,
    delivery: Delivery,
    options?: RequestOptions,
  ): Promise<Reply | undefined>;
}
