import { describe, expect, it } from "bun:test";
import { CurrencyMismatchError, InvalidMoneyError, Money } from "../src/domain/money";
import { Wallet } from "../src/domain/wallet";
import { WagerTransactionKind, WagerTransactionStatus } from "../src/domain/wager-transaction";
import {
  IdempotencyConflictError,
  ProcessWagerTransactionUseCase,
  type SubmitWagerCommand,
  type TransactionUnitOfWork,
  type WageringTxContext,
} from "../src/application/process-wager-transaction.use-case";

function createInMemoryUoW(initialWallets: Wallet[]): TransactionUnitOfWork {
  const wallets = new Map(initialWallets.map((w) => [w.id, w]));
  const txsById = new Map<string, any>();
  const txsByIdemp = new Map<string, any>();
  const txsByExt = new Map<string, any>();
  const ledger: any[] = [];
  const outbox: any[] = [];

  const ctx: WageringTxContext = {
    async findByIdempotencyKey(key) {
      return txsByIdemp.get(key) ?? null;
    },
    async findByProviderExternalId(providerId, externalTransactionId) {
      return txsByExt.get(`${providerId}:${externalTransactionId}`) ?? null;
    },
    async findProcessedReversal(providerId, referenceTransactionId, kind) {
      for (const tx of txsById.values()) {
        if (
          tx.providerId === providerId &&
          tx.referenceTransactionId === referenceTransactionId &&
          tx.kind === kind &&
          tx.status === WagerTransactionStatus.Processed
        ) {
          return tx;
        }
      }
      return null;
    },
    async lockWalletById(walletId) {
      return wallets.get(walletId) ?? null;
    },
    async saveTransaction(tx) {
      txsById.set(tx.id, tx);
      txsByIdemp.set(tx.idempotencyKey, tx);
      txsByExt.set(`${tx.providerId}:${tx.externalTransactionId}`, tx);
    },
    async saveWallet(wallet) {
      wallets.set(wallet.id, wallet);
    },
    async saveLedgerEntry(entry) {
      ledger.push(entry);
    },
    async enqueueOutbox(msg) {
      outbox.push(msg);
    },
  };

  return {
    async runInTransaction(fn) {
      return fn(ctx);
    },
  };
}

describe("Money & Wagering invariants", () => {
  it("rejects invalid money formats and currency mismatch", () => {
    expect(() => Money.from({ amount: "10.5", currency: "BRL" })).toThrow(InvalidMoneyError);
    expect(() => Money.from({ amount: "1e2", currency: "BRL" })).toThrow(InvalidMoneyError);
    expect(() => Money.from({ amount: "-1.00", currency: "BRL" })).toThrow(InvalidMoneyError);
    expect(() =>
      Money.from({ amount: "10.00", currency: "BRL" }).add(Money.from({ amount: "5.00", currency: "USD" })),
    ).toThrow(CurrencyMismatchError);
  });

  it("handles idempotent replay and rejects conflicting payload", async () => {
    const wallet = Wallet.open({
      id: "w-1",
      playerId: "p-1",
      initialBalance: Money.from({ amount: "100.00", currency: "BRL" }),
    });
    const useCase = new ProcessWagerTransactionUseCase(createInMemoryUoW([wallet]));

    const cmd: SubmitWagerCommand = {
      idempotencyKey: "prov-a:tx-1",
      correlationId: "corr-1",
      providerId: "prov-a",
      externalTransactionId: "tx-1",
      playerId: "p-1",
      walletId: "w-1",
      roundId: "r-1",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Bet,
      money: { amount: "25.00", currency: "BRL" },
    };

    const first = await useCase.execute(cmd);
    expect(first.status).toBe(WagerTransactionStatus.Processed);
    expect(first.balance.amount).toBe("75.00");
    expect(first.idempotentReplay).toBe(false);

    const replay = await useCase.execute(cmd);
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.balance.amount).toBe("75.00");

    await expect(
      useCase.execute({ ...cmd, money: { amount: "30.00", currency: "BRL" } }),
    ).rejects.toThrow(IdempotencyConflictError);
  });

  it("marks out-of-order refund as PENDING_REFERENCE", async () => {
    const wallet = Wallet.open({
      id: "w-1",
      playerId: "p-1",
      initialBalance: Money.from({ amount: "100.00", currency: "BRL" }),
    });
    const useCase = new ProcessWagerTransactionUseCase(createInMemoryUoW([wallet]));

    const res = await useCase.execute({
      idempotencyKey: "prov-a:ref-1",
      correlationId: "corr-2",
      providerId: "prov-a",
      externalTransactionId: "ref-1",
      playerId: "p-1",
      walletId: "w-1",
      roundId: "r-1",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Refund,
      money: { amount: "25.00", currency: "BRL" },
      referenceExternalTransactionId: "bet-missing",
    });

    expect(res.status).toBe(WagerTransactionStatus.PendingReference);
    expect(res.balance.amount).toBe("100.00");
  });
});
