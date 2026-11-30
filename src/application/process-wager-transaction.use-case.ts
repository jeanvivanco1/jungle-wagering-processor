import { randomUUID } from "node:crypto";
import { Money, type MoneyProps } from "../domain/money";
import { InsufficientFundsError, LedgerDirection, Wallet, WalletLedgerEntry } from "../domain/wallet";
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
  type FailureCode,
} from "../domain/wager-transaction";
import {
  OutboxMessage,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from "../domain/events";
import { computePayloadHash } from "./payload-hash";

export class IdempotencyConflictError extends Error {
  constructor() {
    super("Idempotency-Key already used with a different payload");
    this.name = "IdempotencyConflictError";
  }
}

export interface SubmitWagerCommand {
  idempotencyKey: string;
  correlationId: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
}

export interface SubmitWagerResult {
  transactionId: string;
  status: WagerTransactionStatus;
  failureCode?: FailureCode;
  balance: MoneyProps;
  idempotentReplay: boolean;
}

export interface TransactionUnitOfWork {
  runInTransaction<T>(fn: (txCtx: WageringTxContext) => Promise<T>): Promise<T>;
}

export interface WageringTxContext {
  findByIdempotencyKey(key: string): Promise<WagerTransaction | null>;
  findByProviderExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | null>;
  findProcessedReversal(
    providerId: string,
    referenceTransactionId: string,
    kind: WagerTransactionKind.Refund | WagerTransactionKind.Rollback,
  ): Promise<WagerTransaction | null>;
  lockWalletById(walletId: string): Promise<Wallet | null>;
  saveTransaction(tx: WagerTransaction): Promise<void>;
  saveWallet(wallet: Wallet): Promise<void>;
  saveLedgerEntry(entry: WalletLedgerEntry): Promise<void>;
  enqueueOutbox(msg: OutboxMessage): Promise<void>;
}

export class ProcessWagerTransactionUseCase {
  constructor(private readonly uow: TransactionUnitOfWork) {}

  async execute(cmd: SubmitWagerCommand): Promise<SubmitWagerResult> {
    const money = Money.from(cmd.money);
    const payloadHash = computePayloadHash({
      providerId: cmd.providerId,
      externalTransactionId: cmd.externalTransactionId,
      playerId: cmd.playerId,
      walletId: cmd.walletId,
      roundId: cmd.roundId,
      gameId: cmd.gameId,
      kind: cmd.kind,
      amount: money.toJSON().amount,
      currency: money.currency,
      referenceExternalTransactionId: cmd.referenceExternalTransactionId,
    });

    const now = new Date();

    return this.uow.runInTransaction(async (ctx) => {
      const existing = await ctx.findByIdempotencyKey(cmd.idempotencyKey);
      if (existing) {
        if (!existing.matchesPayload(payloadHash)) {
          throw new IdempotencyConflictError();
        }
        const wallet = await ctx.lockWalletById(existing.walletId);
        return {
          transactionId: existing.id,
          status: existing.status,
          failureCode: existing.failureCode,
          balance: (wallet?.balance ?? Money.zero(existing.money.currency)).toJSON(),
          idempotentReplay: true,
        };
      }

      const wallet = await ctx.lockWalletById(cmd.walletId);
      if (!wallet) {
        throw new Error(`Wallet not found: ${cmd.walletId}`);
      }

      const tx = WagerTransaction.create({
        id: randomUUID(),
        providerId: cmd.providerId,
        externalTransactionId: cmd.externalTransactionId,
        idempotencyKey: cmd.idempotencyKey,
        payloadHash,
        walletId: cmd.walletId,
        playerId: cmd.playerId,
        roundId: cmd.roundId,
        gameId: cmd.gameId,
        kind: cmd.kind,
        money,
        referenceExternalTransactionId: cmd.referenceExternalTransactionId,
        createdAt: now,
      });

      const eventCtx = { correlationId: cmd.correlationId, causationId: tx.id, occurredAt: now };

      const rejectWith = async (code: FailureCode) => {
        tx.reject(code, now);
        await ctx.saveTransaction(tx);
        await ctx.enqueueOutbox(
          OutboxMessage.enqueue(
            WagerTransactionRejected.create(
              {
                transactionId: tx.id,
                providerId: tx.providerId,
                externalTransactionId: tx.externalTransactionId,
                walletId: wallet.id,
                failureCode: code,
              },
              eventCtx,
            ),
          ),
        );
        return {
          transactionId: tx.id,
          status: tx.status,
          failureCode: tx.failureCode,
          balance: wallet.balance.toJSON(),
          idempotentReplay: false,
        };
      };

      if (tx.money.currency !== wallet.currency) {
        return rejectWith("CURRENCY_MISMATCH");
      }

      let refTx: WagerTransaction | undefined;
      if (tx.requiresReference() && tx.referenceExternalTransactionId) {
        const foundRef = await ctx.findByProviderExternalId(
          tx.providerId,
          tx.referenceExternalTransactionId,
        );

        if (!foundRef) {
          tx.markPendingReference();
          await ctx.saveTransaction(tx);
          await ctx.enqueueOutbox(
            OutboxMessage.enqueue(
              WagerTransactionPendingReference.create(
                {
                  transactionId: tx.id,
                  providerId: tx.providerId,
                  externalTransactionId: tx.externalTransactionId,
                  walletId: wallet.id,
                  referenceExternalTransactionId: tx.referenceExternalTransactionId,
                },
                eventCtx,
              ),
            ),
          );
          return {
            transactionId: tx.id,
            status: tx.status,
            balance: wallet.balance.toJSON(),
            idempotentReplay: false,
          };
        }

        if (foundRef.status !== WagerTransactionStatus.Processed) {
          tx.markPendingReference();
          await ctx.saveTransaction(tx);
          return {
            transactionId: tx.id,
            status: tx.status,
            balance: wallet.balance.toJSON(),
            idempotentReplay: false,
          };
        }

        const sameContext =
          foundRef.playerId === tx.playerId &&
          foundRef.walletId === tx.walletId &&
          foundRef.roundId === tx.roundId &&
          foundRef.money.currency === tx.money.currency;

        if (!sameContext) {
          return rejectWith("INVALID_REFERENCE");
        }

        if (tx.kind === WagerTransactionKind.Refund && foundRef.kind !== WagerTransactionKind.Bet) {
          return rejectWith("INVALID_REFERENCE");
        }

        if (
          tx.kind === WagerTransactionKind.Rollback &&
          ![
            WagerTransactionKind.Bet,
            WagerTransactionKind.Win,
            WagerTransactionKind.Refund,
          ].includes(foundRef.kind)
        ) {
          return rejectWith("INVALID_REFERENCE");
        }

        if (!tx.money.equals(foundRef.money)) {
          return rejectWith("AMOUNT_MISMATCH");
        }

        const dupReversal = await ctx.findProcessedReversal(
          tx.providerId,
          foundRef.id,
          tx.kind as WagerTransactionKind.Refund | WagerTransactionKind.Rollback,
        );
        if (dupReversal) {
          return rejectWith("DUPLICATE_REVERSAL");
        }

        refTx = foundRef;
      }

      if (!tx.affectsBalance()) {
        tx.markProcessed(refTx?.id, now);
        await ctx.saveTransaction(tx);
        await ctx.enqueueOutbox(
          OutboxMessage.enqueue(
            WagerTransactionProcessed.create(
              {
                transactionId: tx.id,
                providerId: tx.providerId,
                externalTransactionId: tx.externalTransactionId,
                walletId: wallet.id,
                playerId: tx.playerId,
                roundId: tx.roundId,
                kind: tx.kind,
                money: tx.money.toJSON(),
              },
              eventCtx,
            ),
          ),
        );
        return {
          transactionId: tx.id,
          status: tx.status,
          balance: wallet.balance.toJSON(),
          idempotentReplay: false,
        };
      }

      const direction = tx.ledgerDirectionFor(refTx);
      let entry: WalletLedgerEntry;

      try {
        if (direction === LedgerDirection.Debit) {
          entry = wallet.debit({
            entryId: randomUUID(),
            transactionId: tx.id,
            amount: tx.money,
            at: now,
          });
        } else {
          entry = wallet.credit({
            entryId: randomUUID(),
            transactionId: tx.id,
            amount: tx.money,
            at: now,
          });
        }
      } catch (err) {
        if (err instanceof InsufficientFundsError) {
          const code: FailureCode = tx.requiresReference()
            ? "INSUFFICIENT_FUNDS_FOR_REVERSAL"
            : "INSUFFICIENT_FUNDS";
          return rejectWith(code);
        }
        throw err;
      }

      tx.markProcessed(refTx?.id, now);
      await ctx.saveTransaction(tx);
      await ctx.saveLedgerEntry(entry);
      await ctx.saveWallet(wallet);

      await ctx.enqueueOutbox(
        OutboxMessage.enqueue(
          WagerTransactionProcessed.create(
            {
              transactionId: tx.id,
              providerId: tx.providerId,
              externalTransactionId: tx.externalTransactionId,
              walletId: wallet.id,
              playerId: tx.playerId,
              roundId: tx.roundId,
              kind: tx.kind,
              money: tx.money.toJSON(),
            },
            eventCtx,
          ),
        ),
      );

      await ctx.enqueueOutbox(
        OutboxMessage.enqueue(
          WalletBalanceChanged.from(
            {
              walletId: wallet.id,
              walletVersion: wallet.version,
              transactionId: tx.id,
              direction,
              money: tx.money.toJSON(),
              balanceBefore: entry.balanceBefore.toJSON(),
              balanceAfter: entry.balanceAfter.toJSON(),
            },
            eventCtx,
          ),
        ),
      );

      return {
        transactionId: tx.id,
        status: tx.status,
        balance: wallet.balance.toJSON(),
        idempotentReplay: false,
      };
    });
  }
}
