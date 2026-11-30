import {
  Body,
  CanActivate,
  ConflictException,
  Controller,
  ExecutionContext,
  Get,
  Headers,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from "@nestjs/common";
import {
  IdempotencyConflictError,
  ProcessWagerTransactionUseCase,
} from "./application/process-wager-transaction.use-case";
import { PgWageringStore } from "./infra/pg-wagering.store";
import type { MoneyProps } from "./domain/money";
import type { WagerTransactionKind } from "./domain/wager-transaction";

@Injectable()
export class NoopAuthGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    return true;
  }
}

@Controller()
@UseGuards(NoopAuthGuard)
export class WageringController {
  private readonly useCase: ProcessWagerTransactionUseCase;

  constructor(private readonly store: PgWageringStore) {
    this.useCase = new ProcessWagerTransactionUseCase(store);
  }

  @Get("health/live")
  live() {
    return { status: "ok" };
  }

  @Get("health/ready")
  async ready() {
    await this.store.pool.query("SELECT 1");
    return { status: "ready", postgres: "up" };
  }

  @Post("wallets")
  @HttpCode(201)
  async createWallet(
    @Body() body: { playerId: string; initialBalance: MoneyProps },
    @Headers("x-correlation-id") correlationId?: string,
  ) {
    try {
      return await this.store.openWallet({
        playerId: body.playerId,
        initialBalance: body.initialBalance,
        correlationId: correlationId ?? crypto.randomUUID(),
      });
    } catch (err: any) {
      if (err?.code === "23505") {
        throw new ConflictException("Wallet already exists for player and currency");
      }
      throw err;
    }
  }

  @Get("wallets/:walletId")
  async getWallet(@Param("walletId") walletId: string) {
    const wallet = await this.store.getWallet(walletId);
    if (!wallet) throw new NotFoundException("Wallet not found");
    return wallet;
  }

  @Post("wallets/:walletId/reconciliation")
  @HttpCode(200)
  async reconcile(@Param("walletId") walletId: string) {
    const report = await this.store.reconcileWallet(walletId);
    if (!report) throw new NotFoundException("Wallet not found");
    return report;
  }

  @Post("wagering/transactions")
  @HttpCode(200)
  async submitTransaction(
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Body()
    body: {
      providerId: string;
      externalTransactionId: string;
      playerId: string;
      walletId: string;
      roundId: string;
      gameId: string;
      kind: WagerTransactionKind;
      money: MoneyProps;
      referenceExternalTransactionId?: string;
    },
  ) {
    if (!idempotencyKey) {
      throw new ConflictException("Idempotency-Key header is required");
    }

    try {
      return await this.useCase.execute({
        idempotencyKey,
        correlationId: correlationId ?? crypto.randomUUID(),
        providerId: body.providerId,
        externalTransactionId: body.externalTransactionId,
        playerId: body.playerId,
        walletId: body.walletId,
        roundId: body.roundId,
        gameId: body.gameId,
        kind: body.kind,
        money: body.money,
        referenceExternalTransactionId: body.referenceExternalTransactionId,
      });
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        throw new ConflictException(err.message);
      }
      throw err;
    }
  }
}

@Module({
  controllers: [WageringController],
  providers: [
    {
      provide: PgWageringStore,
      useFactory: () => {
        const pool = new Pool({
          connectionString:
            process.env.DATABASE_URL ?? "postgresql://wagering:wagering_password@localhost:5432/wagering_db",
        });
        return new PgWageringStore(pool);
      },
    },
  ],
})
export class AppModule {}
