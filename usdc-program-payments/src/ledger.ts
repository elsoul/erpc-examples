import { DatabaseSync } from 'node:sqlite';
import type { Address, Hex } from 'viem';
import { json, sameAddress } from './verify.ts';
import type { Decision, Evidence, Intent } from './verify.ts';

/** Saved when the purchase is created, before any signature exists. */
export interface PurchaseTerms {
  invoiceId: string;
  intentId: string;
  accountId: string;
  productId: string;
  chainId: bigint;
  token: Address;
  payer: Address;
  recipient: Address;
  units: bigint;
  nonce: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  gasLimit: bigint;
  createdAt: string;
}
export type PurchaseState = 'open' | 'paid' | 'needs_review';
export type Submission = 'awaiting_signature' | 'saved' | 'submission_unknown' | 'accepted';
export interface PurchaseStatus {
  invoiceId: string;
  state: PurchaseState;
  reason: string;
  submission: Submission;
  txHash: Hex | null;
}
export type Settlement = { state: 'paid' | 'already_paid' | 'open' | 'needs_review'; reason: string };

function termsJson(terms: PurchaseTerms): string { return json(terms); }
function parseTerms(text: string): PurchaseTerms {
  const raw = JSON.parse(text) as Record<string, string>;
  return {
    invoiceId: raw.invoiceId!, intentId: raw.intentId!, accountId: raw.accountId!, productId: raw.productId!,
    chainId: BigInt(raw.chainId!), token: raw.token as Address, payer: raw.payer as Address,
    recipient: raw.recipient as Address, units: BigInt(raw.units!), nonce: BigInt(raw.nonce!),
    maxFeePerGas: BigInt(raw.maxFeePerGas!), maxPriorityFeePerGas: BigInt(raw.maxPriorityFeePerGas!),
    gasLimit: BigInt(raw.gasLimit!), createdAt: raw.createdAt!,
  };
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
      CREATE TABLE IF NOT EXISTS purchases (
        invoice_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        terms_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('open','paid','needs_review')),
        reason TEXT NOT NULL,
        evidence_json TEXT
      );
      CREATE TABLE IF NOT EXISTS payment_intents (
        invoice_id TEXT PRIMARY KEY REFERENCES purchases(invoice_id),
        intent_id TEXT NOT NULL UNIQUE,
        chain_id TEXT NOT NULL,
        payer TEXT NOT NULL,
        nonce TEXT NOT NULL,
        tx_hash TEXT UNIQUE,
        signed_tx TEXT,
        submission TEXT NOT NULL,
        last_broadcast_at INTEGER,
        nonce_gap_since INTEGER,
        UNIQUE(chain_id,payer,nonce)
      );
      CREATE TABLE IF NOT EXISTS allocations (
        chain_id TEXT NOT NULL,
        tx_hash TEXT NOT NULL,
        log_index INTEGER NOT NULL,
        invoice_id TEXT NOT NULL UNIQUE REFERENCES purchases(invoice_id),
        evidence_json TEXT NOT NULL,
        PRIMARY KEY(chain_id,tx_hash,log_index)
      );
      CREATE TABLE IF NOT EXISTS entitlements (
        invoice_id TEXT PRIMARY KEY REFERENCES purchases(invoice_id),
        account_id TEXT NOT NULL,
        product_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id TEXT NOT NULL REFERENCES purchases(invoice_id),
        decision_json TEXT NOT NULL
      );
    `);
  }
  close(): void { if (this.db.isOpen) this.db.close(); }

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

  /**
   * The purchase that stops a new one: an open purchase, or one that needs review.
   * Until a person resolves a review, no second payment is created for the account.
   */
  unfinishedPurchase(accountId: string): { invoiceId: string; state: 'open' | 'needs_review' } | null {
    const row = this.db.prepare(`SELECT invoice_id, state FROM purchases WHERE account_id=? AND state IN ('open','needs_review')
      ORDER BY CASE state WHEN 'needs_review' THEN 0 ELSE 1 END, invoice_id LIMIT 1`).get(accountId);
    return row ? { invoiceId: String(row.invoice_id), state: String(row.state) as 'open' | 'needs_review' } : null;
  }
  /** One purchase per account at a time: while one is open or needs review, no second payment is created. */
  createPurchase(terms: PurchaseTerms): { created: true } | { created: false; open: string } {
    return this.atomic(() => {
      const unfinished = this.unfinishedPurchase(terms.accountId);
      if (unfinished) return { created: false, open: unfinished.invoiceId };
      this.db.prepare('INSERT INTO purchases VALUES (?,?,?,?,?,NULL)')
        .run(terms.invoiceId, terms.accountId, termsJson(terms), 'open', 'awaiting_signature');
      this.db.prepare('INSERT INTO payment_intents VALUES (?,?,?,?,?,NULL,NULL,?,NULL,NULL)')
        .run(terms.invoiceId, terms.intentId, terms.chainId.toString(), terms.payer.toLowerCase(),
          terms.nonce.toString(), 'awaiting_signature');
      return { created: true };
    });
  }
  terms(invoiceId: string): PurchaseTerms {
    const row = this.db.prepare('SELECT terms_json FROM purchases WHERE invoice_id=?').get(invoiceId);
    if (!row) throw new Error('Unknown invoice');
    return parseTerms(String(row.terms_json));
  }
  hasPurchase(invoiceId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM purchases WHERE invoice_id=?').get(invoiceId);
  }

  /**
   * Save the checked signed bytes and their hash in one commit, before sending.
   * The same bytes again are a no-op; different bytes for the same invoice are refused.
   */
  saveSigned(invoiceId: string, txHash: Hex, signedTx: Hex): 'saved' | 'already_saved' {
    return this.atomic(() => {
      const row = this.db.prepare('SELECT tx_hash FROM payment_intents WHERE invoice_id=?').get(invoiceId);
      if (!row) throw new Error('Unknown invoice');
      if (row.tx_hash !== null) {
        if (String(row.tx_hash) === txHash) return 'already_saved';
        throw new Error('A different signed payment is already saved for this invoice.');
      }
      this.db.prepare("UPDATE payment_intents SET tx_hash=?, signed_tx=?, submission='saved' WHERE invoice_id=?")
        .run(txHash, signedTx, invoiceId);
      this.db.prepare("UPDATE purchases SET reason='saved_before_submission' WHERE invoice_id=? AND state='open'")
        .run(invoiceId);
      return 'saved';
    });
  }
  markSubmission(invoiceId: string, submission: 'submission_unknown' | 'accepted', at: number): void {
    this.atomic(() => {
      const result = this.db.prepare('UPDATE payment_intents SET submission=?, last_broadcast_at=? WHERE invoice_id=?')
        .run(submission, at, invoiceId);
      if (result.changes !== 1) throw new Error('Unknown invoice');
      // What the paying program reads while it waits. Neither value means paid.
      this.db.prepare("UPDATE purchases SET reason=? WHERE invoice_id=? AND state='open'")
        .run(submission === 'accepted' ? 'accepted_by_node' : 'submission_result_unknown', invoiceId);
    });
  }
  /** When the payer's nonce was first seen used without our transaction. Cleared when that view goes away. */
  nonceGapSince(invoiceId: string, at: number | null): number | null {
    if (at === null) {
      this.db.prepare('UPDATE payment_intents SET nonce_gap_since=NULL WHERE invoice_id=?').run(invoiceId);
      return null;
    }
    this.db.prepare('UPDATE payment_intents SET nonce_gap_since=coalesce(nonce_gap_since, ?) WHERE invoice_id=?').run(at, invoiceId);
    const row = this.db.prepare('SELECT nonce_gap_since FROM payment_intents WHERE invoice_id=?').get(invoiceId);
    return Number(row!.nonce_gap_since);
  }
  markBroadcast(invoiceId: string, at: number): void {
    this.db.prepare('UPDATE payment_intents SET last_broadcast_at=? WHERE invoice_id=?').run(at, invoiceId);
  }
  signed(invoiceId: string): { txHash: Hex; signedTx: Hex; lastBroadcastAt: number | null } | null {
    const row = this.db.prepare('SELECT tx_hash, signed_tx, last_broadcast_at FROM payment_intents WHERE invoice_id=?').get(invoiceId);
    if (!row || row.tx_hash === null) return null;
    return { txHash: String(row.tx_hash) as Hex, signedTx: String(row.signed_tx) as Hex,
      lastBroadcastAt: row.last_broadcast_at === null ? null : Number(row.last_broadcast_at) };
  }
  intent(invoiceId: string): Intent {
    const terms = this.terms(invoiceId);
    const signed = this.signed(invoiceId);
    if (!signed) throw new Error('No saved signed payment for this invoice.');
    return {
      invoiceId: terms.invoiceId, intentId: terms.intentId, chainId: terms.chainId, token: terms.token,
      payer: terms.payer, recipient: terms.recipient, units: terms.units, nonce: terms.nonce, txHash: signed.txHash,
    };
  }
  status(invoiceId: string): PurchaseStatus {
    const row = this.db.prepare(`SELECT p.state, p.reason, i.submission, i.tx_hash FROM purchases p
      JOIN payment_intents i ON i.invoice_id=p.invoice_id WHERE p.invoice_id=?`).get(invoiceId);
    if (!row) throw new Error('Unknown invoice');
    return { invoiceId, state: String(row.state) as PurchaseState, reason: String(row.reason),
      submission: String(row.submission) as Submission, txHash: row.tx_hash === null ? null : String(row.tx_hash) as Hex };
  }
  /** Open purchases whose signed bytes are saved: the monitor tracks these. */
  trackedInvoiceIds(): string[] {
    return this.db.prepare(`SELECT p.invoice_id FROM purchases p JOIN payment_intents i ON i.invoice_id=p.invoice_id
      WHERE p.state='open' AND i.tx_hash IS NOT NULL ORDER BY p.invoice_id`).all().map(row => String(row.invoice_id));
  }
  counts(): { allocations: number; entitlements: number } {
    return {
      allocations: Number(this.db.prepare('SELECT count(*) AS n FROM allocations').get()!.n),
      entitlements: Number(this.db.prepare('SELECT count(*) AS n FROM entitlements').get()!.n),
    };
  }
  hasEntitlement(accountId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM entitlements e JOIN purchases p ON p.invoice_id=e.invoice_id
      WHERE e.account_id=? AND p.state='paid'`).get(accountId);
  }
  observe(invoiceId: string, decision: Decision): void {
    this.db.prepare('INSERT INTO observations(invoice_id,decision_json) VALUES (?,?)').run(invoiceId, json(decision));
  }
  /** Stop automatic handling. A person decides what happens next; the invoice stays unpaid. */
  needsReview(invoiceId: string, reason: string): void {
    this.db.prepare("UPDATE purchases SET state='needs_review', reason=? WHERE invoice_id=? AND state='open'")
      .run(reason, invoiceId);
  }
  setOpenReason(invoiceId: string, reason: string): void {
    this.db.prepare("UPDATE purchases SET reason=? WHERE invoice_id=? AND state='open'").run(reason, invoiceId);
  }

  private matchesIntent(intent: Intent, e: Evidence): boolean {
    return e.invoiceId === intent.invoiceId && e.intentId === intent.intentId &&
      e.chainId === intent.chainId && e.txHash === intent.txHash &&
      sameAddress(e.token, intent.token) && sameAddress(e.from, intent.payer) &&
      sameAddress(e.to, intent.recipient) && e.units === intent.units;
  }

  /** Allocation, paid state and entitlement share one commit, so a repeat cannot grant twice. */
  applyVerified(invoiceId: string, decision: Extract<Decision, { kind: 'verified' }>): Settlement {
    return this.atomic(() => {
      const intent = this.intent(invoiceId);
      const terms = this.terms(invoiceId);
      const current = this.status(invoiceId);
      this.observe(invoiceId, decision);
      const e = decision.evidence;
      if (!this.matchesIntent(intent, e)) throw new Error('Evidence is not bound to this invoice intent.');
      if (current.state === 'paid') return { state: 'already_paid', reason: 'same_evidence' };
      if (current.state !== 'open') return { state: current.state, reason: current.reason };
      const allocated = this.db.prepare('SELECT 1 FROM allocations WHERE chain_id=? AND tx_hash=? AND log_index=?')
        .get(e.chainId.toString(), e.txHash, e.logIndex);
      if (allocated) return { state: 'needs_review', reason: 'evidence_already_allocated' };
      this.db.prepare('INSERT INTO allocations VALUES (?,?,?,?,?)')
        .run(e.chainId.toString(), e.txHash, e.logIndex, invoiceId, json(e));
      this.db.prepare("UPDATE purchases SET state='paid', reason='verified_finalized_transfer', evidence_json=? WHERE invoice_id=?")
        .run(json(e), invoiceId);
      this.db.prepare('INSERT INTO entitlements VALUES (?,?,?)').run(invoiceId, terms.accountId, terms.productId);
      return { state: 'paid', reason: 'verified_finalized_transfer' };
    });
  }
}
