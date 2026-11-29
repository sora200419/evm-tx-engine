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
import { Withdrawal, Withdrawals } from "./repository";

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

const address = z
  .string()
  .refine((v) => isAddress(v), "must be an EVM address with a valid checksum")
  .refine((v) => v !== zeroAddress, "must not be the zero address");
// A string in the smallest unit: JSON numbers lose precision and "1.5" or "1,5" would be ambiguous.
const units = z.string().max(78).regex(/^[1-9]\d*$/, "must be a positive integer string in the smallest unit");

// ETH: { to, amountWei }. ERC-20: { to, token, amount }. Mixing the two is rejected.
const ethBody = z.strictObject({ to: address, amountWei: units });
const tokenBody = z.strictObject({ to: address, token: address, amount: units });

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
    const isToken = typeof body === "object" && body !== null && "token" in body;
    const parsed = (isToken ? tokenBody : ethBody).safeParse(body);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
      throw apiError(400, "INVALID_REQUEST", detail);
    }
    const data = parsed.data as { to: string; token?: string; amount?: string; amountWei?: string };
    const to = getAddress(data.to);
    const token = data.token ? getAddress(data.token) : null;
    const amount = BigInt((token ? data.amount : data.amountWei)!);

    const requestHash = digest(`${CHAIN_ID}:${to}:${amount}${token ? `:${token}` : ""}`).toString("hex");
    // A repeat of an accepted request gets its withdrawal back, even if limits have changed since:
    // a refusal here could make the caller pay some other way as well.
    const earlier = await this.withdrawals.findByKey(parsedKey.data);
    if (earlier) return this.repeated(earlier, requestHash, res);

    let limit = this.config.maxWithdrawalWei;
    if (token) {
      const tokenLimit = this.config.tokenLimits.get(token);
      if (tokenLimit === undefined) throw apiError(422, "TOKEN_NOT_ALLOWED", "This token is not on the allowlist.");
      // Tokens sent to their own contract are usually lost.
      if (to === token) throw apiError(400, "INVALID_REQUEST", "to: must not be the token contract");
      limit = tokenLimit;
    }
    if (amount > limit) {
      throw apiError(422, "AMOUNT_OVER_LIMIT", "This amount is over the per-withdrawal limit and needs manual approval.");
    }

    const created = await this.withdrawals.insert({
      id: randomUUID(),
      idempotencyKey: parsedKey.data,
      requestHash,
      chainId: CHAIN_ID,
      from: this.chain.address,
      to,
      token,
      amount,
      at: this.clock.now(),
    });
    if (created) {
      await this.queue.enqueue(created.id);
      res.status(202);
      return this.view(created.id);
    }

    // Another request with this key was stored first.
    return this.repeated((await this.withdrawals.findByKey(parsedKey.data))!, requestHash, res);
  }

  private repeated(existing: Withdrawal, requestHash: string, res: Response) {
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
      token: w.token,
      ...(w.token ? { amount: w.amount.toString() } : { amountWei: w.amount.toString() }),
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
