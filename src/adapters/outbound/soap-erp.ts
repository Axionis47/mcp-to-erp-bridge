import { ToolFailure } from "../../application/invoice-tools.ts";
import type { InvoiceDirectory } from "../../application/invoice-tools.ts";
import { isIdentifier, isInvoiceDraft } from "../../domain/invoice.ts";
import type { Invoice, InvoiceDraft } from "../../domain/invoice.ts";
import { child, envelope, field, INVOICE_NS, invoiceFields, MAX_XML_BYTES, parseEnvelope, SOAP_NS } from "./soap-xml.ts";

export class SoapInvoiceDirectory implements InvoiceDirectory {
  readonly #endpoint: URL;
  readonly #token: string;
  readonly #timeoutMs: number;

  constructor(endpoint: URL, token: string, timeoutMs: number) {
    this.#endpoint = endpoint;
    this.#token = token;
    this.#timeoutMs = timeoutMs;
  }

  get(invoiceId: string): Promise<Invoice> {
    return this.#call("getInvoiceInterface", invoiceFields({ invoiceId }));
  }

  create(erpOperationId: string, draft: InvoiceDraft): Promise<Invoice> {
    return this.#call(
      "createInvoiceInterface",
      `<inv:invoiceInterfaceHeader>${invoiceFields(draft)}</inv:invoiceInterfaceHeader>`,
      invoiceFields({ operationId: erpOperationId }),
    );
  }

  async #call(action: "getInvoiceInterface" | "createInvoiceInterface", payload: string, header = "") {
    let response: Response;
    let xml: string;
    try {
      response = await fetch(this.#endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "text/xml; charset=utf-8",
          SOAPAction: `"${INVOICE_NS}/${action}"`,
          Authorization: `Bearer ${this.#token}`,
        },
        body: envelope(`<inv:${action}>${payload}</inv:${action}>`, header),
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      xml = await responseText(response);
    } catch (error) {
      if (error instanceof ToolFailure) throw error;
      throw new ToolFailure("erp_unavailable");
    }

    try {
      const { operation } = parseEnvelope(xml);
      if (operation.namespace === SOAP_NS && operation.name === "Fault") {
        const code = field(operation, "faultcode", "");
        if (code === "InvoiceNotFound") throw new ToolFailure("invoice_not_found");
        if (code === "SupplierNotFound") throw new ToolFailure("supplier_not_found");
        if (code === "PermissionDenied") throw new ToolFailure("permission_denied");
        throw new ToolFailure("erp_rejected");
      }
      if (!response.ok || operation.namespace !== INVOICE_NS || operation.name !== `${action}Response`) {
        throw new ToolFailure("erp_invalid_response");
      }
      const result = child(operation, "result");
      const amountCents = field(result, "amountCents");
      const draft = {
        supplierId: field(result, "supplierId"),
        supplierInvoiceNumber: field(result, "supplierInvoiceNumber"),
        amountCents: /^\d+$/.test(amountCents) ? Number(amountCents) : NaN,
        currency: field(result, "currency"),
      };
      const invoiceId = field(result, "invoiceId");
      if (!isInvoiceDraft(draft) || !isIdentifier(invoiceId)) throw new ToolFailure("erp_invalid_response");
      return { ...draft, invoiceId };
    } catch (error) {
      if (error instanceof ToolFailure) throw error;
      throw new ToolFailure("erp_invalid_response");
    }
  }
}

async function responseText(response: Response): Promise<string> {
  if (!response.body) throw new ToolFailure("erp_invalid_response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_XML_BYTES) {
        await reader.cancel();
        throw new ToolFailure("erp_invalid_response");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
