import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { isIdentifier, isInvoiceDraft, sameDraft } from "../src/domain/invoice.ts";
import type { Invoice } from "../src/domain/invoice.ts";
import { child, envelope, field, INVOICE_NS, invoiceFields, MAX_XML_BYTES, parseEnvelope } from "../src/adapters/outbound/soap-xml.ts";

function send(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, { "Content-Type": "text/xml; charset=utf-8" });
  res.end(envelope(body));
}

function fault(res: ServerResponse, code: string, status = 500) {
  send(res, status, `<soap:Fault><faultcode>${code}</faultcode>` +
    "<faultstring>Fixture internal detail for testing error redaction</faultstring></soap:Fault>");
}

export function createFixtureServer(readToken: string, writeToken: string) {
  if (!readToken || !writeToken || readToken === writeToken) throw new Error("Two distinct fixture tokens are required.");
  const fixture = JSON.parse(readFileSync(new URL("./invoices.json", import.meta.url), "utf8")) as {
    suppliers: string[];
    invoices: Invoice[];
  };
  const invoices = new Map(fixture.invoices.map((invoice) => [invoice.invoiceId, invoice]));
  const writes = new Map<string, Invoice>();
  let createAttempts = 0;
  let nextInvoice = 101;

  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/soap") {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${readToken}` && req.headers.authorization !== `Bearer ${writeToken}`) {
      fault(res, "PermissionDenied", 403);
      return;
    }

    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        const data = Buffer.from(chunk);
        bytes += data.length;
        if (bytes > MAX_XML_BYTES) {
          fault(res, "MessageTooLarge", 413);
          return;
        }
        chunks.push(data);
      }
      const { operation, header } = parseEnvelope(Buffer.concat(chunks).toString("utf8"));
      if (operation.namespace !== INVOICE_NS || req.headers.soapaction !== `"${INVOICE_NS}/${operation.name}"`) {
        fault(res, "UnknownOperation");
        return;
      }

      if (operation.name === "getInvoiceInterface") {
        const invoice = invoices.get(field(operation, "invoiceId"));
        if (!invoice) {
          fault(res, "InvoiceNotFound");
          return;
        }
        send(res, 200, responseBody(operation.name, invoice));
        return;
      }
      if (operation.name !== "createInvoiceInterface" || !header) {
        fault(res, "UnknownOperation");
        return;
      }
      if (req.headers.authorization !== `Bearer ${writeToken}`) {
        fault(res, "PermissionDenied", 403);
        return;
      }

      const operationId = field(header, "operationId");
      const source = child(operation, "invoiceInterfaceHeader");
      const amountCents = field(source, "amountCents");
      const draft = {
        supplierId: field(source, "supplierId"),
        supplierInvoiceNumber: field(source, "supplierInvoiceNumber"),
        amountCents: /^\d+$/.test(amountCents) ? Number(amountCents) : NaN,
        currency: field(source, "currency"),
      };
      if (!isIdentifier(operationId) || !isInvoiceDraft(draft)) {
        fault(res, "InvalidInvoice");
        return;
      }
      createAttempts++;
      const existing = writes.get(operationId);
      if (existing) {
        if (!sameDraft(existing, draft)) {
          fault(res, "OperationConflict");
          return;
        }
        send(res, 200, responseBody(operation.name, existing));
        return;
      }
      if (!fixture.suppliers.includes(draft.supplierId)) {
        fault(res, "SupplierNotFound");
        return;
      }
      const invoice = { invoiceId: `INV-${nextInvoice++}`, ...draft };
      invoices.set(invoice.invoiceId, invoice);
      writes.set(operationId, invoice);
      // This fixture drops the first response after committing the invoice.
      if (draft.supplierInvoiceNumber === "DROP-FIRST-REPLY") {
        res.destroy();
        return;
      }
      send(res, 200, responseBody(operation.name, invoice));
    } catch {
      fault(res, "InvalidSoap", 400);
    }
  });
  return { server, snapshot: () => ({ committedWrites: writes.size, createAttempts }) };
}

function responseBody(action: string, invoice: Invoice): string {
  return `<inv:${action}Response><inv:result>${invoiceFields(invoice)}</inv:result></inv:${action}Response>`;
}

if (import.meta.main) {
  const readToken = process.env.FIXTURE_READ_TOKEN ?? "";
  const writeToken = process.env.FIXTURE_WRITE_TOKEN ?? "";
  const { server } = createFixtureServer(readToken, writeToken);
  server.listen(8095, "127.0.0.1", () => console.error("SOAP fixture listening on http://127.0.0.1:8095/soap"));
}
