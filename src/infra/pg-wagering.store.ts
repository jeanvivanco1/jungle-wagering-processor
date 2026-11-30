import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { Money, type MoneyProps } from "../domain/money";
import {
  InsufficientFundsError,
  LedgerDirection,
  Wallet,
  WalletLedgerEntry,
} from "../domain/wallet";
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
  type FailureCode,
} from "../domain/wager-transaction";
import { OutboxMessage, WalletBalanceChanged } from "../domain/events";
import type { TransactionUnitOfWork, WageringTxContext } from "../application/process-wager-transaction.use-case";

function fmtAmount(v: string | number): string {
  const n = typeof v === "number" ? v : Number(v);
  return n.toFixed(2);
}

function mapTxRow(row: any): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: row.id,
    providerId: row.provider_id,
    externalTransactionId: row.external_transaction_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    walletId: row.wallet_id,
    playerId: row.player_id,
    roundId: row.round_id,
    gameId: row.game_id,
    kind: row.kind as WagerTransactionKind,
    money: Money.from({ amount: fmtAmount(row.amount), currency: row.currency }),
    referenceExternalTransactionId: row.reference_external_transaction_id ?? undefined,
    createdAt: new Date(row.created_at),
    status: row.status as WagerTransactionStatus,
    referenceTransactionId: row.reference_transaction_id ?? undefined,
    failureCode: (row.failure_code as FailureCode) ?? undefined,
    processedAt: row.processed_at ? new Date(row.processed_at) : undefined,
  });
}

function mapWalletRow(row: any): Wallet {
  return Wallet.rehydrate({
    id: row.id,
    playerId: row.player_id,
    currency: row.currency,
    balance: Money.from({ amount: fmtAmount(row.balance), currency: row.currency }),
    version: Number(row.version),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  });
}

export class PgWageringStore implements TransactionUnitOfWork {
  constructor(public readonly pool: Pool) {}

