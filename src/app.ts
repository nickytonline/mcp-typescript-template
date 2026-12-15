import express from "express";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { Effect } from "effect";
import { logger } from "./logger.ts";
import { getConfig } from "./config.ts";
import { registerTools } from "./tools.ts";
import { type ExampleEvents, exampleEvents } from "./events.ts";
import { getSkillsInstructions, registerSkills } from "./skills.ts";
import { runMcpEffect } from "./lib/utils.ts";

const getServer = (events: ExampleEvents) => {
  const config = getConfig();
  const instructions = getSkillsInstructions();

  // One shared EventsExtension serves every per-request server. It registers
  // the events/* methods and advertises the extension on each one.
  const server = new McpServer(
    {
      name: config.SERVER_NAME,
      version: config.SERVER_VERSION,
    },
    { instructions, extensions: [events.extension] },
  );

  registerTools(server, events);
  registerSkills(server);

  return server;
};

/** Creates the Express app and MCP handler used by the production entrypoint. */
export function createApp(events: ExampleEvents = exampleEvents) {
  // createMcpHandler runs the factory fresh per request (2026-07-28 spec: no
  // initialize/initialized handshake, no Mcp-Session-Id). It also answers
  // 2025-era clients automatically via a stateless per-request fallback.
  const handler = createMcpHandler(() => getServer(events), {
    onerror: (error) => {
      void runMcpEffect(
        logger.error({ error: error.message }, "Error handling MCP request"),
      );
    },
  });

  const nodeHandler = toNodeHandler(handler, {
    onerror: (error) => {
      void runMcpEffect(
        logger.error(
          { error: error.message },
          "Error adapting MCP request for Node",
        ),
      );
    },
  });

  const app = express();
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.all("/mcp", (req, res) => {
    void runMcpEffect(
      Effect.tryPromise({
        try: () => nodeHandler(req, res, req.body),
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* logger.error(
              { error: error instanceof Error ? error.message : String(error) },
              "Unhandled error serving MCP request",
            );

            if (!res.headersSent) {
              res.status(500).json({
                jsonrpc: "2.0",
                error: { code: -32603, message: "Internal server error" },
                id: null,
              });
            } else {
              res.end();
            }
          }),
        ),
      ),
    );
  });

  return { app, handler };
}
