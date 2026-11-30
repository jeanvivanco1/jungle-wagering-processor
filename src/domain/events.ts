import { randomUUID } from "node:crypto";
import { LedgerDirection } from "./wallet";
import type { MoneyProps } from "./money";

export interface EventContext {
  correlationId: string;
  causationId?: string;
  occurredAt?: Date;
}

export interface IntegrationEventProps<T> {
  eventId: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: Date;
  data: T;
}

export abstract class IntegrationEvent<T> {
  abstract readonly eventType: string;
  abstract readonly version: number;

  readonly eventId: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly occurredAt: Date;
  readonly data: Readonly<T>;

  protected constructor(props: IntegrationEventProps<T>) {
    this.eventId = props.eventId;
    this.aggregateId = props.aggregateId;
    this.correlationId = props.correlationId;
    this.causationId = props.causationId;
    this.occurredAt = props.occurredAt;
    this.data = Object.freeze({ ...props.data });
  }

  toJSON() {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      aggregateId: this.aggregateId,
      correlationId: this.correlationId,
      causationId: this.causationId,
      occurredAt: this.occurredAt.toISOString(),
      version: this.version,
      data: this.data,
    };
  }
}

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = "WalletBalanceChanged";
  readonly version = 1;

  static from(
    params: {
      walletId: string;
      walletVersion: number;
      transactionId: string;
      direction: LedgerDirection;
      money: MoneyProps;
      balanceBefore: MoneyProps;
      balanceAfter: MoneyProps;
    },
    ctx: EventContext,
  ): WalletBalanceChanged {
    return new WalletBalanceChanged({
      eventId: randomUUID(),
      aggregateId: params.walletId,
      correlationId: ctx.correlationId,
      causationId: ctx.causationId,
      occurredAt: ctx.occurredAt ?? new Date(),
      data: params,
    });
  }
}

export class WagerTransactionProcessed extends IntegrationEvent<{
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  kind: string;
  money: MoneyProps;
}> {
  readonly eventType = "WagerTransactionProcessed";
  readonly version = 1;

  static create(
    data: {
      transactionId: string;
      providerId: string;
      externalTransactionId: string;
      walletId: string;
      playerId: string;
      roundId: string;
      kind: string;
      money: MoneyProps;
    },
    ctx: EventContext,
  ) {
    return new WagerTransactionProcessed({
      eventId: randomUUID(),
      aggregateId: data.transactionId,
      correlationId: ctx.correlationId,
      causationId: ctx.causationId,
      occurredAt: ctx.occurredAt ?? new Date(),
      data,
    });
  }
}

export class WagerTransactionRejected extends IntegrationEvent<{
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  failureCode: string;
}> {
  readonly eventType = "WagerTransactionRejected";
  readonly version = 1;

  static create(
    data: {
      transactionId: string;
      providerId: string;
      externalTransactionId: string;
      walletId: string;
      failureCode: string;
    },
    ctx: EventContext,
  ) {
    return new WagerTransactionRejected({
      eventId: randomUUID(),
      aggregateId: data.transactionId,
      correlationId: ctx.correlationId,
      causationId: ctx.causationId,
      occurredAt: ctx.occurredAt ?? new Date(),
      data,
    });
  }
}

export class WagerTransactionPendingReference extends IntegrationEvent<{
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  referenceExternalTransactionId: string;
}> {
  readonly eventType = "WagerTransactionPendingReference";
  readonly version = 1;

  static create(
    data: {
      transactionId: string;
      providerId: string;
      externalTransactionId: string;
      walletId: string;
      referenceExternalTransactionId: string;
    },
    ctx: EventContext,
  ) {
    return new WagerTransactionPendingReference({
      eventId: randomUUID(),
      aggregateId: data.transactionId,
      correlationId: ctx.correlationId,
      causationId: ctx.causationId,
      occurredAt: ctx.occurredAt ?? new Date(),
      data,
    });
  }
}

export class OutboxMessage {
  private constructor(
    public readonly id: string,
    public readonly aggregateId: string,
    public readonly eventType: string,
    public readonly payload: Readonly<Record<string, unknown>>,
    public readonly occurredAt: Date,
    private _attempts: number,
    private _nextAttemptAt: Date,
    private _publishedAt?: Date,
  ) {}

  static enqueue(event: IntegrationEvent<unknown>): OutboxMessage {
    const serialized = event.toJSON() as unknown as Record<string, unknown>;
    return new OutboxMessage(
      event.eventId,
      event.aggregateId,
      event.eventType,
      serialized,
      event.occurredAt,
      0,
      event.occurredAt,
      undefined,
    );
  }

  get attempts(): number {
    return this._attempts;
  }

  get nextAttemptAt(): Date {
    return this._nextAttemptAt;
  }

  get publishedAt(): Date | undefined {
    return this._publishedAt;
  }

  isPending(): boolean {
    return this._publishedAt === undefined;
  }

  isDue(now: Date): boolean {
    return this.isPending() && this._nextAttemptAt.getTime() <= now.getTime();
  }

  markPublished(at: Date): void {
    this._publishedAt = at;
  }

  scheduleRetry(now: Date, baseDelayMs = 1000): void {
    this._attempts += 1;
    const delay = Math.min(baseDelayMs * 2 ** (this._attempts - 1), 60_000);
    this._nextAttemptAt = new Date(now.getTime() + delay);
  }
}
