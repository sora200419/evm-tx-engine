import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import { z } from "zod";

import { Chain } from "../chain";
import { apiError, ApiKeyGuard } from "../withdrawals/controller";
import { Deposits } from "./repository";

const status = z.enum(["PENDING", "CONFIRMED", "ORPHANED"]).optional();

@Controller("deposits")
@UseGuards(ApiKeyGuard)
export class DepositsController {
  constructor(
    private readonly deposits: Deposits,
    private readonly chain: Chain,
  ) {}

  /** The latest 100 deposits to the hot wallet, newest first. */
  @Get()
  async list(@Query("status") given: unknown) {
    const parsed = status.safeParse(given);
    if (!parsed.success) throw apiError(400, "INVALID_REQUEST", "status: must be PENDING, CONFIRMED or ORPHANED");
    const rows = await this.deposits.list(this.chain.address, parsed.data);
    return rows.map((d) => ({
      token: d.token,
      from: d.from,
      amount: d.amount.toString(),
      txHash: d.txHash,
      blockNumber: d.blockNumber.toString(),
      status: d.status,
      needsReview: d.needsReview,
    }));
  }
}
