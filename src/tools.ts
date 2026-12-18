import type {
  CallToolResult,
  InputRequiredResult,
  McpServer,
  ServerContext,
} from "@modelcontextprotocol/server";
import { inputRequired, inputResponse } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { Effect, Result, Schema } from "effect";
import { type ExampleEvents, exampleEvents } from "./events.ts";
import { toMcpSchema } from "./lib/mcp-schema.ts";
import {
  createErrorResult,
  createTextResult,
  runMcpEffect,
} from "./lib/utils.ts";
import { logger } from "./logger.ts";

const ELICIT_ECHO_MESSAGE_KEY = "message";

const ElicitEchoOutputSchema = toMcpSchema(
  Schema.Struct({
    echo: Schema.NullOr(Schema.String).annotate({
      description: "The echoed message, or null if none was provided",
    }),
    reason: Schema.optional(
      Schema.String.annotate({
        description: "Why no message was echoed, when applicable",
      }),
    ),
  }),
);

const EchoInputSchema = toMcpSchema(
  Schema.Struct({
    message: Schema.String.annotate({
      description: "The message to echo back",
    }),
  }),
);

const EchoOutputSchema = toMcpSchema(
  Schema.Struct({
    echo: Schema.String.annotate({ description: "The echoed message" }),
  }),
);

const PingInputSchema = toMcpSchema(
  Schema.Struct({
    message: Schema.optional(
      Schema.String.annotate({
        description: "Optional message to reply with instead of PONG",
      }),
    ),
  }),
);

const PingOutputSchema = toMcpSchema(
  Schema.Struct({
    reply: Schema.String.annotate({
      description: "PONG, or the message that was sent",
    }),
  }),
);

const MAX_JOB_MS = 60_000;
const DEFAULT_MAX_RANDOM_JOB_MS = 10_000;

const StartJobInputSchema = toMcpSchema(
  Schema.Struct({
    durationMs: Schema.optional(
      Schema.Number.annotate({
        description: `Optional fixed job duration in milliseconds (max ${MAX_JOB_MS}). Omit for a random duration between 0 and ${DEFAULT_MAX_RANDOM_JOB_MS} ms.`,
      }),
    ),
  }),
);

const StartJobOutputSchema = toMcpSchema(
  Schema.Struct({
    jobId: Schema.String.annotate({
      description: "Handle for the job; job.* events carry the same id",
    }),
    durationMs: Schema.Number.annotate({
      description: "How long the job will take before job.completed fires",
    }),
  }),
);

const EmitTestEventInputSchema = toMcpSchema(
  Schema.Struct({
    message: Schema.String.annotate({
      description: "The message to put in the test.message event",
    }),
    topic: Schema.optional(
      Schema.String.annotate({
        description:
          "Optional topic. Subscriptions with a topic filter only receive matching messages.",
      }),
    ),
  }),
);

const EmitTestEventOutputSchema = toMcpSchema(
  Schema.Struct({
    message: Schema.String,
    topic: Schema.optional(Schema.String),
    subscriptions: Schema.Number.annotate({
      description:
        "Open test.message subscriptions when the event was emitted, before topic filters. 0 means nobody is listening.",
    }),
  }),
);

const EventsStatusOutputSchema = toMcpSchema(
  Schema.Struct({
    eventTypes: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        poll: Schema.Number,
        push: Schema.Number,
        webhook: Schema.Number,
      }),
    ).annotate({
      description: "Open subscriptions per event type, by delivery mode",
    }),
  }),
);

const EndSubscriptionsInputSchema = toMcpSchema(
  Schema.Struct({
    name: Schema.optional(
      Schema.String.annotate({
        description: "Event type to end. Omit to end every subscription.",
      }),
    ),
  }),
);

const EndSubscriptionsOutputSchema = toMcpSchema(
  Schema.Struct({
    ended: Schema.Array(Schema.String).annotate({
      description: "Event types that had subscriptions, which were ended",
    }),
  }),
);

const AcceptedElicitationSchema = Schema.Struct({
  message: Schema.String,
});

