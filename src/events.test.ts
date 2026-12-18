import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  EventsClientExtension,
  type EventSubscription,
} from "@modelcontextprotocol/client/ext/events";
import { Schema } from "effect";
import { createApp } from "./app.ts";
import { createExampleEvents, type ExampleEventsSettings } from "./events.ts";

const TcpAddress = Schema.Struct({
  port: Schema.Number,
  address: Schema.String,
});

const JobStartResult = Schema.Struct({ jobId: Schema.String });

const StatusResult = Schema.Struct({
  eventTypes: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      poll: Schema.Number,
      push: Schema.Number,
      webhook: Schema.Number,
    }),
  ),
});

const EVENT_TIMEOUT_MS = 5_000;

type Cleanup = () => Promise<void>;

const cleanups: Cleanup[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function listen(server: HttpServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();

      if (!Schema.is(TcpAddress)(address)) {
        reject(new Error("expected the HTTP server to have a TCP address"));

        return;
      }

      resolve(address.port);
    });
  });
}

function close(server: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

/** Serves the real app, with its own events, on an ephemeral port. */
async function startApp(settings: ExampleEventsSettings = {}) {
  const events = createExampleEvents({
    checkIntervalMs: 25,
    defaultNextPollMs: 25,
    ...settings,
  });

  const { app, handler } = createApp(events);
  const httpServer = createServer(app);
  const port = await listen(httpServer);

  cleanups.push(async () => {
    await handler.close();
    await close(httpServer);
  });

  return { url: new URL(`http://127.0.0.1:${port}/mcp`) };
}

/** Connects the SDK's own client, with the Events client extension. */
async function connect(
  url: URL,
  extension = new EventsClientExtension({ pollIntervalFloorMs: 25 }),
) {
  const client = new Client(
    { name: "events-test", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" }, extensions: [extension] },
  );

  await client.connect(new StreamableHTTPClientTransport(url));
  cleanups.push(() => client.close());

  return { client, events: extension };
}

/** Reads the next `count` events, failing instead of hanging if they never arrive. */
async function take<T extends Record<string, unknown>>(
  subscription: EventSubscription<T>,
  count: number,
) {
  const received: T[] = [];

  const read = (async () => {
    for await (const event of subscription) {
      received.push(event.data);

      if (received.length === count) break;
    }
  })();

  let timer: NodeJS.Timeout | undefined;

  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out waiting for ${count} events`)),
      EVENT_TIMEOUT_MS,
    );
  });

  try {
    await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }

  return received;
}

/** Serves the client's webhook receiver over plain HTTP on loopback. */
async function startReceiver(handle: (request: Request) => Promise<Response>) {
  const httpServer = createServer((req, res) => {
    void forward(handle, req, res);
  });

  const port = await listen(httpServer);

  cleanups.push(() => close(httpServer));

  return {
    origin: `http://127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/hook`,
  };
}

async function forward(
  handle: (request: Request) => Promise<Response>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const chunks: Buffer[] = [];

  for await (const chunk of req) chunks.push(Buffer.from(chunk));

  const headers = new Headers();

  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
  }

  const response = await handle(
    new Request(`http://127.0.0.1${req.url ?? "/"}`, {
      method: req.method ?? "POST",
      headers,
      body: Buffer.concat(chunks),
    }),
  );

  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}

