// Everything that talks to the node, and the only holder of the private key.
import { Inject, Injectable, OnModuleInit } from "@nestjs/common";
import {
  BaseError,
  BlockNotFoundError,
  createPublicClient,
  erc20Abi,
  ExecutionRevertedError,
  getAddress,
  Hex,
  http,
  InsufficientFundsError,
  keccak256,
  Log,
  parseAbiItem,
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
  data?: Hex;
}

export interface Signed {
  rawTx: Hex;
  hash: Hex;
}

export interface Receipt {
  succeeded: boolean;
  blockNumber: bigint;
  logs: Log[];
}

export interface BlockHeader {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
}

export interface TransferLog {
  token: Hex;
  from: Hex;
  to: Hex;
  value: bigint;
  txHash: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  logIndex: number;
  removed: boolean;
}

const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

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
    return this.client.estimateGas({ account: this.account.address, ...request });
  }

  /**
   * Runs a token transfer without sending it. Not reverting is not enough: a token may answer
   * false, and a call to an address with no code "succeeds" while doing nothing.
   */
  async simulateTokenCall(request: TransferRequest): Promise<"NOT_A_TOKEN" | "TRANSFER_REFUSED" | null> {
    const code = await this.client.getCode({ address: request.to });
    if (!code || code === "0x") return "NOT_A_TOKEN";
    const { data } = await this.client.call({ account: this.account.address, ...request });
    // No return data is accepted (USDT does that); anything returned must be true.
    if (!data || data === "0x") return null;
    return BigInt(data) === 1n ? null : "TRANSFER_REFUSED";
  }

  tokenBalance(token: Hex, blockNumber: bigint): Promise<bigint> {
    return this.client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [this.account.address],
      blockNumber,
    });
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
      return { succeeded: receipt.status === "success", blockNumber: receipt.blockNumber, logs: receipt.logs };
    } catch (err) {
      if (err instanceof TransactionReceiptNotFoundError) return null;
      throw err;
    }
  }

  blockNumber(): Promise<bigint> {
    return this.client.getBlockNumber({ cacheTime: 0 });
  }

  /** null when the chain has no block at that height (it may have become shorter in a reorg). */
  async blockHeader(number: bigint): Promise<BlockHeader | null> {
    try {
      const block = await this.client.getBlock({ blockNumber: number });
      return { number: block.number, hash: block.hash, parentHash: block.parentHash };
    } catch (err) {
      if (err instanceof BlockNotFoundError) return null;
      throw err;
    }
  }

  /** ERC-20 Transfer logs from the given tokens to `to` in one block, asked by its hash (EIP-234). */
  async transferLogs(tokens: Hex[], to: Hex, blockHash: Hex): Promise<TransferLog[]> {
    const logs = await this.client.getLogs({ address: tokens, event: transferEvent, args: { to }, blockHash, strict: true });
    return logs.map((log) => ({
      token: getAddress(log.address),
      from: getAddress(log.args.from),
      to: getAddress(log.args.to),
      value: log.args.value,
      txHash: log.transactionHash,
      blockNumber: log.blockNumber,
      blockHash: log.blockHash,
      logIndex: log.logIndex,
      removed: log.removed,
    }));
  }

  balance(): Promise<bigint> {
    return this.client.getBalance({ address: this.account.address });
  }

  /** Mined count and balance read at the same block, so a new block cannot count a transfer twice. */
  async minedState(): Promise<{ blockNumber: bigint; mined: number; balance: bigint }> {
    const blockNumber = await this.blockNumber();
    const [mined, balance] = await Promise.all([
      this.client.getTransactionCount({ address: this.account.address, blockNumber }),
      this.client.getBalance({ address: this.account.address, blockNumber }),
    ]);
    return { blockNumber, mined, balance };
  }

  /** "latest": mined transactions. "pending": also those waiting in the node's mempool. */
  transactionCount(blockTag: "latest" | "pending"): Promise<number> {
    return this.client.getTransactionCount({ address: this.account.address, blockTag });
  }
}
