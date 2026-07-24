export type Role = "invoice-reader" | "invoice-writer";
export type Permission = "invoice:read" | "invoice:write";
export type Actor = Readonly<{ id: string; role: Role }>;

export const IDENTIFIER = "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$";
export const MAX_AMOUNT_CENTS = 99_999_999_999;
export const CURRENCIES = ["USD", "EUR", "GBP"] as const;
export type Currency = (typeof CURRENCIES)[number];

export type InvoiceDraft = Readonly<{
  supplierId: string;
  supplierInvoiceNumber: string;
  amountCents: number;
  currency: Currency;
}>;
export type Invoice = InvoiceDraft & Readonly<{ invoiceId: string }>;

export function allows(role: Role, permission: Permission): boolean {
  return permission === "invoice:read" || role === "invoice-writer";
}

export function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && new RegExp(IDENTIFIER).test(value);
}

export function isInvoiceDraft(value: Record<string, unknown>): value is InvoiceDraft {
  return isIdentifier(value.supplierId) &&
    isIdentifier(value.supplierInvoiceNumber) &&
    typeof value.amountCents === "number" &&
    Number.isSafeInteger(value.amountCents) &&
    value.amountCents > 0 &&
    value.amountCents <= MAX_AMOUNT_CENTS &&
    CURRENCIES.some((currency) => currency === value.currency);
}

export function sameDraft(left: InvoiceDraft, right: InvoiceDraft): boolean {
  return left.supplierId === right.supplierId &&
    left.supplierInvoiceNumber === right.supplierInvoiceNumber &&
    left.amountCents === right.amountCents &&
    left.currency === right.currency;
}