/**
 * Registers all MCP tools on the server.
 * Called once per request from getServer() in src/index.ts (the 2026-07-28
 * spec serves each request from a fresh instance — there is no per-connection
 * session to register tools once for).
 */
export function registerTools(
  server: McpServer,
  events: ExampleEvents = exampleEvents,
): void {
  server.registerTool(
    "elicit_echo",
    {
      title: "Elicit Echo",
      description: "Ask the user what they want to echo back, then echoes it",
      // `outputSchema` lets clients validate and consume `structuredContent`
      // (see createTextResult). The echo may be null when the user declines or
      // cancels, so `echo` is nullable and not required.
      // https://modelcontextprotocol.io/specification/2025-06-18/server/tools#output-schema
      outputSchema: ElicitEchoOutputSchema,
      // Annotations are untrusted hints clients use for UX/safety. This tool
      // neither mutates state nor touches the outside world.
      // https://modelcontextprotocol.io/specification/2025-06-18/server/tools#tool
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (ctx) => runMcpEffect(elicitEcho(ctx)),
  );

  server.registerTool(
    "echo",
    {
      title: "Echo",
      description: "Echo back the provided message",
      inputSchema: EchoInputSchema,
      outputSchema: EchoOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args, ctx) => runMcpEffect(echo(args, ctx)),
  );

  server.registerTool(
    "ping",
    {
      title: "Ping",
      description:
        "Redis-style PING: replies PONG, or the message you send. Also records a ping.received event for clients subscribed through the Events extension.",
      inputSchema: PingInputSchema,
      outputSchema: PingOutputSchema,
      // Publishing to the event buffer changes server state, so this tool is
      // not read-only, unlike echo.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args, ctx) => runMcpEffect(ping(args, ctx, events)),
  );

  server.registerTool(
    "start_job",
    {
      title: "Start Job",
      description:
        "Starts a fake background job and returns its jobId right away. The job finishes after a random delay (0-10 s unless durationMs is set). Subscribe to the job.updated event, optionally with this jobId, to see it start and complete.",
      inputSchema: StartJobInputSchema,
      outputSchema: StartJobOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args, ctx) => runMcpEffect(startJob(args, ctx, events)),
  );

  server.registerTool(
    "emit_test_event",
    {
      title: "Emit Test Event",
      description:
        "Emits a test.message event on demand, with an optional topic. Subscribe to test.message first (optionally with the same topic) to see it arrive. The result says how many subscriptions were open.",
      inputSchema: EmitTestEventInputSchema,
      outputSchema: EmitTestEventOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args, ctx) => runMcpEffect(emitTestEvent(args, ctx, events)),
  );

  server.registerTool(
    "events_status",
    {
      title: "Events Status",
      description:
        "Shows how many subscriptions are open for each event type, by delivery mode (poll, push, webhook). Use it to check that a client really is subscribed.",
      outputSchema: EventsStatusOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (ctx) => runMcpEffect(eventsStatus(ctx, events)),
  );

  server.registerTool(
    "end_subscriptions",
    {
      title: "End Subscriptions",
      description:
        "Ends every open subscription of one event type, or of all of them, the way a server does when access is revoked. Subscribers get a terminated error and must subscribe again.",
      inputSchema: EndSubscriptionsInputSchema,
      outputSchema: EndSubscriptionsOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args, ctx) => runMcpEffect(endSubscriptions(args, ctx, events)),
  );
}

/**
 * Asks the user what they want to echo via MCP elicitation, then echoes it
 * back. This is a multi-round-trip tool (protocol revision 2026-07-28): the
 * first call has no `inputResponses` yet, so it returns an `inputRequired()`
 * result carrying the embedded elicitation request. The client resolves that
 * and retries the same tool call with the response attached — this handler
 * runs again and reads it via `ctx.mcpReq.inputResponses` to produce the
 * final result. (The older push-style `elicitInput()` call throws on a
 * 2026-07-28-era request, which is why this can't be a single synchronous
 * await like it was under the previous stateful spec.)
 */
function elicitEcho(
  ctx: ServerContext,
): Effect.Effect<CallToolResult | InputRequiredResult> {
  return Effect.gen(function* () {
    const toolName = "elicit_echo";
    const requestId = ctx.mcpReq.id;

    const response = inputResponse(
      ctx.mcpReq.inputResponses,
      ELICIT_ECHO_MESSAGE_KEY,
    );

    if (response.kind === "missing") {
      return inputRequired({
        inputRequests: {
          [ELICIT_ECHO_MESSAGE_KEY]: inputRequired.elicit({
            message: "What would you like to echo?",
            // Elicitation `requestedSchema` must be a hand-written, flat JSON
            // Schema (the restricted subset the MCP spec allows: primitive
            // properties only, no nesting).
            // https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation#request-schema
            requestedSchema: {
              type: "object",
              properties: {
                message: {
                  type: "string",
                  title: "Message",
                  description: "The message to echo back",
                },
              },
              required: ["message"],
            },
          }),
        },
      });
    }

    // Decline and cancel are valid user outcomes, not errors — return them as
    // normal results (no isError) so the model treats them as a real answer.
    if (response.kind !== "elicit") {
      yield* logger.error(
        { toolName, requestId, kind: response.kind },
        "Tool execution failed",
      );

      return createErrorResult({ error: "Expected an elicitation response" });
    }

    if (response.action === "decline") {
      yield* logger.info(
        { toolName, requestId, action: "decline" },
        "User declined elicitation",
      );

      return createTextResult({
        echo: null,
        reason: "User declined to provide a message",
      });
    }

    if (response.action === "cancel") {
      yield* logger.info(
        { toolName, requestId, action: "cancel" },
        "User cancelled elicitation",
      );

      return createTextResult({
        echo: null,
        reason: "Elicitation was cancelled",
      });
    }

    const accepted = Schema.decodeUnknownResult(AcceptedElicitationSchema)(
      response.content,
    );

    if (Result.isFailure(accepted)) {
      yield* logger.warn(
        { toolName, requestId },
        "Accept response missing content",
      );

      return createErrorResult({
        error: "Accepted but no content was returned",
      });
    }

    yield* logger.info({ toolName, requestId }, "Tool executed");

    return createTextResult({ echo: accepted.success.message });
  });
}

/**
 * Echoes back the provided message.
 *
 * Server logs go through the Effect logger. MCP logging notifications are
 * deprecated as of protocol revision 2026-07-28 (SEP-2577), and
 * `logging/setLevel` is gone: a server must not emit `notifications/message`
 * unless the request opted in with `io.modelcontextprotocol/logLevel`.
 */
function echo(
  args: { message: string },
  ctx: ServerContext,
): Effect.Effect<CallToolResult> {
  return Effect.gen(function* () {
    const toolName = "echo";
    const requestId = ctx.mcpReq.id;
    const data = { echo: args.message };
    yield* logger.info({ toolName, requestId }, "Tool executed");

    return createTextResult(data);
  });
}

/**
 * Replies like Redis PING and records a `ping.received` event. The event is
 * the Events extension example: subscribe to it (poll, push or webhook) and
 * call this tool to see it arrive.
 */
function ping(
  args: { message?: string | undefined },
  ctx: ServerContext,
  events: ExampleEvents,
): Effect.Effect<CallToolResult> {
  return Effect.gen(function* () {
    const toolName = "ping";
    const requestId = ctx.mcpReq.id;
    const data = { reply: args.message ?? "PONG" };

    events.recordPing(data.reply);
    yield* logger.info({ toolName, requestId }, "Tool executed");

    return createTextResult(data);
  });
}

/**
 * Fake long-running work. Returns a `jobId` handle immediately (there is no
 * transport session to hang state on, so the client carries the handle) and
 * finishes later. Both changes are emitted as `job.updated` events, which
 * subscribers can filter by `jobId`. The timer lives in this process: a
 * restart drops any job still running. Use a real job queue for work that
 * must survive restarts.
 */
function startJob(
  args: { durationMs?: number | undefined },
  ctx: ServerContext,
  events: ExampleEvents,
): Effect.Effect<CallToolResult> {
  return Effect.gen(function* () {
    const toolName = "start_job";
    const requestId = ctx.mcpReq.id;
    const jobId = randomUUID();

    const durationMs = Math.round(
      Math.min(
        Math.max(
          args.durationMs ?? Math.random() * DEFAULT_MAX_RANDOM_JOB_MS,
          0,
        ),
        MAX_JOB_MS,
      ),
    );

    const publish = (status: "started" | "completed") =>
      Effect.tryPromise({
        try: () => events.emitJobUpdate({ jobId, status }),
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) =>
          logger.error(
            {
              toolName,
              jobId,
              error: error instanceof Error ? error.message : String(error),
            },
            "Failed to emit job event",
          ),
        ),
      );

    yield* publish("started");
    // unref() so a pending job never keeps the process alive during shutdown.
    setTimeout(() => {
      void runMcpEffect(publish("completed"));
    }, durationMs).unref();

    yield* logger.info(
      { toolName, requestId, jobId, durationMs },
      "Tool executed",
    );

    return createTextResult({ jobId, durationMs });
  });
}

/** Emits a `test.message` event on demand, so a subscriber can be tried out. */
function emitTestEvent(
  args: { message: string; topic?: string | undefined },
  ctx: ServerContext,
  events: ExampleEvents,
): Effect.Effect<CallToolResult> {
  return Effect.gen(function* () {
    const toolName = "emit_test_event";
    const requestId = ctx.mcpReq.id;
    const subscriptions = events.subscriberCount("test.message");

    const emitted = yield* Effect.tryPromise({
      try: () => events.emitTestMessage(args.message, args.topic),
      catch: (error) => error,
    }).pipe(Effect.result);

    if (Result.isFailure(emitted)) {
      yield* logger.error(
        {
          toolName,
          requestId,
          error:
            emitted.failure instanceof Error
              ? emitted.failure.message
              : String(emitted.failure),
        },
        "Tool execution failed",
      );

      return createErrorResult({ error: "Failed to emit the test event" });
    }

    yield* logger.info({ toolName, requestId, subscriptions }, "Tool executed");

    const base = { message: args.message, subscriptions };

    const data =
      args.topic === undefined ? base : { ...base, topic: args.topic };

    return createTextResult(data);
  });
}

/** Reports who is subscribed to each event type, by delivery mode. */
function eventsStatus(
  ctx: ServerContext,
  events: ExampleEvents,
): Effect.Effect<CallToolResult> {
  return Effect.gen(function* () {
    const toolName = "events_status";
    const requestId = ctx.mcpReq.id;

    yield* logger.info({ toolName, requestId }, "Tool executed");

    return createTextResult({ eventTypes: events.status() });
  });
}

/** Ends subscriptions with a `forbidden` error, as a server does when access is revoked. */
function endSubscriptions(
  args: { name?: string | undefined },
  ctx: ServerContext,
  events: ExampleEvents,
): Effect.Effect<CallToolResult> {
  return Effect.gen(function* () {
    const toolName = "end_subscriptions";
    const requestId = ctx.mcpReq.id;
    const known = events.eventNames();

    if (args.name !== undefined && !known.includes(args.name)) {
      return createErrorResult({
        error: `Unknown event type: ${args.name}. Known: ${known.join(", ")}`,
      });
    }

    const ended = yield* Effect.tryPromise({
      try: () => events.endSubscriptions(args.name),
      catch: (error) => error,
    }).pipe(Effect.result);

    if (Result.isFailure(ended)) {
      yield* logger.error(
        {
          toolName,
          requestId,
          error:
            ended.failure instanceof Error
              ? ended.failure.message
              : String(ended.failure),
        },
        "Tool execution failed",
      );

      return createErrorResult({ error: "Failed to end the subscriptions" });
    }

    yield* logger.info(
      { toolName, requestId, ended: ended.success.length },
      "Tool executed",
    );

    return createTextResult({ ended: ended.success });
  });
}
