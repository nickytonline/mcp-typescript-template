import {
  type EventContext,
  EventsError,
  EventsExtension,
  type EventHandle,
  type EventResult,
  type EventsOptions,
} from "@modelcontextprotocol/server/ext/events";
import { nodeWebhookSender } from "@modelcontextprotocol/server/ext/events/node";
import { Effect, Schema } from "effect";
import { getConfig } from "./config.ts";
import { toMcpSchema } from "./lib/mcp-schema.ts";
import { runMcpEffect } from "./lib/utils.ts";
import { logger } from "./logger.ts";

/**
 * Example of the MCP Events extension (`io.modelcontextprotocol/events`,
 * protocol revision 2026-07-28 or later), served with the SDK's
 * `EventsExtension`.
 * https://modelcontextprotocol.io/extensions/events/overview
 *
 * Clients subscribe to an event type by poll (`events/poll`), push
 * (`events/stream`) or webhook (`events/subscribe`). The SDK runs all three
 * from the one definition below, and the server stays stateless per request:
 * one shared `EventsExtension` serves every per-request `McpServer`.
 *
 * Two event types show the two ways to feed it:
 * - `ping.received` is a `check` type: the SDK asks `pingLog` what happened
 *   since a cursor, so clients can resume after a disconnect.
 * - `job.updated` is an emit-only type: `start_job` calls `emit()` when the
 *   job changes, and subscribers can filter by `jobId`.
 * - `timer.tick` is an emit-only type fed by a timer, so a subscriber sees
 *   events with no tool call. It only runs while someone is subscribed.
 * - `test.message` is an emit-only type for trying things out: the
 *   `emit_test_event` tool sends one on demand, with an optional topic filter.
 *
 * `events_status` and `end_subscriptions` show who is subscribed
 * (`onSubscribe` / `onUnsubscribe`) and how a server ends subscriptions
 * (`terminate()`).
 *
 * Events is experimental in the SDK and may change in a minor release.
 */

const MAX_LOGGED_PINGS = 1_000;
const WEBHOOK_TTL_MS = 30 * 60_000;

// How long poll clients wait between polls. Lower means fresher events and
// more requests; the SDK default is much longer.
const DEFAULT_NEXT_POLL_MS = 2_000;

// How often timer.tick fires while anyone is subscribed.
const DEFAULT_TICK_INTERVAL_MS = 5_000;

const PingPayloadSchema = toMcpSchema(
  Schema.Struct({
    reply: Schema.String.annotate({
      description: "What the ping tool replied with",
    }),
  }),
);

const JobArgumentsSchema = toMcpSchema(
  Schema.Struct({
    jobId: Schema.optional(
      Schema.String.annotate({
        description: "Only deliver updates for this job. Omit for every job.",
      }),
    ),
  }),
);

const JobPayloadSchema = toMcpSchema(
  Schema.Struct({
    jobId: Schema.String,
    status: Schema.Literals(["started", "completed"]),
  }),
);

const TickPayloadSchema = toMcpSchema(
  Schema.Struct({
    tick: Schema.Number.annotate({
      description: "How many ticks this server has emitted so far",
    }),
  }),
);

const TestMessageArgumentsSchema = toMcpSchema(
  Schema.Struct({
    topic: Schema.optional(
      Schema.String.annotate({
        description:
          "Only deliver messages sent to this topic. Omit for every topic.",
      }),
    ),
  }),
);

const TestMessagePayloadSchema = toMcpSchema(
  Schema.Struct({
    message: Schema.String,
    topic: Schema.optional(Schema.String),
  }),
);

type LoggedPing = {
  readonly seq: number;
  readonly reply: string;
  readonly timestamp: string;
};

/**
 * The upstream of `ping.received`: an append-only log where a cursor is the
 * `seq` of the last event a client has seen. In a real server this is your
 * database or queue, and `check` reads from it. It lives in this process, so
 * a restart empties it and clients holding an old cursor get `truncated`.
 */
class PingLog {
  #entries: LoggedPing[] = [];
  #lastSeq = 0;

