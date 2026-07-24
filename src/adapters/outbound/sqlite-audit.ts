import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { AuditEvent, AuditTrail, InvoiceWrites } from "../../application/invoice-tools.ts";
import type { Invoice, InvoiceDraft } from "../../domain/invoice.ts";

type StoredWrite = {
  erp_operation_id: string;
  draft: string;
  invoice: string | null;
};

export class SqliteAudit implements InvoiceWrites, AuditTrail {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS invoice_writes (
        actor_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        erp_operation_id TEXT UNIQUE NOT NULL,
        draft TEXT NOT NULL,
        invoice TEXT,
        PRIMARY KEY (actor_id, operation_id)
      );
      CREATE TABLE IF NOT EXISTS audit_events (
        sequence INTEGER PRIMARY KEY,
        observed_at TEXT NOT NULL,
        event TEXT NOT NULL
      );
    `);
  }

  reserve(actorId: string, operationId: string, draft: InvoiceDraft) {
    this.#db.prepare(`
      INSERT INTO invoice_writes (actor_id, operation_id, erp_operation_id, draft)
      VALUES (?, ?, ?, ?) ON CONFLICT (actor_id, operation_id) DO NOTHING
    `).run(actorId, operationId, randomUUID(), JSON.stringify(draft));
    const row = this.#db.prepare(`
      SELECT erp_operation_id, draft, invoice
      FROM invoice_writes WHERE actor_id = ? AND operation_id = ?
    `).get(actorId, operationId) as StoredWrite;
    return {
      erpOperationId: row.erp_operation_id,
      draft: JSON.parse(row.draft) as InvoiceDraft,
      invoice: row.invoice ? JSON.parse(row.invoice) as Invoice : undefined,
    };
  }

  finish(actorId: string, operationId: string, invoice: Invoice, event: AuditEvent): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare(`
        UPDATE invoice_writes SET invoice = ?
        WHERE actor_id = ? AND operation_id = ? AND invoice IS NULL
      `).run(JSON.stringify(invoice), actorId, operationId);
      this.record(event);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  record(event: AuditEvent): void {
    this.#db.prepare("INSERT INTO audit_events (observed_at, event) VALUES (?, ?)")
      .run(new Date().toISOString(), JSON.stringify(event));
  }

  close(): void {
    this.#db.close();
  }
}
