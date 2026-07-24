import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Role } from "../src/domain/invoice.ts";
import { createFixtureServer } from "./erp-server.ts";

export async function startFixture() {
  const readToken = randomUUID();
  const writeToken = randomUUID();
  const fixture = createFixtureServer(readToken, writeToken);
  fixture.server.listen(0, "127.0.0.1");
  await once(fixture.server, "listening");
  const address = fixture.server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  return {
    ...fixture,
    url: `http://127.0.0.1:${address.port}/soap`,
    readToken,
    writeToken,
  };
}

export function launchBridge(options: {
  soapUrl: string;
  soapToken: string;
  role: Role;
  auditDb: string;
}) {
  const executable = fileURLToPath(new URL("../src/bootstrap.ts", import.meta.url));
  const child = spawn(process.execPath, [executable], {
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      ...process.env,
      ERP_SOAP_URL: options.soapUrl,
      ERP_SOAP_TOKEN: options.soapToken,
      ERP_ACTOR_ID: "demo-operator",
      ERP_ACTOR_ROLE: options.role,
      ERP_AUDIT_DB: options.auditDb,
    },
  });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let nextId = 1;

  function notify(method: string): void {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  }

  async function request(method: string, params?: object) {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const next = await lines.next();
    if (next.done) throw new Error("The MCP bridge exited before responding.");
    const reply = JSON.parse(next.value);
    if (reply.id !== id) throw new Error("Unexpected JSON-RPC response ID");
    return reply;
  }

  return {
    request,
    notify,
    async initialize() {
      const reply = await request("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "invoice-fixture-client", version: "0.1.0" },
      });
      if (reply.error) throw new Error(reply.error.message);
      notify("notifications/initialized");
      return reply.result;
    },
    async call(name: string, args: object) {
      const reply = await request("tools/call", { name, arguments: args });
      if (reply.error) throw new Error(reply.error.message);
      return reply.result;
    },
    async close() {
      if (!child.stdin.writableEnded) child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5_000);
      try {
        await exit;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