  append(reply: string): void {
    this.#lastSeq += 1;
    this.#entries.push({
      seq: this.#lastSeq,
      reply,
      timestamp: new Date().toISOString(),
    });

    if (this.#entries.length > MAX_LOGGED_PINGS) this.#entries.shift();
  }

  /** The events after `cursor`; `null` starts from now. */
  read(
    cursor: string | null,
    limit: number | undefined,
  ): EventResult<{ reply: string }> {
    const now = String(this.#lastSeq);

    if (cursor === null) return { events: [], cursor: now };

    const from = Number(cursor);

    // A cursor this log never issued, such as one from before a restart:
    // start again from now and tell the client it may have missed events.
    if (!Number.isInteger(from) || from < 0 || from > this.#lastSeq) {
      return { events: [], cursor: now, truncated: true };
    }

    const oldest = this.#entries[0]?.seq ?? this.#lastSeq + 1;
    const truncated = from < oldest - 1;
    const waiting = this.#entries.filter((entry) => entry.seq > from);
    const page = waiting.slice(0, limit ?? waiting.length);
    const last = page.at(-1);

    return {
      events: page.map((entry) => ({
        eventId: `ping-${entry.seq}`,
        timestamp: entry.timestamp,
        data: { reply: entry.reply },
      })),
      cursor: last ? String(last.seq) : now,
      truncated,
      hasMore: page.length < waiting.length,
    };
  }
}

export type ExampleEventsSettings = {
  /** Development only: the one principal every caller is treated as. Turns webhook delivery on. */
  readonly webhookPrincipal?: string;
  /** Development only: webhook receiver origins exempt from the https and private-address rules. */
  readonly trustedOrigins?: readonly string[];
  readonly checkIntervalMs?: number;
  readonly defaultNextPollMs?: number;
  readonly tickIntervalMs?: number;
};

export type JobUpdate = {
  readonly jobId: string;
  readonly status: "started" | "completed";
};

