# Raw MCP-to-ERP Bridge

Build a JSON-RPC Model Context Protocol server with narrowly defined tools for an on-premises ERP SOAP API.

- Implement initialization, tool discovery, and invocation over a supported transport. Validate each tool's arguments and map the invocation to an explicit SOAP operation.
- Separate read and write permissions. Use stable operation IDs for retryable writes, enforce ERP-side idempotency where supported, and record auditable outcomes.
- Use a local SOAP fixture to verify record lookup, an authorized write, duplicate delivery, denial of an unauthorized write, and safe fault handling.

## Required architecture

Use hexagonal architecture (ports and adapters). Keep policy in the domain and coordinate use cases in the application. Keep external I/O in adapters. Dependencies point toward the domain.

Use the MCP transport as an inbound adapter. Define typed ERP operations and authorization checks in the application. Keep SOAP envelopes, fault conversion, and remote idempotency handling in the outbound adapter.

## Test data

Seed a local SOAP fixture with fictional suppliers and invoices, contract-shaped XML responses, and permission and timeout faults. Oracle's published Payables Invoice service provides a reference for read and create payloads. Verify a live adapter against the target sandbox WSDL and service behavior. [Oracle Payables Invoice SOAP reference](https://docs.oracle.com/en/cloud/saas/financials/25d/oeswf/payablesinvoice-d16509e28099.html)

## Repository demos

Use synthetic fixtures. Keep credentials and customer data out of version control. Record which checks ran and which integrations require a live environment.
