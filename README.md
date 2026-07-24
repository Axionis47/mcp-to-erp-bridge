# Raw MCP-to-ERP Bridge

This bridge lets an accounts-payable assistant look up invoices and submit invoice drafts to an ERP service. An assistant uses the Model Context Protocol (MCP) to call a named tool over standard input and output. The bridge translates that call into a SOAP request, the XML format used by the ERP service.

## Why it matters now

Finance automation teams need agents to work with the records their ERP already manages. They also need to know which assistant requested a write and whether a retry created a duplicate. Oracle publishes separate lookup and creation SOAP operations for its Payables Invoice interface. This demo exercises that same separation against a local fixture and shows that two deliveries for the same write produce one invoice. [Oracle Payables Invoice service](https://docs.oracle.com/en/cloud/saas/financials/25d/oeswf/payablesinvoice-d16509e28099.html)

## Run it

Use Node.js 24.5 or later. Run these commands from this folder.

```sh
npm ci
npm run check
npm test
npm run demo
```

The demo launches a SOAP fixture bound to localhost and starts the MCP server twice as subprocesses with separate read and write permissions. The demo prints the path to its temporary SQLite audit database.

```text
Read INV-100: 25000 cents
Read-only write: permission_denied
Created INV-101, replayed=false
Retried INV-101, replayed=true
SOAP committed writes: 1
```

To drive the server with an MCP client, start the standalone SOAP fixture with `npm run fixture` and different values for `FIXTURE_READ_TOKEN` and `FIXTURE_WRITE_TOKEN`. Launch the client subprocess directly as `node src/bootstrap.ts` from this project folder. Use `ERP_ACTOR_ID` for the operator identity, `ERP_ACTOR_ROLE` for `invoice-reader` or `invoice-writer`, and `ERP_SOAP_TOKEN` for the matching fixture credential. Set `ERP_AUDIT_DB` to retain the same write journal across restarts. The default SOAP URL is `http://127.0.0.1:8095/soap`. The MCP server implements the `2025-11-25` stdio lifecycle. [MCP stdio specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

For example, after initialization, a client can send this single line.

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_invoice","arguments":{"invoiceId":"INV-100"}}}
```

The JSON-RPC result contains an invoice with `amountCents` equal to `25000`. For a write, supply an `operationId`, supplier ID, invoice number, amount in whole cents, and currency.

## Follow the write

1. [The MCP adapter](src/adapters/inbound/mcp-stdio.ts) receives `tools/call` and checks the arguments against the selected tool contract. The operator role comes from [the trusted launch configuration](src/bootstrap.ts).
2. [The invoice use case](src/application/invoice-tools.ts) asks [the policy](src/domain/invoice.ts) to enforce write permission. It reserves the operation in [the SQLite journal](src/adapters/outbound/sqlite-audit.ts) before calling ERP.
3. [The SOAP adapter](src/adapters/outbound/soap-erp.ts) sends `createInvoiceInterface` with the stable ERP operation ID. The [SOAP fixture](fixtures/erp-server.ts) enforces its own permissions and associates each operation ID with one invoice.
4. On success, the journal stores the invoice and its audit entry in one transaction. A repeat with the same input returns the stored invoice. A repeat with changed input returns `operation_conflict`. After a lost response, the bridge retries with the same ERP operation ID so the fixture returns the invoice it already committed.

## Engineering decisions

Record an operation ID before sending a write. Reuse the same ID after a lost response so the remote system can return the original result. The local SOAP service implements that contract. A customer integration must verify its ERP's equivalent behavior before enabling writes.

## Adjacent use cases

A warehouse assistant could request an inventory transfer. Reuse the tool permission and write journal. Add the transfer operation and verify how the ERP handles duplicate requests.

## Verification

Type checking and the subprocess integration test ran on Node.js 24.5. The test exercises initialization, tool discovery, valid and invalid reads, two layers of write authorization, restart-safe replay, a conflicting retry, a dropped response after commit, and audit redaction. The fixture is an in-memory SOAP service with synthetic records. SQLite persists the bridge's write journal and audit trail across subprocess restarts.

A customer integration requires the actual ERP WSDL, an authorized sandbox account, and verification that the ERP can enforce the operation ID or reconcile uncertain writes through an equivalent contract. The demo namespace and request fields are fixture-specific. Its launch-time role assumes the MCP client is started by a trusted operator.

## Project record

The local implementation was first verified on November 25, 2026. The initial commit uses July 24, 2026 as a retrospective portfolio date.
