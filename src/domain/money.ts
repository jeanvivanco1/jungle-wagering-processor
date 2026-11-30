import Decimal from "decimal.js";

export interface MoneyProps {
  amount: string;
  currency: string;
}

const AMOUNT_REGEX = /^(0|[1-9]\d*)\.\d{2}$/;

export class InvalidMoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidMoneyError";
  }
}

export class CurrencyMismatchError extends Error {
  constructor(expected: string, actual: string) {
    super(`Currency mismatch: expected ${expected}, got ${actual}`);
    this.name = "CurrencyMismatchError";
  }
}

export class Money {
  private constructor(
    private readonly value: Decimal,
    public readonly currency: string,
  ) {}

  static from(props: MoneyProps): Money {
    const currency = props.currency?.trim().toUpperCase();
    if (!currency || currency.length !== 3) {
      throw new InvalidMoneyError("Currency must be a valid ISO-4217 code");
    }

    if (typeof props.amount !== "string" || !AMOUNT_REGEX.test(props.amount)) {
      throw new InvalidMoneyError(
        `Invalid money amount "${props.amount}". Expected decimal string with exactly 2 decimal places`,
      );
    }

    const dec = new Decimal(props.amount);
    if (!dec.isFinite() || dec.isNaN() || dec.isNegative()) {
      throw new InvalidMoneyError(`Money amount must be non-negative and finite: "${props.amount}"`);
    }

    return new Money(dec.toDecimalPlaces(2, Decimal.ROUND_DOWN), currency);
  }

  static zero(currency: string): Money {
    return Money.from({ amount: "0.00", currency });
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.plus(other.value).toDecimalPlaces(2), this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.minus(other.value).toDecimalPlaces(2), this.currency);
  }

  negate(): Money {
    return new Money(this.value.negated().toDecimalPlaces(2), this.currency);
  }

  isZero(): boolean {
    return this.value.isZero();
  }

  isPositive(): boolean {
    return this.value.isGreaterThan(0);
  }

  isNegative(): boolean {
    return this.value.isLessThan(0);
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.lessThan(other.value);
  }

  equals(other: Money): boolean {
    if (this.currency !== other.currency) return false;
    return this.value.equals(other.value);
  }

  toJSON(): MoneyProps {
    return {
      amount: this.value.toFixed(2),
      currency: this.currency,
    };
  }

  toString(): string {
    return `${this.value.toFixed(2)} ${this.currency}`;
  }
}
