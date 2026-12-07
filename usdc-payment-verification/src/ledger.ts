import { DatabaseSync } from 'node:sqlite';
import type { Address, Hex } from 'viem';
import { inspectPayment, json, sameAddress } from './payment.ts';
import type { Decision, Evidence, Intent, RpcReader } from './payment.ts';

export type Settlement = { state: 'paid' | 'already_paid' | 'hold' | 'review_required'; reason: string };
export interface Purchase {
  accountId: string;
  productId: string;
  creditUsdCents: number;
}
export interface ServiceEntitlement extends Purchase {
  invoiceId: string;
  activationEventId: string;
}

export class Ledger {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS invoices (
        id TEXT PRIMARY KEY,
        intent_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('unpaid','hold','paid')),
        reason TEXT NOT NULL,
        evidence_json TEXT
      );
      CREATE TABLE IF NOT EXISTS submission_outbox (
        invoice_id TEXT PRIMARY KEY REFERENCES invoices(id),
        intent_id TEXT NOT NULL UNIQUE,
        chain_id TEXT NOT NULL,
        payer TEXT NOT NULL,
        nonce TEXT NOT NULL,
        tx_hash TEXT NOT NULL UNIQUE,
        fixture_payload TEXT NOT NULL,
        state TEXT NOT NULL,
        UNIQUE(chain_id,payer,nonce)
      );
      CREATE TABLE IF NOT EXISTS allocations (
        chain_id TEXT NOT NULL,
        tx_hash TEXT NOT NULL,
        log_index INTEGER NOT NULL,
        invoice_id TEXT NOT NULL UNIQUE REFERENCES invoices(id),
        evidence_json TEXT NOT NULL,
        PRIMARY KEY(chain_id,tx_hash,log_index)
      );
      CREATE TABLE IF NOT EXISTS notification_outbox (
        event_id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL UNIQUE REFERENCES invoices(id),
        payload_json TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id TEXT NOT NULL REFERENCES invoices(id),
        decision_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS purchases (
        invoice_id TEXT PRIMARY KEY REFERENCES invoices(id),
        account_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        credit_usd_cents INTEGER NOT NULL CHECK(credit_usd_cents > 0)
      );
      CREATE TABLE IF NOT EXISTS service_entitlements (
        invoice_id TEXT PRIMARY KEY REFERENCES purchases(invoice_id),
        account_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        credit_usd_cents INTEGER NOT NULL CHECK(credit_usd_cents > 0),
        activation_event_id TEXT NOT NULL UNIQUE REFERENCES notification_outbox(event_id)
      );
    `);
  }
  close(): void { this.db.close(); }

  private atomic<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Internal authorized checkout operation, not a public claim-by-hash endpoint. */
  createFixturePayment(intent: Intent, purchase?: Purchase): void {
    if (intent.payloadKind !== 'fixture-only-not-a-transaction') throw new Error('Fixture only.');
    if (purchase && (!purchase.accountId || !purchase.productId ||
        !Number.isSafeInteger(purchase.creditUsdCents) || purchase.creditUsdCents <= 0)) {
      throw new Error('Invalid purchase.');
    }
    this.atomic(() => {
      this.db.prepare('INSERT INTO invoices VALUES (?, ?, ?, ?, NULL)')
        .run(intent.invoiceId, json(intent), 'unpaid', 'prepared');
      this.db.prepare('INSERT INTO submission_outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(intent.invoiceId, intent.intentId, intent.chainId.toString(), intent.payer.toLowerCase(),
          intent.nonce.toString(), intent.txHash, intent.payload, 'prepared');
      if (purchase) this.db.prepare('INSERT INTO purchases VALUES (?,?,?,?)')
        .run(intent.invoiceId, purchase.accountId, purchase.productId, purchase.creditUsdCents);
    });
  }

  hasInvoice(invoiceId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM invoices WHERE id=?').get(invoiceId);
  }
  purchase(invoiceId: string): Purchase | null {
    const row = this.db.prepare('SELECT * FROM purchases WHERE invoice_id=?').get(invoiceId);
    return row ? { accountId: String(row.account_id), productId: String(row.product_id),
      creditUsdCents: Number(row.credit_usd_cents) } : null;
  }
  entitlement(invoiceId: string): ServiceEntitlement | null {
    const row = this.db.prepare(`SELECT e.* FROM service_entitlements e
      JOIN invoices i ON i.id=e.invoice_id WHERE e.invoice_id=? AND i.state='paid'`).get(invoiceId);
    return row ? { invoiceId, accountId: String(row.account_id), productId: String(row.product_id),
      creditUsdCents: Number(row.credit_usd_cents), activationEventId: String(row.activation_event_id) } : null;
  }
  entitlementCount(): number {
    return Number(this.db.prepare('SELECT count(*) AS n FROM service_entitlements').get()!.n);
  }

  /** Training control only: remove the one explicitly invalid local fixture. */
  resetLocalFixture(invoiceId: string): void {
    if (!this.hasInvoice(invoiceId)) return;
    if (this.intent(invoiceId).payloadKind !== 'fixture-only-not-a-transaction') throw new Error('Fixture only.');
    this.atomic(() => {
      for (const table of ['service_entitlements', 'purchases', 'notification_outbox', 'allocations', 'observations', 'submission_outbox']) {
        this.db.prepare(`DELETE FROM ${table} WHERE invoice_id=?`).run(invoiceId);
      }
      this.db.prepare('DELETE FROM invoices WHERE id=?').run(invoiceId);
    });
  }

  intent(invoiceId: string): Intent {
    const row = this.db.prepare('SELECT intent_json FROM invoices WHERE id=?').get(invoiceId);
    if (!row) throw new Error('Unknown invoice');
    const parsed: Record<string, unknown> = JSON.parse(String(row.intent_json));
    // Data in this table is produced by createFixturePayment, not untrusted RPC.
    return {
      invoiceId: String(parsed.invoiceId), intentId: String(parsed.intentId),
      chainId: BigInt(String(parsed.chainId)), token: String(parsed.token) as Address,
      payer: String(parsed.payer) as Address, recipient: String(parsed.recipient) as Address,
      units: BigInt(String(parsed.units)), nonce: BigInt(String(parsed.nonce)),
      termsVersion: String(parsed.termsVersion), txHash: String(parsed.txHash) as Hex,
      payload: String(parsed.payload) as Hex, payloadKind: 'fixture-only-not-a-transaction',
    };
  }

  markSubmission(invoiceId: string, state: 'submission_unknown' | 'accepted'): void {
    const result = this.db.prepare('UPDATE submission_outbox SET state=? WHERE invoice_id=?')
      .run(state, invoiceId);
    if (result.changes !== 1) throw new Error('Unknown submission');
  }

  status(invoiceId: string): { state: string; reason: string; submission: string } {
    const row = this.db.prepare(`SELECT i.state, i.reason, s.state AS submission
      FROM invoices i JOIN submission_outbox s ON i.id=s.invoice_id WHERE i.id=?`).get(invoiceId);
    if (!row) throw new Error('Unknown invoice');
    return { state: String(row.state), reason: String(row.reason), submission: String(row.submission) };
  }
  unresolvedInvoiceIds(): string[] {
    return this.db.prepare("SELECT id FROM invoices WHERE state <> 'paid' ORDER BY id").all().map(row => String(row.id));
  }
  counts(): { allocations: number; notifications: number } {
    return {
      allocations: Number(this.db.prepare('SELECT count(*) AS n FROM allocations').get()!.n),
      notifications: Number(this.db.prepare('SELECT count(*) AS n FROM notification_outbox').get()!.n),
    };
  }
  evidence(invoiceId: string): Record<string, unknown> | null {
    const row = this.db.prepare('SELECT evidence_json FROM invoices WHERE id=?').get(invoiceId);
    return row?.evidence_json ? JSON.parse(String(row.evidence_json)) as Record<string, unknown> : null;
  }
  latestObservation(invoiceId: string): { id: number; decision: Record<string, unknown> } | null {
    const row = this.db.prepare(`SELECT id,decision_json FROM observations
      WHERE invoice_id=? ORDER BY id DESC LIMIT 1`).get(invoiceId);
    return row ? { id: Number(row.id), decision: JSON.parse(String(row.decision_json)) as Record<string, unknown> } : null;
  }

  private matchesIntent(intent: Intent, e: Evidence): boolean {
    return e.invoiceId === intent.invoiceId && e.intentId === intent.intentId &&
      e.chainId === intent.chainId && e.txHash === intent.txHash &&
      sameAddress(e.token, intent.token) && sameAddress(e.from, intent.payer) &&
      sameAddress(e.to, intent.recipient) && e.units === intent.units;
  }

  /** Allocation, invoice, outbox and this app's local entitlement share one commit. */
  applyDecision(invoiceId: string, decision: Decision): Settlement {
    return this.atomic(() => {
      const intent = this.intent(invoiceId);
      const current = this.status(invoiceId);
      this.db.prepare('INSERT INTO observations(invoice_id,decision_json) VALUES (?,?)')
        .run(invoiceId, json(decision));
      if (decision.kind === 'hold') {
        if (current.state === 'paid') {
          // A transient read cannot silently undo a posted business entry.
          // A contradictory later observation needs explicit incident handling.
          return { state: 'review_required', reason: decision.reason };
        }
        this.db.prepare("UPDATE invoices SET state='hold',reason=? WHERE id=?")
          .run(decision.reason, invoiceId);
        return { state: 'hold', reason: decision.reason };
      }
      const e = decision.evidence;
      if (!this.matchesIntent(intent, e)) throw new Error('Evidence is not bound to this invoice intent.');
      if (current.state === 'paid') {
        const prior = this.evidence(invoiceId);
        if (prior?.blockHash !== e.blockHash || prior?.logIndex !== e.logIndex || prior?.txHash !== e.txHash) {
          return { state: 'review_required', reason: 'paid_evidence_changed' };
        }
        return { state: 'already_paid', reason: 'same_evidence' };
      }
      const allocated = this.db.prepare(`SELECT invoice_id FROM allocations
        WHERE chain_id=? AND tx_hash=? AND log_index=?`).get(e.chainId.toString(), e.txHash, e.logIndex);
      if (allocated) return { state: 'hold', reason: 'evidence_already_allocated' };

      this.db.prepare('INSERT INTO allocations VALUES (?,?,?,?,?)')
        .run(e.chainId.toString(), e.txHash, e.logIndex, invoiceId, json(e));
      this.db.prepare("UPDATE invoices SET state='paid',reason='verified_finalized_transfer',evidence_json=? WHERE id=? AND state <> 'paid'")
        .run(json(e), invoiceId);
      this.db.prepare('INSERT INTO notification_outbox(event_id,invoice_id,payload_json) VALUES (?,?,?)')
        .run(`invoice-paid:${invoiceId}`, invoiceId, json({ event: 'invoice.paid', invoiceId, evidence: e }));
      // Only a server-created purchase has an application entitlement. Its
      // invoice primary key makes repeated observations unable to grant twice.
      // This is a local service in the same DB, not an external outbox delivery.
      this.db.prepare(`INSERT INTO service_entitlements
        SELECT invoice_id,account_id,product_id,credit_usd_cents,? FROM purchases WHERE invoice_id=?`)
        .run(`invoice-paid:${invoiceId}`, invoiceId);
      return { state: 'paid', reason: 'verified_finalized_transfer' };
    });
  }
}

export async function reconcile(ledger: Ledger, rpc: RpcReader, invoiceId: string): Promise<Settlement> {
  const intent = ledger.intent(invoiceId);
  return ledger.applyDecision(invoiceId, await inspectPayment(rpc, intent));
}

export async function recover(ledger: Ledger, rpc: RpcReader): Promise<Array<{ invoiceId: string; result: Settlement }>> {
  const results = [];
  // Recovery observes persisted hashes. It never signs or broadcasts anything.
  for (const invoiceId of ledger.unresolvedInvoiceIds()) {
    results.push({ invoiceId, result: await reconcile(ledger, rpc, invoiceId) });
  }
  return results;
}