  private buildCtx(client: PoolClient): WageringTxContext {
    return {
      async findByIdempotencyKey(key: string) {
        const res = await client.query(`SELECT * FROM wager_transactions WHERE idempotency_key = $1`, [key]);
        return res.rows[0] ? mapTxRow(res.rows[0]) : null;
      },

      async findByProviderExternalId(providerId: string, externalTransactionId: string) {
        const res = await client.query(
          `SELECT * FROM wager_transactions WHERE provider_id = $1 AND external_transaction_id = $2`,
          [providerId, externalTransactionId],
        );
        return res.rows[0] ? mapTxRow(res.rows[0]) : null;
      },

      async findProcessedReversal(providerId: string, referenceTransactionId: string, kind) {
        const res = await client.query(
          `SELECT * FROM wager_transactions
           WHERE provider_id = $1
             AND reference_transaction_id = $2
             AND kind = $3
             AND status = 'PROCESSED'
           LIMIT 1`,
          [providerId, referenceTransactionId, kind],
        );
        return res.rows[0] ? mapTxRow(res.rows[0]) : null;
      },

      async lockWalletById(walletId: string) {
        const res = await client.query(
          `SELECT * FROM wallets WHERE id = $1 FOR UPDATE`,
          [walletId],
        );
        return res.rows[0] ? mapWalletRow(res.rows[0]) : null;
      },

      async saveTransaction(tx: WagerTransaction) {
        await client.query(
          `INSERT INTO wager_transactions (
            id, provider_id, external_transaction_id, idempotency_key, payload_hash,
            wallet_id, player_id, round_id, game_id, kind, amount, currency,
            reference_external_transaction_id, reference_transaction_id,
            status, failure_code, created_at, processed_at
          ) VALUES (
            $1,$2,$3,$4,$5,
            $6,$7,$8,$9,$10,$11,$12,
            $13,$14,$15,$16,$17,$18
          )
          ON CONFLICT (id) DO UPDATE SET
            status = EXCLUDED.status,
            reference_transaction_id = EXCLUDED.reference_transaction_id,
            failure_code = EXCLUDED.failure_code,
            processed_at = EXCLUDED.processed_at`,
          [
            tx.id,
            tx.providerId,
            tx.externalTransactionId,
            tx.idempotencyKey,
            tx.payloadHash,
            tx.walletId,
            tx.playerId,
            tx.roundId,
            tx.gameId,
            tx.kind,
            tx.money.toJSON().amount,
            tx.money.currency,
            tx.referenceExternalTransactionId ?? null,
            tx.referenceTransactionId ?? null,
            tx.status,
            tx.failureCode ?? null,
            tx.createdAt,
            tx.processedAt ?? null,
          ],
        );
      },

      async saveWallet(wallet: Wallet) {
        await client.query(
          `UPDATE wallets
           SET balance = $2, version = $3, updated_at = $4
           WHERE id = $1`,
          [wallet.id, wallet.balance.toJSON().amount, wallet.version, wallet.updatedAt],
        );
      },

      async saveLedgerEntry(entry: WalletLedgerEntry) {
        await client.query(
          `INSERT INTO wallet_ledger_entries (
            id, wallet_id, transaction_id, direction, amount, currency,
            balance_before, balance_after, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            entry.id,
            entry.walletId,
            entry.transactionId,
            entry.direction,
            entry.money.toJSON().amount,
            entry.money.currency,
            entry.balanceBefore.toJSON().amount,
            entry.balanceAfter.toJSON().amount,
            entry.createdAt,
          ],
        );
      },

      async enqueueOutbox(msg: OutboxMessage) {
        await client.query(
          `INSERT INTO outbox_messages (
            id, aggregate_id, event_type, payload, occurred_at, attempts, next_attempt_at, published_at
          ) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8)`,
          [
            msg.id,
            msg.aggregateId,
            msg.eventType,
            JSON.stringify(msg.payload),
            msg.occurredAt,
            msg.attempts,
            msg.nextAttemptAt,
            msg.publishedAt ?? null,
          ],
        );
      },
    };
  }

  async runInTransaction<T>(fn: (txCtx: WageringTxContext) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(this.buildCtx(client));
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async openWallet(params: { playerId: string; initialBalance: MoneyProps; correlationId: string }) {
    const initial = Money.from(params.initialBalance);
    const now = new Date();
    const wallet = Wallet.open({ id: randomUUID(), playerId: params.playerId, initialBalance: initial, now });

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [wallet.id, wallet.playerId, wallet.currency, wallet.balance.toJSON().amount, wallet.version, wallet.createdAt, wallet.updatedAt],
      );

      if (initial.isPositive()) {
        const txId = randomUUID();
        const entry = WalletLedgerEntry.create({
          id: randomUUID(),
          walletId: wallet.id,
          transactionId: txId,
          direction: LedgerDirection.Credit,
          money: initial,
          balanceBefore: Money.zero(wallet.currency),
          balanceAfter: initial,
          createdAt: now,
        });

        await client.query(
          `INSERT INTO wager_transactions (
            id, provider_id, external_transaction_id, idempotency_key, payload_hash,
            wallet_id, player_id, round_id, game_id, kind, amount, currency,
            status, created_at, processed_at
          ) VALUES ($1,'system',$2,$3,'opening',$4,$5,'opening','opening','OPENING',$6,$7,'PROCESSED',$8,$8)`,
          [txId, txId, `opening:${wallet.id}`, wallet.id, wallet.playerId, initial.toJSON().amount, wallet.currency, now],
        );

        await client.query(
          `INSERT INTO wallet_ledger_entries (
            id, wallet_id, transaction_id, direction, amount, currency,
            balance_before, balance_after, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            entry.id,
            entry.walletId,
            entry.transactionId,
            entry.direction,
            entry.money.toJSON().amount,
            entry.money.currency,
            entry.balanceBefore.toJSON().amount,
            entry.balanceAfter.toJSON().amount,
            entry.createdAt,
          ],
        );

        const outboxMsg = OutboxMessage.enqueue(
          WalletBalanceChanged.from(
            {
              walletId: wallet.id,
              walletVersion: wallet.version,
              transactionId: txId,
              direction: LedgerDirection.Credit,
              money: initial.toJSON(),
              balanceBefore: Money.zero(wallet.currency).toJSON(),
              balanceAfter: initial.toJSON(),
            },
            { correlationId: params.correlationId, causationId: txId, occurredAt: now },
          ),
        );

        await client.query(
          `INSERT INTO outbox_messages (
            id, aggregate_id, event_type, payload, occurred_at, attempts, next_attempt_at, published_at
          ) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8)`,
          [
            outboxMsg.id,
            outboxMsg.aggregateId,
            outboxMsg.eventType,
            JSON.stringify(outboxMsg.payload),
            outboxMsg.occurredAt,
            outboxMsg.attempts,
            outboxMsg.nextAttemptAt,
            null,
          ],
        );
      }

      await client.query("COMMIT");
      return wallet.toJSON();
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getWallet(walletId: string) {
    const res = await this.pool.query(`SELECT * FROM wallets WHERE id = $1`, [walletId]);
    return res.rows[0] ? mapWalletRow(res.rows[0]).toJSON() : null;
  }

  async reconcileWallet(walletId: string) {
    const wRes = await this.pool.query(`SELECT * FROM wallets WHERE id = $1`, [walletId]);
    if (!wRes.rows[0]) return null;
    const wallet = mapWalletRow(wRes.rows[0]);

    const lRes = await this.pool.query(
      `SELECT direction, amount FROM wallet_ledger_entries WHERE wallet_id = $1 ORDER BY created_at ASC, id ASC`,
      [walletId],
    );

    let calc = Money.zero(wallet.currency);
    for (const row of lRes.rows) {
      const amt = Money.from({ amount: fmtAmount(row.amount), currency: wallet.currency });
      calc = row.direction === LedgerDirection.Credit ? calc.add(amt) : calc.subtract(amt);
      if (calc.isNegative()) throw new InsufficientFundsError("Negative ledger replay");
    }

    const diffAmount = wallet.balance.isLessThan(calc)
      ? calc.subtract(wallet.balance)
      : wallet.balance.subtract(calc);

    const consistent = wallet.balance.equals(calc);
    if (!consistent) {
      console.error(
        JSON.stringify({
          level: "error",
          msg: "wallet_reconciliation_mismatch",
          walletId,
          stored: wallet.balance.toJSON(),
          calculated: calc.toJSON(),
        }),
      );
    }

    return {
      walletId: wallet.id,
      storedBalance: wallet.balance.toJSON(),
      calculatedBalance: calc.toJSON(),
      difference: diffAmount.toJSON(),
      consistent,
      checkedEntries: lRes.rows.length,
    };
  }
}
