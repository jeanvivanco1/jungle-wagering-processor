import { CurrencyMismatchError, Money, type MoneyProps } from "./money";

export class InsufficientFundsError extends Error {
  constructor(message = "Insufficient wallet balance") {
    super(message);
    this.name = "InsufficientFundsError";
  }
}

export class InvalidLedgerEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidLedgerEntryError";
  }
}

export enum LedgerDirection {
  Debit = "DEBIT",
  Credit = "CREDIT",
}

export interface CreateLedgerEntryProps {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  createdAt: Date;
}

export class WalletLedgerEntry {
  private constructor(
    public readonly id: string,
    public readonly walletId: string,
    public readonly transactionId: string,
    public readonly direction: LedgerDirection,
    public readonly money: Money,
    public readonly balanceBefore: Money,
    public readonly balanceAfter: Money,
    public readonly createdAt: Date,
  ) {}

  static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    const entry = new WalletLedgerEntry(
      props.id,
      props.walletId,
      props.transactionId,
      props.direction,
      props.money,
      props.balanceBefore,
      props.balanceAfter,
      props.createdAt,
    );

    if (!entry.isBalanced()) {
      throw new InvalidLedgerEntryError("Ledger entry arithmetic does not match balanceBefore and balanceAfter");
    }

    return entry;
  }

  static rehydrate(props: CreateLedgerEntryProps): WalletLedgerEntry {
    return new WalletLedgerEntry(
      props.id,
      props.walletId,
      props.transactionId,
      props.direction,
      props.money,
      props.balanceBefore,
      props.balanceAfter,
      props.createdAt,
    );
  }

  isBalanced(): boolean {
    try {
      const expected =
        this.direction === LedgerDirection.Credit
          ? this.balanceBefore.add(this.money)
          : this.balanceBefore.subtract(this.money);
      return expected.equals(this.balanceAfter) && !this.balanceAfter.isNegative();
    } catch {
      return false;
    }
  }
}

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: {
    id: string;
    playerId: string;
    initialBalance: Money;
    now?: Date;
  }): Wallet {
    const now = props.now ?? new Date();
    return new Wallet(
      props.id,
      props.playerId,
      props.initialBalance.currency,
      props.initialBalance,
      1,
      now,
      now,
    );
  }

  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  private assertSameCurrency(money: Money): void {
    if (this.currency !== money.currency) {
      throw new CurrencyMismatchError(this.currency, money.currency);
    }
  }

  debit(params: {
    entryId: string;
    transactionId: string;
    amount: Money;
    at: Date;
  }): WalletLedgerEntry {
    this.assertSameCurrency(params.amount);
    if (this._balance.isLessThan(params.amount)) {
      throw new InsufficientFundsError();
    }

    const before = this._balance;
    const after = before.subtract(params.amount);

    const entry = WalletLedgerEntry.create({
      id: params.entryId,
      walletId: this.id,
      transactionId: params.transactionId,
      direction: LedgerDirection.Debit,
      money: params.amount,
      balanceBefore: before,
      balanceAfter: after,
      createdAt: params.at,
    });

    this._balance = after;
    this._version += 1;
    this._updatedAt = params.at;
    return entry;
  }

  credit(params: {
    entryId: string;
    transactionId: string;
    amount: Money;
    at: Date;
  }): WalletLedgerEntry {
    this.assertSameCurrency(params.amount);
    if (params.amount.isZero()) {
      throw new Error("Credit amount must be positive");
    }

    const before = this._balance;
    const after = before.add(params.amount);

    const entry = WalletLedgerEntry.create({
      id: params.entryId,
      walletId: this.id,
      transactionId: params.transactionId,
      direction: LedgerDirection.Credit,
      money: params.amount,
      balanceBefore: before,
      balanceAfter: after,
      createdAt: params.at,
    });

    this._balance = after;
    this._version += 1;
    this._updatedAt = params.at;
    return entry;
  }

  toJSON() {
    return {
      id: this.id,
      playerId: this.playerId,
      balance: this._balance.toJSON() as MoneyProps,
      version: this._version,
    };
  }
}
