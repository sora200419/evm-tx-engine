import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Headers,
  HttpException,
  Inject,
  Injectable,
  Param,
  Post,
  Res,
  UseGuards,
} from "@nestjs/common";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Response } from "express";
import { getAddress, isAddress, zeroAddress } from "viem";
import { z } from "zod";

import { Chain, CHAIN_ID } from "../chain";
import { CLOCK, Clock } from "../common";
import { CONFIG, Config } from "../config";
import { WithdrawalQueue } from "./queue";
import { Withdrawals } from "./repository";

export const apiError = (status: number, code: string, message: string) => new HttpException({ error: { code, message } }, status);

const digest = (value: string) => createHash("sha256").update(value).digest();

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  canActivate(context: ExecutionContext): boolean {
    const given = context.switchToHttp().getRequest().headers["x-api-key"];
    if (typeof given === "string" && timingSafeEqual(digest(given), digest(this.config.apiKey))) return true;
    throw apiError(401, "UNAUTHORIZED", "A valid x-api-key header is required.");
  }
}

const bodySchema = z.strictObject({
  to: z
    .string()
    .refine((v) => isAddress(v), "must be an EVM address with a valid checksum")
    .refine((v) => v !== zeroAddress, "must not be the zero address"),
  // A string of wei: JSON numbers lose precision and "1.5" or "1,5" would be ambiguous.
  amountWei: z.string().max(78).regex(/^[1-9]\d*$/, "must be a positive integer string in wei"),
});

const idempotencyKey = z.string().regex(/^[\x21-\x7e]{1,128}$/);

@Controller("withdrawals")
@UseGuards(ApiKeyGuard)
export class WithdrawalsController {
  constructor(
    private readonly withdrawals: Withdrawals,
    private readonly queue: WithdrawalQueue,
    private readonly chain: Chain,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Post()
  async create(@Headers("idempotency-key") key: unknown, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const parsedKey = idempotencyKey.safeParse(key);
    if (!parsedKey.success) throw apiError(400, "INVALID_IDEMPOTENCY_KEY", "Send an Idempotency-Key header of 1 to 128 characters.");
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
      throw apiError(400, "INVALID_REQUEST", detail);
    }
    const to = getAddress(parsed.data.to);
    const amount = BigInt(parsed.data.amountWei);
    if (amount > this.config.maxWithdrawalWei) {
      throw apiError(422, "AMOUNT_OVER_LIMIT", "This amount is over the per-withdrawal limit and needs manual approval.");
    }

    const requestHash = digest(`${CHAIN_ID}:${to}:${amount}`).toString("hex");
    const created = await this.withdrawals.insert({
      id: randomUUID(),
      idempotencyKey: parsedKey.data,
      requestHash,
      chainId: CHAIN_ID,
      from: this.chain.address,
      to,
      amount,
      at: this.clock.now(),
    });
    if (created) {
      await this.queue.enqueue(created.id);
      res.status(202);
      return this.view(created.id);
    }

    const existing = (await this.withdrawals.findByKey(parsedKey.data))!;
    if (existing.requestHash !== requestHash) {
      throw apiError(409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was used for a different request.");
    }
    res.status(200);
    return this.view(existing.id);
  }

  @Get(":id")
  async get(@Param("id") id: string) {
    if (!z.uuid().safeParse(id).success) throw apiError(404, "NOT_FOUND", "No such withdrawal.");
    return this.view(id);
  }

  private async view(id: string) {
    const found = await this.withdrawals.snapshot(id);
    if (!found) throw apiError(404, "NOT_FOUND", "No such withdrawal.");
    const { withdrawal: w, attempts } = found;
    return {
      id: w.id,
      status: w.status,
      to: w.to,
      amountWei: w.amount.toString(),
      nonce: w.nonce,
      errorCode: w.errorCode,
      needsReview: w.needsReview,
      attempts: attempts.map((a) => ({
        txHash: a.hash,
        status: a.status,
        maxFeePerGas: a.maxFeePerGas.toString(),
        maxPriorityFeePerGas: a.maxPriorityFeePerGas.toString(),
      })),
    };
  }
}
