import { allows, sameDraft } from "../domain/invoice.ts";
import type { Actor, Invoice, InvoiceDraft, Permission } from "../domain/invoice.ts";

export type ToolErrorCode =
  | "permission_denied"
  | "operation_conflict"
  | "invoice_not_found"
  | "supplier_not_found"
  | "erp_unavailable"
  | "erp_rejected"
  | "erp_invalid_response";

const messages: Record<ToolErrorCode, string> = {
  permission_denied: "The caller lacks permission for this invoice operation.",
  operation_conflict: "This operation ID is already bound to another invoice draft.",
  invoice_not_found: "The invoice was not found.",
  supplier_not_found: "The supplier was not found.",
  erp_unavailable: "The ERP outcome is unavailable. Retry a write using the same operation ID and draft.",
  erp_rejected: "The ERP rejected the request.",
  erp_invalid_response: "The ERP returned an invalid response.",
};

export class ToolFailure extends Error {
  readonly code: ToolErrorCode;

  constructor(code: ToolErrorCode) {
    super(messages[code]);
    this.code = code;
  }
}

export interface InvoiceDirectory {
  get(invoiceId: string): Promise<Invoice>;
  create(erpOperationId: string, draft: InvoiceDraft): Promise<Invoice>;
}

export type AuditEvent = Readonly<{
  actorId: string;
  operation: "get_invoice" | "create_invoice";
  outcome: "started" | "succeeded" | "replayed" | "failed";
  operationId?: string;
  invoiceId?: string;
  errorCode?: string;
}>;

export interface AuditTrail {
  record(event: AuditEvent): void;
}

export interface InvoiceWrites {
  reserve(actorId: string, operationId: string, draft: InvoiceDraft): {
    erpOperationId: string;
    draft: InvoiceDraft;
    invoice?: Invoice;
  };
  finish(actorId: string, operationId: string, invoice: Invoice, event: AuditEvent): void;
}

export class InvoiceTools {
  readonly #erp: InvoiceDirectory;
  readonly #journal: InvoiceWrites;
  readonly #audit: AuditTrail;

  constructor(erp: InvoiceDirectory, journal: InvoiceWrites, audit: AuditTrail) {
    this.#erp = erp;
    this.#journal = journal;
    this.#audit = audit;
  }

  async get(actor: Actor, invoiceId: string): Promise<Invoice> {
    const event = { actorId: actor.id, operation: "get_invoice", invoiceId } as const;
    this.#authorize(actor, "invoice:read", event);
    const invoice = await this.#callErp(event, () => this.#erp.get(invoiceId));
    this.#audit.record({ ...event, outcome: "succeeded" });
    return invoice;
  }

  async create(actor: Actor, operationId: string, draft: InvoiceDraft) {
    const event = { actorId: actor.id, operation: "create_invoice", operationId } as const;
    this.#authorize(actor, "invoice:write", event);
    const stored = this.#journal.reserve(actor.id, operationId, draft);
    if (!sameDraft(stored.draft, draft)) {
      this.#deny(event, "operation_conflict");
    }
    if (stored.invoice) {
      this.#audit.record({ ...event, outcome: "replayed", invoiceId: stored.invoice.invoiceId });
      return { ...stored.invoice, replayed: true };
    }

    const invoice = await this.#callErp(event, () => this.#erp.create(stored.erpOperationId, draft));
    this.#journal.finish(actor.id, operationId, invoice, {
      ...event,
      outcome: "succeeded",
      invoiceId: invoice.invoiceId,
    });
    return { ...invoice, replayed: false };
  }

  #authorize(actor: Actor, permission: Permission, event: Omit<AuditEvent, "outcome">): void {
    if (!allows(actor.role, permission)) this.#deny(event, "permission_denied");
  }

  #deny(event: Omit<AuditEvent, "outcome">, code: ToolErrorCode): never {
    this.#audit.record({ ...event, outcome: "failed", errorCode: code });
    throw new ToolFailure(code);
  }

  async #callErp(event: Omit<AuditEvent, "outcome">, call: () => Promise<Invoice>) {
    this.#audit.record({ ...event, outcome: "started" });
    try {
      return await call();
    } catch (error) {
      this.#audit.record({
        ...event,
        outcome: "failed",
        errorCode: error instanceof ToolFailure ? error.code : "internal_error",
      });
      throw error;
    }
  }
}