describe("events extension", () => {
  it("lists the event types over poll and push, and no webhook without a principal", async () => {
    const { url } = await startApp();
    const { events } = await connect(url);

    const { events: types } = await events.list();

    expect(types.map((type) => type.name).sort()).toEqual([
      "job.updated",
      "ping.received",
      "test.message",
      "timer.tick",
    ]);

    for (const type of types) {
      expect(type.delivery).toEqual(["poll", "push"]);
    }
  });

  it("is advertised next to the skills extension", async () => {
    const { url } = await startApp();
    const { client } = await connect(url);

    expect(client.getServerCapabilities()?.extensions).toMatchObject({
      "io.modelcontextprotocol/events": {},
      "io.modelcontextprotocol/skills": {},
    });
  });

  for (const delivery of ["poll", "push"] as const) {
    it(`delivers ping.received events in order by ${delivery}`, async () => {
      const { url } = await startApp();
      const { client, events } = await connect(url);

      const subscription = await events.subscribe({
        name: "ping.received",
        delivery,
      });

      expect(subscription.deliveryMode).toBe(delivery);

      await client.callTool({ name: "ping", arguments: {} });
      await client.callTool({ name: "ping", arguments: { message: "second" } });

      expect(await take(subscription, 2)).toEqual([
        { reply: "PONG" },
        { reply: "second" },
      ]);

      await subscription.cancel();
    });
  }

  for (const delivery of ["poll", "push"] as const) {
    it(`emits timer.tick on its own by ${delivery}, with no tool call`, async () => {
      const { url } = await startApp({ tickIntervalMs: 25 });
      const { events } = await connect(url);

      const subscription = await events.subscribe<{ tick: number }>({
        name: "timer.tick",
        delivery,
      });

      const [first, second] = await take(subscription, 2);

      expect(first?.tick).toBeGreaterThan(0);
      expect(second?.tick).toBe((first?.tick ?? 0) + 1);

      await subscription.cancel();
    });
  }

  it("emits test.message on demand and filters by topic", async () => {
    const { url } = await startApp();
    const { client, events } = await connect(url);

    const subscription = await events.subscribe<{
      message: string;
      topic?: string;
    }>({ name: "test.message", arguments: { topic: "wanted" } });

    // The first message is for another topic, so the filter drops it.
    await client.callTool({
      name: "emit_test_event",
      arguments: { message: "skipped", topic: "other" },
    });

    const sent = await client.callTool({
      name: "emit_test_event",
      arguments: { message: "hello", topic: "wanted" },
    });

    expect(sent.structuredContent).toMatchObject({ subscriptions: 1 });
    expect(await take(subscription, 1)).toEqual([
      { message: "hello", topic: "wanted" },
    ]);

    await subscription.cancel();
  });

  it("reports an empty subscriber count when nobody is listening", async () => {
    const { url } = await startApp();
    const { client } = await connect(url);

    const sent = await client.callTool({
      name: "emit_test_event",
      arguments: { message: "into the void" },
    });

    expect(sent.structuredContent).toMatchObject({ subscriptions: 0 });
  });

  it("shows open subscriptions in events_status and ends them with end_subscriptions", async () => {
    const { url } = await startApp();
    const { client, events } = await connect(url);

    const subscription = await events.subscribe({
      name: "test.message",
      delivery: "push",
    });

    const status = async () =>
      Schema.decodeUnknownSync(StatusResult)(
        (await client.callTool({ name: "events_status", arguments: {} }))
          .structuredContent,
      ).eventTypes.find((type) => type.name === "test.message");

    expect(await status()).toMatchObject({ push: 1, poll: 0, webhook: 0 });

    const ended = await client.callTool({
      name: "end_subscriptions",
      arguments: { name: "test.message" },
    });

    expect(ended.structuredContent).toEqual({ ended: ["test.message"] });
    // The server ended it, so the subscriber's loop fails with the error.
    await expect(take(subscription, 1)).rejects.toThrow();
    await vi.waitFor(async () => {
      expect(await status()).toMatchObject({ push: 0 });
    });
  });

  it("filters job.updated by jobId and reports completion after the delay", async () => {
    const { url } = await startApp();
    const { client, events } = await connect(url);

    const watched = await client.callTool({
      name: "start_job",
      arguments: { durationMs: 300 },
    });

    const { jobId } = Schema.decodeUnknownSync(JobStartResult)(
      watched.structuredContent,
    );

    const subscription = await events.subscribe({
      name: "job.updated",
      arguments: { jobId },
    });

    // This job finishes first. A subscription that ignored the filter would
    // receive its update before the watched job completes.
    await client.callTool({ name: "start_job", arguments: { durationMs: 10 } });

    expect(await take(subscription, 1)).toEqual([
      { jobId, status: "completed" },
    ]);

    await subscription.cancel();
  });

  it("delivers by webhook once a development principal is configured", async () => {
    // The receiver's URL is only known once it listens, so build the client
    // extension that needs it afterwards and mount the handler through a hole.
    let mounted: ((request: Request) => Promise<Response>) | undefined;

    const receiver = await startReceiver((request) => {
      if (!mounted) throw new Error("receiver is not ready");

      return mounted(request);
    });

    const webhookExtension = new EventsClientExtension({
      pollIntervalFloorMs: 25,
      webhook: { url: receiver.url },
    });

    mounted = webhookExtension.createWebhookHandler();

    const { url } = await startApp({
      webhookPrincipal: "dev-user",
      trustedOrigins: [receiver.origin],
    });

    const { client, events } = await connect(url, webhookExtension);

    const { events: types } = await events.list();

    expect(types.every((type) => type.delivery.includes("webhook"))).toBe(true);

    const subscription = await events.subscribe({ name: "ping.received" });

    expect(subscription.deliveryMode).toBe("webhook");

    await client.callTool({ name: "ping", arguments: { message: "hooked" } });

    expect(await take(subscription, 1)).toEqual([{ reply: "hooked" }]);

    await subscription.cancel();
  });
});
