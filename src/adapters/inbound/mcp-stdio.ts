import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { ToolFailure } from "../../application/invoice-tools.ts";
import type { InvoiceTools } from "../../application/invoice-tools.ts";
import { allows, CURRENCIES, IDENTIFIER, isIdentifier, isInvoiceDraft, MAX_AMOUNT_CENTS } from "../../domain/invoice.ts";
import type { Actor } from "../../domain/invoice.ts";

const PROTOCOL_VERSION = "2025-11-25";
const MAX_MESSAGE_BYTES = 64 * 1024;
const identifierSchema = { type: "string", pattern: IDENTIFIER };
const tools = [
  {
    permission: "invoice:read",
    definition: {
      name: "get_invoice",
      description: "Read an invoice by ERP ID.",
      inputSchema: {
        type: "object",
        properties: { invoiceId: identifierSchema },
        required: ["invoiceId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
  },
  {
    permission: "invoice:write",
    definition: {
      name: "create_invoice",
      description: "Create an invoice interface record. Reuse the same operation ID and values when retrying.",
      inputSchema: {
        type: "object",
        properties: {
          operationId: identifierSchema,
          supplierId: identifierSchema,
          supplierInvoiceNumber: identifierSchema,
          amountCents: { type: "integer", minimum: 1, maximum: MAX_AMOUNT_CENTS },
          currency: { type: "string", enum: CURRENCIES },
        },
        required: ["operationId", "supplierId", "supplierInvoiceNumber", "amountCents", "currency"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
  },
] as const;

type RpcId = string | number;
type RpcRequest = { id: RpcId; method: string; params: unknown };
type JsonObject = Record<string, unknown>;

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requestId(value: unknown): value is RpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
}

function rpcError(id: RpcId | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function rpcResult(id: RpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function toolResult(data: object, isError = false) {
  return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }], isError };
}

function invalidArguments(id: RpcId) {
  return rpcResult(id, toolResult({
    code: "invalid_arguments",
    message: "Supply the fields and values listed in this tool's input schema.",
  }, true));
}

export class McpSession {
  readonly #actor: Actor;
  readonly #invoiceTools: InvoiceTools;
  #stage: "new" | "initialized" | "ready" = "new";
  #recentCalls: number[] = [];

  constructor(actor: Actor, invoiceTools: InvoiceTools) {
    this.#actor = actor;
    this.#invoiceTools = invoiceTools;
  }

  async receive(line: string) {
    if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) return rpcError(null, -32600, "Message too large");
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return rpcError(null, -32700, "Parse error");
    }
    if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return rpcError(null, -32600, "Invalid request");
    }
    if (!Object.hasOwn(message, "id")) {
      if (message.method === "notifications/initialized" && this.#stage === "initialized") {
        this.#stage = "ready";
      }
      return;
    }
    if (!requestId(message.id)) return rpcError(null, -32600, "Invalid request ID");
    return this.#dispatch({ id: message.id, method: message.method, params: message.params });
  }

  async #dispatch({ id, method, params }: RpcRequest) {
    if (method === "ping") return rpcResult(id, {});
    if (method === "initialize") {
      if (this.#stage !== "new") return rpcError(id, -32600, "Connection already initialized");
      if (
        !object(params) || typeof params.protocolVersion !== "string" || !object(params.capabilities) ||
        !object(params.clientInfo) || typeof params.clientInfo.name !== "string" ||
        typeof params.clientInfo.version !== "string"
      ) return rpcError(id, -32602, "Invalid initialize parameters");
      this.#stage = "initialized";
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "invoice-erp-bridge", version: "0.1.0" },
      });
    }
    if (this.#stage !== "ready") return rpcError(id, -32002, "Complete MCP initialization first");
    if (method === "tools/list") {
      const permitted = tools.filter(({ permission }) => allows(this.#actor.role, permission));
      return rpcResult(id, { tools: permitted.map(({ definition }) => definition) });
    }
    if (method === "tools/call") return this.#call(id, params);
    return rpcError(id, -32601, "Method not found");
  }

  async #call(id: RpcId, params: unknown) {
    if (!object(params) || typeof params.name !== "string" || (params.arguments !== undefined && !object(params.arguments))) {
      return rpcError(id, -32602, "Invalid tool call");
    }
    const tool = tools.find(({ definition }) => definition.name === params.name);
    if (!tool) return rpcError(id, -32602, "Unknown tool");
    const now = Date.now();
    this.#recentCalls = this.#recentCalls.filter((time) => time > now - 60_000);
    if (this.#recentCalls.length >= 60) return rpcError(id, -32001, "Tool call limit reached");
    this.#recentCalls.push(now);

    const args = params.arguments ?? {};
    const required: readonly string[] = tool.definition.inputSchema.required;
    if (Object.keys(args).length !== required.length || !required.every((field) => Object.hasOwn(args, field))) {
      return invalidArguments(id);
    }
    try {
      if (tool.definition.name === "get_invoice") {
        if (!isIdentifier(args.invoiceId)) return invalidArguments(id);
        return rpcResult(id, toolResult(await this.#invoiceTools.get(this.#actor, args.invoiceId)));
      }
      const { operationId, ...draft } = args;
      if (!isIdentifier(operationId) || !isInvoiceDraft(draft)) return invalidArguments(id);
      return rpcResult(id, toolResult(await this.#invoiceTools.create(this.#actor, operationId, draft)));
    } catch (error) {
      if (!(error instanceof ToolFailure)) return rpcError(id, -32603, "Internal bridge error");
      return rpcResult(id, toolResult({ code: error.code, message: error.message }, true));
    }
  }
}

export async function serveStdio(session: McpSession, input: Readable, output: Writable): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    const reply = await session.receive(line);
    if (reply) {
      await new Promise<void>((resolve, reject) => {
        output.write(`${JSON.stringify(reply)}\n`, (error) => error ? reject(error) : resolve());
      });
    }
  }
}
