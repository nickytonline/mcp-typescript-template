/**
 * Watches the Events extension work against a running server, using the SDK's
 * own client. Start the server first (`npm run dev`), then:
 *
 *   npm run demo:events                      # poll and push
 *   npm run demo:events -- --webhook         # also webhook (see below)
 *
 * Webhook delivery needs a caller identity. This template has no auth, so
 * start the server with a development principal and trust the receiver:
 *
 *   EVENTS_WEBHOOK_PRINCIPAL=demo EVENTS_TRUSTED_ORIGINS=http://127.0.0.1:8599 npm run dev
 */
import { createServer } from "node:http";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  EventsClientExtension,
  type EventSubscription,
} from "@modelcontextprotocol/client/ext/events";
import { Schema } from "effect";

const RECEIVER_PORT = 8599;
const WEBHOOK_URL = `http://127.0.0.1:${RECEIVER_PORT}/hook`;
const url = new URL(process.argv[2] ?? "http://127.0.0.1:3000/mcp");
const useWebhook = process.argv.includes("--webhook");

const JobStarted = Schema.Struct({ jobId: Schema.String });

const events = new EventsClientExtension(
  useWebhook
    ? { pollIntervalFloorMs: 250, webhook: { url: WEBHOOK_URL } }
    : { pollIntervalFloorMs: 250 },
);

const client = new Client(
  { name: "events-demo", version: "1.0.0" },
  { versionNegotiation: { mode: "auto" }, extensions: [events] },
);

await client.connect(new StreamableHTTPClientTransport(url));

const receiver = useWebhook ? await startReceiver() : undefined;
const watchers: Promise<void>[] = [];
const subscriptions: EventSubscription[] = [];

function watch(label: string, subscription: EventSubscription): void {
  subscriptions.push(subscription);
  watchers.push(
    (async () => {
      for await (const event of subscription) {
        console.log(
          `[${label}] ${event.name}`,
          JSON.stringify(event.data),
          `(${subscription.deliveryMode})`,
        );
      }
    })(),
  );
}

async function startReceiver() {
  const handle = events.createWebhookHandler();

  const server = createServer((req, res) => {
    void (async () => {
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
          method: "POST",
          headers,
          body: Buffer.concat(chunks),
        }),
      );

      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    })();
  });

  await new Promise<void>((resolve) => {
    server.listen(RECEIVER_PORT, "127.0.0.1", resolve);
  });

  return server;
}

const { events: offered } = await events.list();

for (const type of offered) {
  console.log(`offered: ${type.name} by ${type.delivery.join(", ")}`);
}

// One subscription per delivery mode. With --webhook the default is webhook.
if (useWebhook) {
  watch("webhook", await events.subscribe({ name: "ping.received" }));
} else {
  for (const delivery of ["poll", "push"] as const) {
    watch(
      delivery,
      await events.subscribe({ name: "ping.received", delivery }),
    );
  }
}

// timer.tick fires every 5 s on its own while subscribed.
watch("tick", await events.subscribe({ name: "timer.tick" }));

// A job, then a subscription filtered to just that job.
const job = Schema.decodeUnknownSync(JobStarted)(
  (
    await client.callTool({
      name: "start_job",
      arguments: { durationMs: 3000 },
    })
  ).structuredContent,
);

console.log(`job ${job.jobId} started; it completes in 3 s`);

watch(
  "job",
  await events.subscribe({
    name: "job.updated",
    arguments: { jobId: job.jobId },
  }),
);

await client.callTool({ name: "ping", arguments: { message: "hello events" } });

await new Promise((resolve) => setTimeout(resolve, 12_000));

await Promise.all(subscriptions.map((subscription) => subscription.cancel()));

await Promise.all(watchers);

await client.close();

receiver?.close();
