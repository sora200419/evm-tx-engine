import { Controller, DynamicModule, Get, Module } from "@nestjs/common";

import { Chain } from "./chain";
import { CLOCK, systemClock } from "./common";
import { CONFIG, Config } from "./config";
import { Database } from "./database";
import { DepositsController } from "./deposits/controller";
import { Indexer } from "./deposits/indexer";
import { Deposits } from "./deposits/repository";
import { WalletLock } from "./wallet-lock";
import { ApiKeyGuard, WithdrawalsController } from "./withdrawals/controller";
import { Monitor } from "./withdrawals/monitor";
import { WithdrawalQueue } from "./withdrawals/queue";
import { Withdrawals } from "./withdrawals/repository";
import { Sender } from "./withdrawals/sender";

@Controller("health")
class HealthController {
  @Get()
  health() {
    return { status: "ok" };
  }
}

@Module({})
export class AppModule {
  static forConfig(config: Config): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, WithdrawalsController, DepositsController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: CLOCK, useValue: systemClock },
        Database,
        Chain,
        WalletLock,
        Withdrawals,
        Sender,
        Monitor,
        WithdrawalQueue,
        Deposits,
        Indexer,
        ApiKeyGuard,
      ],
    };
  }
}
