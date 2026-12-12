#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AuditLog, fileSink } from "./audit.js";
import { LexwareClient } from "./client.js";
import { loadConfig } from "./config.js";
import { createServer, VERSION } from "./server.js";

async function main() {
  const config = loadConfig();
  const client = new LexwareClient({ apiKey: config.apiKey, baseUrl: config.baseUrl, requestsPerSecond: config.requestsPerSecond });
  const audit = new AuditLog(fileSink(config.auditLogPath));
  const server = createServer({ client, audit, writeMode: config.writeMode, approvalTtlMs: config.approvalTtlMs });
  await server.connect(new StdioServerTransport());
  // stdout is the MCP channel; log to stderr only.
  console.error(`kontor-mcp ${VERSION} ready (write mode: ${config.writeMode}, audit log: ${config.auditLogPath})`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
