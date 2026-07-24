import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { McpSession, serveStdio } from "./adapters/inbound/mcp-stdio.ts";
import { SoapInvoiceDirectory } from "./adapters/outbound/soap-erp.ts";
import { SqliteAudit } from "./adapters/outbound/sqlite-audit.ts";
import { InvoiceTools } from "./application/invoice-tools.ts";
import { isIdentifier } from "./domain/invoice.ts";
import type { Actor } from "./domain/invoice.ts";

function configuredActor(): Actor {
  const id = process.env.ERP_ACTOR_ID ?? "local-reader";
  const role = process.env.ERP_ACTOR_ROLE ?? "invoice-reader";
  if (!isIdentifier(id) || (role !== "invoice-reader" && role !== "invoice-writer")) {
    throw new Error("Configure a valid ERP_ACTOR_ID and ERP_ACTOR_ROLE.");
  }
  return { id, role };
}

function configuredErp() {
  const endpoint = new URL(process.env.ERP_SOAP_URL ?? "http://127.0.0.1:8095/soap");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password || (endpoint.protocol !== "https:" && !(loopback && endpoint.protocol === "http:"))) {
    throw new Error("ERP_SOAP_URL must be HTTPS or loopback HTTP, without URL credentials.");
  }
  const token = process.env.ERP_SOAP_TOKEN;
  if (!token) throw new Error("Set ERP_SOAP_TOKEN for the selected SOAP service.");
  const timeoutMs = Number(process.env.ERP_SOAP_TIMEOUT_MS ?? "3000");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 30_000) {
    throw new Error("ERP_SOAP_TIMEOUT_MS must be an integer between 50 and 30000.");
  }
  return new SoapInvoiceDirectory(endpoint, token, timeoutMs);
}

async function main() {
  const actor = configuredActor();
  const erp = configuredErp();
  const auditPath = resolve(process.env.ERP_AUDIT_DB ?? ".local/audit.sqlite");
  mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 });
  process.umask(0o077);
  const audit = new SqliteAudit(auditPath);
  try {
    const invoiceTools = new InvoiceTools(erp, audit, audit);
    await serveStdio(new McpSession(actor, invoiceTools), process.stdin, process.stdout);
  } finally {
    audit.close();
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof Error && error.message.startsWith("ERP_")) {
    console.error(error.message);
  } else {
    console.error("Could not start or continue the ERP bridge. Check the local configuration and audit path.");
  }
  process.exitCode = 1;
}
