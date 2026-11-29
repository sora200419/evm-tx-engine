// Everything that talks to the node, and the only holder of the private key.
import { Inject, Injectable, OnModuleInit } from "@nestjs/common";
import {
  BaseError,
  createPublicClient,
  ExecutionRevertedError,
  Hex,
  http,
  InsufficientFundsError,
  keccak256,
  TransactionReceiptNotFoundError,
} from "viem";
import { privateKeyToAccount, PrivateKeyAccount } from "viem/accounts";

import { CONFIG, Config } from "./config";

/** This build signs for a local test chain only. */
export const CHAIN_ID = 31337;

export interface Fees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export interface TransferRequest {
  to: Hex;
  value: bigint;
}

export interface Signed {
  rawTx: Hex;
  hash: Hex;
}

export interface Receipt {
  succeeded: boolean;
  blockNumber: bigint;
}

/** A failure that will not go away by retrying, or null if it might. */
export function permanentEstimateError(err: unknown): "INSUFFICIENT_FUNDS" | "WOULD_REVERT" | null {
  if (!(err instanceof BaseError)) return null;
  if (err.walk((e) => e instanceof InsufficientFundsError)) return "INSUFFICIENT_FUNDS";
  if (err.walk((e) => e instanceof ExecutionRevertedError)) return "WOULD_REVERT";
  return null;
}

@Injectable()
export class Chain implements OnModuleInit {
  private readonly account: PrivateKeyAccount;
  private readonly client;

  constructor(@Inject(CONFIG) config: Config) {
    this.account = privateKeyToAccount(config.privateKey);
    this.client = createPublicClient({
      transport: http(config.rpcUrl, { timeout: 10_000, retryCount: 2, retryDelay: 250 }),
      cacheTime: 0,
    });
  }

  get address(): Hex {
    return this.account.address;
  }

  async onModuleInit(): Promise<void> {
    const chainId = await this.client.getChainId();
    if (chainId !== CHAIN_ID) throw new Error(`Refusing to start: chain ${chainId} is not the local test chain ${CHAIN_ID}`);
  }

  async estimateFees(): Promise<Fees> {
    const block = await this.client.getBlock();
    const priority = await this.client.estimateMaxPriorityFeePerGas();
    // Room for the base fee to double before the transaction stops being includable.
    return { maxPriorityFeePerGas: priority, maxFeePerGas: (block.baseFeePerGas ?? 0n) * 2n + priority };
  }

  estimateGas(request: TransferRequest): Promise<bigint> {
    return this.client.estimateGas({ account: this.account.address, to: request.to, value: request.value });
  }

  async sign(request: TransferRequest & Fees & { nonce: number; gas: bigint }): Promise<Signed> {
    const rawTx = await this.account.signTransaction({ type: "eip1559", chainId: CHAIN_ID, ...request });
    return { rawTx, hash: keccak256(rawTx) };
  }

  async broadcast(rawTx: Hex): Promise<void> {
    await this.client.sendRawTransaction({ serializedTransaction: rawTx });
  }

  async getReceipt(hash: Hex): Promise<Receipt | null> {
    try {
      const receipt = await this.client.getTransactionReceipt({ hash });
      return { succeeded: receipt.status === "success", blockNumber: receipt.blockNumber };
    } catch (err) {
      if (err instanceof TransactionReceiptNotFoundError) return null;
      throw err;
    }
  }

  blockNumber(): Promise<bigint> {
    return this.client.getBlockNumber({ cacheTime: 0 });
  }

  balance(): Promise<bigint> {
    return this.client.getBalance({ address: this.account.address });
  }

  /** Mined count and balance read at the same block, so a new block cannot count a transfer twice. */
  async minedState(): Promise<{ mined: number; balance: bigint }> {
    const blockNumber = await this.blockNumber();
    const [mined, balance] = await Promise.all([
      this.client.getTransactionCount({ address: this.account.address, blockNumber }),
      this.client.getBalance({ address: this.account.address, blockNumber }),
    ]);
    return { mined, balance };
  }

  /** "latest": mined transactions. "pending": also those waiting in the node's mempool. */
  transactionCount(blockTag: "latest" | "pending"): Promise<number> {
    return this.client.getTransactionCount({ address: this.account.address, blockTag });
  }
}