/** Builds the extension, its event types, and the functions the tools use to feed them. */
export function createExampleEvents(settings: ExampleEventsSettings = {}) {
  const pingLog = new PingLog();

  const options: EventsOptions = {
    onerror: (error) => {
      void runMcpEffect(
        logger.warn({ error: error.message }, "Events extension error"),
      );
    },
  };

  // Webhook delivery needs a webhook TTL, a sender and a principal, all
  // together. A real server takes the principal from its token verifier, such
  // as `ctx.http?.authInfo?.extra?.sub`. This template has no auth, so
  // webhooks are off unless a development principal is configured.
  const { webhookPrincipal } = settings;

  if (webhookPrincipal) {
    options.webhookTtlMs = WEBHOOK_TTL_MS;
    options.webhookSender = nodeWebhookSender();
    options.getPrincipal = () => webhookPrincipal;

    if (settings.trustedOrigins?.length) {
      options.trustedOrigins = settings.trustedOrigins;
    }
  }

  if (settings.checkIntervalMs !== undefined) {
    options.checkIntervalMs = settings.checkIntervalMs;
  }

  options.defaultNextPollMs =
    settings.defaultNextPollMs ?? DEFAULT_NEXT_POLL_MS;

  const extension = new EventsExtension(options);

  // Who is subscribed, by event type and delivery mode. `onSubscribe` runs when
  // a subscription starts and `onUnsubscribe` when it ends, by request, expiry
  // or `terminate()`. A poll subscription is a lease, so it stays counted until
  // the lease expires after the client stops polling.
  const subscriptions = new Map<string, Map<string, EventContext["mode"]>>();
  const handles = new Map<string, EventHandle>();

  function subscriberCount(name: string): number {
    return subscriptions.get(name)?.size ?? 0;
  }

  function track(name: string) {
    return {
      onSubscribe: (ctx: EventContext): void => {
        const open = subscriptions.get(name) ?? new Map();

        open.set(ctx.subscriptionId, ctx.mode);
        subscriptions.set(name, open);
      },
      onUnsubscribe: (ctx: EventContext): void => {
        subscriptions.get(name)?.delete(ctx.subscriptionId);
      },
    };
  }

  handles.set(
    "ping.received",
    extension.registerEvent("ping.received", {
      description: "The ping tool was called",
      payloadSchema: PingPayloadSchema,
      check: (ctx, _args, cursor) => pingLog.read(cursor, ctx.maxEvents),
      ...track("ping.received"),
    }),
  );

  const jobUpdated = extension.registerEvent("job.updated", {
    emitOnly: true,
    description: "A job started by start_job started or completed",
    inputSchema: JobArgumentsSchema,
    payloadSchema: JobPayloadSchema,
    match: (_ctx, event, args) =>
      args.jobId === undefined || event.data.jobId === args.jobId,
    ...track("job.updated"),
  });

  handles.set("job.updated", jobUpdated);

  // timer.tick: a demo of events that arrive on their own. The timer starts
  // with the first subscription and stops with the last, so an idle server
  // runs nothing.
  const tickIntervalMs = settings.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
  const tickTracking = track("timer.tick");
  let ticks = 0;
  let tickTimer: NodeJS.Timeout | undefined;

  function startTicking(): void {
    if (tickTimer) return;

    // unref() so the timer never keeps the process alive during shutdown.
    tickTimer = setInterval(() => {
      ticks += 1;
      void runMcpEffect(
        Effect.tryPromise({
          try: () => tickEvent.emit({ data: { tick: ticks } }),
          catch: (error) => error,
        }).pipe(
          Effect.catch((error) =>
            logger.warn(
              { error: error instanceof Error ? error.message : String(error) },
              "Failed to emit timer.tick",
            ),
          ),
        ),
      );
    }, tickIntervalMs).unref();
  }

  function stopTickingWhenIdle(): void {
    if (subscriberCount("timer.tick") > 0 || !tickTimer) return;

    clearInterval(tickTimer);
    tickTimer = undefined;
  }

  const tickEvent = extension.registerEvent("timer.tick", {
    emitOnly: true,
    description: `Fires every ${tickIntervalMs / 1000} s while subscribed`,
    payloadSchema: TickPayloadSchema,
    onSubscribe: (ctx) => {
      tickTracking.onSubscribe(ctx);
      startTicking();
    },
    onUnsubscribe: (ctx) => {
      tickTracking.onUnsubscribe(ctx);
      stopTickingWhenIdle();
    },
  });

  handles.set("timer.tick", tickEvent);

  const testMessage = extension.registerEvent("test.message", {
    emitOnly: true,
    description: "A message sent with the emit_test_event tool",
    inputSchema: TestMessageArgumentsSchema,
    payloadSchema: TestMessagePayloadSchema,
    match: (_ctx, event, args) =>
      args.topic === undefined || event.data.topic === args.topic,
    ...track("test.message"),
  });

  handles.set("test.message", testMessage);

  return {
    extension,
    /** Appends to the log behind `ping.received`. */
    recordPing: (reply: string): void => pingLog.append(reply),
    /** Emits `job.updated` to every subscription whose `jobId` filter matches. */
    emitJobUpdate: (update: JobUpdate): Promise<void> =>
      jobUpdated.emit({ data: update }),
    /** Emits `test.message`, to subscriptions whose `topic` filter matches. */
    emitTestMessage: (message: string, topic?: string): Promise<void> =>
      testMessage.emit({
        data: topic === undefined ? { message } : { message, topic },
      }),
    /** The event types this server publishes. */
    eventNames: (): string[] => [...handles.keys()],
    /** Open subscriptions per event type, by delivery mode. */
    status: () =>
      [...handles.keys()].map((name) => {
        const modes = { poll: 0, push: 0, webhook: 0 };

        for (const mode of subscriptions.get(name)?.values() ?? []) {
          modes[mode] += 1;
        }

        return { name, ...modes };
      }),
    subscriberCount,
    /**
     * Ends every subscription of one event type (or of all of them) with a
     * `forbidden` error, as a server would when access is revoked. Returns the
     * event types that had subscriptions.
     */
    endSubscriptions: async (name?: string): Promise<string[]> => {
      const ended: string[] = [];

      for (const [eventName, handle] of handles) {
        if (name !== undefined && name !== eventName) continue;

        if (subscriberCount(eventName) === 0) continue;

        ended.push(eventName);
        await handle.terminate(
          new EventsError(
            "forbidden",
            "Subscriptions ended by the end_subscriptions tool",
          ),
        );
      }

      return ended;
    },
  };
}

export type ExampleEvents = ReturnType<typeof createExampleEvents>;

function settingsFromConfig(): ExampleEventsSettings {
  const config = getConfig();

  return {
    webhookPrincipal: config.EVENTS_WEBHOOK_PRINCIPAL,
    trustedOrigins: config.EVENTS_TRUSTED_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin !== ""),
  };
}

/** The process-wide instance the app and tools use by default. */
export const exampleEvents = createExampleEvents(settingsFromConfig());
