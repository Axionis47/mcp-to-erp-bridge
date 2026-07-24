import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBridge, startFixture } from "./fixtures/mcp-client.ts";

const fixture = await startFixture();
const auditDb = join(mkdtempSync(join(tmpdir(), "erp-bridge-demo-")), "audit.sqlite");
const reader = launchBridge({ soapUrl: fixture.url, soapToken: fixture.readToken, role: "invoice-reader", auditDb });
const writer = launchBridge({ soapUrl: fixture.url, soapToken: fixture.writeToken, role: "invoice-writer", auditDb });
const draft = {
  operationId: "march-invoice-1",
  supplierId: "SUP-02",
  supplierInvoiceNumber: "MAR-020",
  amountCents: 8450,
  currency: "USD",
};

try {
  await reader.initialize();
  await writer.initialize();
  const lookup = await reader.call("get_invoice", { invoiceId: "INV-100" });
  const denied = await reader.call("create_invoice", draft);
  const created = await writer.call("create_invoice", draft);
  const replay = await writer.call("create_invoice", draft);
  console.log("Read %s: %d cents", lookup.structuredContent.invoiceId, lookup.structuredContent.amountCents);
  console.log("Read-only write: %s", denied.structuredContent.code);
  console.log("Created %s, replayed=%s", created.structuredContent.invoiceId, created.structuredContent.replayed);
  console.log("Retried %s, replayed=%s", replay.structuredContent.invoiceId, replay.structuredContent.replayed);
  console.log("SOAP committed writes: %d", fixture.snapshot().committedWrites);
  console.log("Audit database: %s", auditDb);
} finally {
  await Promise.all([reader.close(), writer.close()]);
  fixture.server.close();
  fixture.server.closeAllConnections();
}
