import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { launchBridge, startFixture } from "../fixtures/mcp-client.ts";
import type { Role } from "../src/domain/invoice.ts";

const draft = {
  operationId: "create-42",
  supplierId: "SUP-01",
  supplierInvoiceNumber: "APR-003",
  amountCents: 8450,
  currency: "USD",
};

test("MCP lifecycle, SOAP lookup, permissions, retries and audit through stdio", { timeout: 20_000 }, async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "erp-bridge-test-"));
  const auditDb = join(directory, "audit.sqlite");
  const fixture = await startFixture();
  const bridges: ReturnType<typeof launchBridge>[] = [];
  context.after(async () => {
    await Promise.all(bridges.map((bridge) => bridge.close()));
    fixture.server.close();
    fixture.server.closeAllConnections();
    rmSync(directory, { recursive: true, force: true });
  });
  const open = (role: Role, soapToken: string) => {
    const bridge = launchBridge({ soapUrl: fixture.url, soapToken, role, auditDb });
    bridges.push(bridge);
    return bridge;
  };

  const reader = open("invoice-reader", fixture.readToken);
  assert.equal((await reader.request("tools/list")).error.code, -32002);
  assert.equal((await reader.initialize()).protocolVersion, "2025-11-25");
  const listed = (await reader.request("tools/list")).result.tools;
  assert.deepEqual(listed.map((tool: { name: string }) => tool.name), ["get_invoice"]);
  assert.equal((await reader.call("get_invoice", { invoiceId: "INV-100" })).structuredContent.amountCents, 25000);
  assert.equal((await reader.call("get_invoice", { invoiceId: "INV-100", scope: "write" })).structuredContent.code, "invalid_arguments");
  assert.equal((await reader.call("create_invoice", draft)).structuredContent.code, "permission_denied");
  assert.deepEqual(fixture.snapshot(), { committedWrites: 0, createAttempts: 0 });

  const upstreamReadOnly = open("invoice-writer", fixture.readToken);
  await upstreamReadOnly.initialize();
  const erpDenial = await upstreamReadOnly.call("create_invoice", { ...draft, operationId: "upstream-denied" });
  assert.equal(erpDenial.structuredContent.code, "permission_denied");
  assert.equal(erpDenial.isError, true);
  assert.doesNotMatch(JSON.stringify(erpDenial), /internal detail|<soap:/);

  const writer = open("invoice-writer", fixture.writeToken);
  await writer.initialize();
  const created = (await writer.call("create_invoice", draft)).structuredContent;
  assert.equal(created.replayed, false);
  assert.equal((await writer.call("get_invoice", { invoiceId: created.invoiceId })).structuredContent.invoiceId, created.invoiceId);
  await writer.close();

  const restarted = open("invoice-writer", fixture.writeToken);
  await restarted.initialize();
  const replay = (await restarted.call("create_invoice", draft)).structuredContent;
  assert.deepEqual(replay, { ...created, replayed: true });
  const conflict = await restarted.call("create_invoice", { ...draft, amountCents: 123 });
  assert.equal(conflict.structuredContent.code, "operation_conflict");
  assert.deepEqual(fixture.snapshot(), { committedWrites: 1, createAttempts: 1 });

  const dropped = { ...draft, operationId: "commit-reply-lost", supplierInvoiceNumber: "DROP-FIRST-REPLY" };
  assert.equal((await restarted.call("create_invoice", dropped)).structuredContent.code, "erp_unavailable");
  assert.deepEqual(fixture.snapshot(), { committedWrites: 2, createAttempts: 2 });
  await restarted.close();

  const retry = open("invoice-writer", fixture.writeToken);
  await retry.initialize();
  assert.equal((await retry.call("create_invoice", dropped)).structuredContent.invoiceId, "INV-102");
  assert.deepEqual(fixture.snapshot(), { committedWrites: 2, createAttempts: 3 });

  const database = new DatabaseSync(auditDb, { readOnly: true });
  try {
    const events = database.prepare("SELECT event FROM audit_events ORDER BY sequence").all()
      .map((entry) => JSON.parse(String(entry.event)));
    assert(events.some((event) => event.operationId === "create-42" && event.outcome === "replayed"));
    assert(events.some((event) => event.operationId === "commit-reply-lost" && event.errorCode === "erp_unavailable"));
    assert(events.some((event) => event.errorCode === "permission_denied"));
    assert.doesNotMatch(JSON.stringify(events), /8450|APR-003|Fixture internal detail/);
  } finally {
    database.close();
  }
});
