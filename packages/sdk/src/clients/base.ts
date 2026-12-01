import {
  Account,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  rpc,
  scValToNative,
  type Transaction,
  type xdr,
} from "@stellar/stellar-sdk";

import { NetworkError, TimeoutError, ValidationError, decodeError } from "../errors/index.js";
import type { Signer } from "../signers/index.js";

/** The all-zero account. Valid as a simulation source; never a signer (#446). */
const READ_ONLY_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/** Connection and contract details every client needs. */
export interface ClientOptions {
  /** The deployed contract address (`C...`). */
  contractId: string;
  /** Soroban RPC endpoint. */
  rpcUrl: string;
  /** Network passphrase, e.g. `Networks.TESTNET`. */
  networkPassphrase: string;
  /**
   * Account that builds and simulates calls. Required for anything that
   * touches the network; the signer's key is the usual choice.
   */
  publicKey?: string;
  /**
   * Inclusion fee in stroops. Defaults to `BASE_FEE`.
   *
   * The fee is deducted from the account's balance for each transaction built
   * and submitted, even if the transaction later fails. Choose a fee that
   * reflects the current network congestion to avoid overpaying or timing out.
   */
  fee?: string;
  /** Transaction validity window in seconds. Defaults to 30. */
  timeoutSeconds?: number;
  /**
   * Maximum number of poll attempts when waiting for transaction confirmation.
   * Defaults to 30.
   */
  pollAttempts?: number;
  /**
   * Interval in milliseconds between poll attempts for transaction confirmation.
   * Defaults to 1000.
   */
  pollIntervalMs?: number;
  /**
   * Allow plain HTTP connections. Only for a local quickstart node.
   *
   * ⚠️ **Security warning**: Enabling this for a remote RPC URL sends
   * unsigned/simulated transaction data over plaintext HTTP. This exposes
   * contract calls, amounts, recipient addresses, and account state to
   * network eavesdropping. Use only with local nodes where the RPC connection
   * does not cross untrusted networks. For remote RPC endpoints, always use
   * HTTPS (the default; this must remain `false`).
   */
  allowHttp?: boolean;
  /**
   * Retry configuration for transient RPC errors.
   *
   * Defaults to 3 attempts with 100ms base delay and exponential backoff.
   * Only idempotent reads and simulations are retried; submissions never are.
   */
  retry?: {
    /** Maximum number of attempts (including the initial call). Defaults to 3. */
    attempts?: number;
    /** Base delay in milliseconds before the first retry. Defaults to 100. */
    baseDelayMs?: number;
  };
  /**
   * Maximum time in milliseconds to wait for each RPC call.
   *
   * When exceeded, the call is aborted with a TimeoutError. Applies to
   * simulations, submissions, and reads. Does not affect transaction
   * confirmation polling (use timeoutSeconds for that).
   */
  timeoutMs?: number;
  /**
   * Multiplier applied to simulated fees before submission. Defaults to 1.0.
   *
   * Use values greater than 1.0 during surge pricing to reduce the chance of
   * txINSUFFICIENT_FEE failures. For example, 1.5 adds a 50% buffer.
   */
  feeMultiplier?: number;
  /**
   * Maximum fee in stroops willing to pay after the multiplier is applied.
   *
   * When the computed fee exceeds this cap, the transaction is rejected before
   * submission. Protects against runaway costs during extreme network load.
   */
  maxFee?: string;
}

/** A submitted transaction and its decoded return value. */
export interface SentCall<T> {
  /** Transaction hash, for a block explorer link. */
  hash: string;
  /** The contract's return value, decoded. */
  result: T;
}

/**
 * The resource footprint from a simulation, useful for showing estimated
 * network fees before signing.
 */
export interface SimulatedResources {
  /** The simulated resource fee in stroops. */
  resourceFee: bigint;
  /** The minimum resource fee required. */
  minResourceFee: bigint;
  /** The storage footprint, if present. */
  footprint?: xdr.LedgerFootprint;
}

/**
 * A built, unsent contract call.
 *
 * The stages are deliberately separate — build, simulate, sign, send, confirm
 * — so a caller can inspect exactly what a transaction will do before asking
 * anyone to sign it. That is what makes a confirmation screen honest, so
 * nothing here collapses the steps behind a single "just do it" call.
 */
export class PreparedCall<T> {
  readonly #server: rpc.Server;
  readonly #built: Transaction;
  readonly #parse: (value: unknown) => T;
  readonly #networkPassphrase: string;
  readonly #pollAttempts: number;
  readonly #pollIntervalMs: number;
  readonly #retryConfig: { attempts: number; baseDelayMs: number };
  readonly #signal: AbortSignal | undefined;
  readonly #feeMultiplier: number;
  readonly #maxFee: string | undefined;

  constructor(args: {
    server: rpc.Server;
    built: Transaction;
    parse: (value: unknown) => T;
    networkPassphrase: string;
    pollAttempts?: number;
    pollIntervalMs?: number;
    retryConfig?: { attempts: number; baseDelayMs: number };
    signal?: AbortSignal;
    feeMultiplier?: number;
    maxFee?: string;
  }) {
    this.#server = args.server;
    this.#built = args.built;
    this.#parse = args.parse;
    this.#networkPassphrase = args.networkPassphrase;
    this.#pollAttempts = args.pollAttempts ?? 30;
    this.#pollIntervalMs = args.pollIntervalMs ?? 1000;
    this.#retryConfig = args.retryConfig ?? { attempts: 3, baseDelayMs: 100 };
    this.#signal = args.signal;
    this.#feeMultiplier = args.feeMultiplier ?? 1.0;
    this.#maxFee = args.maxFee;
  }

  /** The unsigned transaction, as base64 XDR. */
  toXDR(): string {
    return this.#built.toXDR();
  }

  async #retryOnTransient<R>(
    operation: () => Promise<R>,
    isRetryable: (error: unknown) => boolean,
    signal?: AbortSignal,
  ): Promise<R> {
    let lastError: unknown;
    for (let attempt = 0; attempt < this.#retryConfig.attempts; attempt++) {
      if (signal?.aborted) {
        throw new TimeoutError("RPC call aborted: request timeout exceeded.");
      }

      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (!isRetryable(error) || attempt === this.#retryConfig.attempts - 1) {
          throw error;
        }

        const delay = this.#retryConfig.baseDelayMs * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    throw lastError;
  }

  #isTransientError(error: unknown): boolean {
    if (error instanceof NetworkError) {
      const cause = error.cause;
      if (cause instanceof Error) {
        const message = cause.message.toLowerCase();
        if (message.includes("429") || message.includes("503") || message.includes("econnreset") || message.includes("network")) {
          return true;
        }
      }
    }
    if (error instanceof Error) {
      const message = error.message.toLowerCase();
      return message.includes("429") || message.includes("503") || message.includes("econnreset");
    }
    return false;
  }

  /**
   * Runs the call without submitting it, returning what it would produce.
   *
   * This is how read-only methods are called, and how a write should be
   * previewed: a simulation that fails tells you the write would fail, before
   * a signature is requested and before any fee is spent.
   */
  async simulate(options?: { signal?: AbortSignal }): Promise<T> {
    const effectiveSignal = options?.signal ?? this.#signal;
    return this.#retryOnTransient(
      async () => {
        let response: rpc.Api.SimulateTransactionResponse;
        try {
          response = await this.#server.simulateTransaction(this.#built);
        } catch (cause) {
          if (effectiveSignal?.aborted) {
            throw new NetworkError("Simulation was cancelled.", { cause });
          }
          throw new NetworkError("Could not reach the network to simulate this call.", {
            cause,
          });
        }

        if (rpc.Api.isSimulationError(response)) {
          // Decode from the error string, but keep the whole response (events,
          // ledger) as the cause for diagnosis.
          throw decodeError(response.error, { cause: response });
        }
        if (!rpc.Api.isSimulationSuccess(response)) {
          throw new NetworkError(
            "The simulation did not complete. The network may be restoring archived state.",
            { cause: response },
          );
        }

        const retval = response.result?.retval;
        return this.#parse(retval === undefined ? undefined : scValToNative(retval));
      },
      (error) => this.#isTransientError(error),
      effectiveSignal,
    );
  }

  /**
   * Simulates and returns the full resource footprint alongside the decoded
   * return value. Useful for showing "estimated network fee" in a
   * confirmation dialog before asking the user to sign.
   */
  async simulateWithResources(options?: { signal?: AbortSignal }): Promise<{
    result: T;
    resources: SimulatedResources;
  }> {
    const effectiveSignal = options?.signal ?? this.#signal;
    return this.#retryOnTransient(
      async () => {
        let response: rpc.Api.SimulateTransactionResponse;
        try {
          response = await this.#server.simulateTransaction(this.#built);
        } catch (cause) {
          if (effectiveSignal?.aborted) {
            throw new NetworkError("Simulation was cancelled.", { cause });
          }
          throw new NetworkError("Could not reach the network to simulate this call.", {
            cause,
          });
        }

        if (rpc.Api.isSimulationError(response)) {
          // Decode from the error string, but keep the whole response (events,
          // ledger) as the cause for diagnosis.
          throw decodeError(response.error, { cause: response });
        }
        if (!rpc.Api.isSimulationSuccess(response)) {
          throw new NetworkError(
            "The simulation did not complete. The network may be restoring archived state.",
            { cause: response },
          );
        }

        const retval = response.result?.retval;
        const result = this.#parse(retval === undefined ? undefined : scValToNative(retval));

        const resources: SimulatedResources = {
          resourceFee: BigInt(response.minResourceFee ?? "0"),
          minResourceFee: BigInt(response.minResourceFee ?? "0"),
        };

        return { result, resources };
      },
      (error) => this.#isTransientError(error),
      effectiveSignal,
    );
  }

  /**
   * Simulates, asks the signer to sign, submits, and waits for the result.
   *
   * The simulation runs first so that a doomed transaction is rejected before
   * the user is prompted.
   */
  async signAndSend(
    signer: Signer,
    options?: { signal?: AbortSignal },
  ): Promise<SentCall<T>> {
    let assembled: Transaction;
    try {
      assembled = await this.#server.prepareTransaction(this.#built);
    } catch (cause) {
      throw decodeError(cause);
    }

    if (this.#feeMultiplier > 1.0) {
      const currentFee = BigInt(assembled.fee);
      const adjustedFee = BigInt(Math.ceil(Number(currentFee) * this.#feeMultiplier));

      if (this.#maxFee !== undefined) {
        const maxFeeBigInt = BigInt(this.#maxFee);
        if (adjustedFee > maxFeeBigInt) {
          throw new ValidationError(
            `Computed fee ${adjustedFee} exceeds maxFee ${this.#maxFee}. Current network conditions require more than the configured maximum.`,
          );
        }
      }

      assembled = TransactionBuilder.cloneFrom(assembled, { fee: adjustedFee.toString() })
        .build();
    }

    const signedXdr = await signer.signTransaction(assembled.toXDR(), {
      networkPassphrase: this.#networkPassphrase,
    });
    const signed = TransactionBuilder.fromXDR(
      signedXdr,
      this.#networkPassphrase,
    );

    let sent: rpc.Api.SendTransactionResponse;
    try {
      sent = await this.#server.sendTransaction(signed);
    } catch (cause) {
      if (options?.signal?.aborted) {
        throw new NetworkError("Transaction submission was cancelled.", { cause });
      }
      throw new NetworkError("Could not submit the transaction.", { cause });
    }
    if (sent.status === "ERROR") {
      throw decodeError(sent.errorResult ?? "The network rejected the transaction.", {
        cause: sent,
      });
    }

    const confirmed = await this.#confirm(sent.hash, options?.signal);
    return { hash: sent.hash, result: confirmed };
  }

  /** Polls until the transaction is in a ledger, then decodes its result. */
  async #confirm(hash: string, signal?: AbortSignal): Promise<T> {
    let response: rpc.Api.GetTransactionResponse;
    try {
      response = await this.#server.pollTransaction(hash, {
        attempts: this.#pollAttempts,
        sleepStrategy: () => this.#pollIntervalMs,
      });
    } catch (cause) {
      if (signal?.aborted) {
        throw new NetworkError(
          `The transaction was submitted (${hash}) but confirmation was cancelled. It may still have succeeded — check the hash before retrying.`,
          { cause },
        );
      }
      throw new NetworkError(
        `The transaction was submitted (${hash}) but its result could not be read back. It may still have succeeded — check the hash before retrying.`,
        { cause },
      );
    }

    if (response.status === "SUCCESS") {
      const retval = response.returnValue;
      return this.#parse(retval === undefined ? undefined : scValToNative(retval));
    }
    if (response.status === "NOT_FOUND") {
      throw new NetworkError(
        `The transaction (${hash}) was not visible on the network in time. It may still land — check the hash before retrying.`,
        { cause: response },
      );
    }
    throw decodeError(
      (response as { resultXdr?: unknown }).resultXdr ??
        `Transaction ${hash} failed.`,
      { cause: response },
    );
  }
}

/** Shared plumbing for the per-contract clients. */
export abstract class BaseClient {
  protected readonly server: rpc.Server;
  protected readonly contract: Contract;
  protected readonly options: ClientOptions;
  #accountCache: Map<string, { account: Account; fetchedAt: number }> = new Map();
  /** Accounts are cached for 5 seconds to amortise batch prepare calls. */
  static readonly ACCOUNT_CACHE_TTL_MS = 5_000;

  constructor(options: ClientOptions) {
    this.options = options;
    this.server = new rpc.Server(options.rpcUrl, {
      allowHttp: options.allowHttp ?? false,
    });
    this.contract = new Contract(options.contractId);
  }

  /** The deployed contract address this client talks to. */
  get contractId(): string {
    return this.options.contractId;
  }

  /**
   * Clears the account sequence number cache. Call after a failed transaction
   * submission to avoid reusing a stale sequence number.
   */
  clearAccountCache(): void {
    this.#accountCache.clear();
  }

  async #getAccount(publicKey: string, signal?: AbortSignal): Promise<Account> {
    const cached = this.#accountCache.get(publicKey);
    if (cached && Date.now() - cached.fetchedAt < BaseClient.ACCOUNT_CACHE_TTL_MS) {
      return cached.account;
    }

    let account: Account;
    try {
      account = await this.server.getAccount(publicKey);
    } catch (cause) {
      if (signal?.aborted) {
        throw new TimeoutError("RPC call aborted: request timeout exceeded.");
      }
      throw new NetworkError(
        `Could not load account ${publicKey}. On testnet an account must be funded by friendbot before it can be used.`,
        { cause },
      );
    }

    this.#accountCache.set(publicKey, { account, fetchedAt: Date.now() });
    return account;
  }

  /**
   * Fetches contract events with automatic pagination.
   *
   * Returns an async iterable that handles cursor-based pagination and the RPC
   * retention window. Events are yielded as decoded XDR values ready for
   * further processing with decodeEvent.
   *
   * @param options.fromLedger Starting ledger sequence (inclusive). Defaults to 0.
   * @param options.limit Maximum number of events to fetch per page. Defaults to 100.
   * @yields Raw events with topics and data
   */
  async *events(options?: {
    fromLedger?: number;
    limit?: number;
  }): AsyncIterable<{ topics: xdr.ScVal[]; data: xdr.ScVal; ledger: number }> {
    const limit = options?.limit ?? 100;
    let startLedger = options?.fromLedger ?? 0;
    let cursor: string | undefined;

    while (true) {
      let response: rpc.Api.GetEventsResponse;
      try {
        response = await this.server.getEvents({
          ...(cursor !== undefined ? { cursor } : { startLedger }),
          filters: [
            {
              type: "contract",
              contractIds: [this.contractId],
            },
          ],
          limit,
        });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (message.includes("ledger") && message.includes("not found")) {
          return;
        }
        throw new NetworkError("Could not fetch events.", { cause });
      }

      if (response.events.length === 0) {
        return;
      }

      for (const event of response.events) {
        const eventContractId =
          typeof event.contractId === "string"
            ? event.contractId
            : event.contractId?.contractId();
        if (event.type === "contract" && eventContractId === this.contractId) {
          yield {
            topics: event.topic,
            data: event.value,
            ledger: Number(event.ledger),
          };
        }
      }

      const lastEvent = response.events[response.events.length - 1] as
        | { pagingToken?: string; id?: string }
        | undefined;
      cursor = response.cursor || lastEvent?.pagingToken || lastEvent?.id;
      if (!cursor || response.events.length < limit) {
        return;
      }
    }
  }

  /** Builds a call without simulating or sending it. */
  protected async prepare<T>(
    method: string,
    args: xdr.ScVal[],
    parse: (value: unknown) => T,
    signal?: AbortSignal,
  ): Promise<PreparedCall<T>> {
    const { publicKey, timeoutMs } = this.options;
    if (!publicKey) {
      throw new ValidationError(
        "This client has no publicKey, so it cannot build a transaction. Pass one when constructing the client — the signer's address is the usual choice.",
      );
    }

    const effectiveSignal = timeoutMs !== undefined
      ? AbortSignal.timeout(timeoutMs)
      : signal;

    return this.#assemble(
      method,
      args,
      parse,
      await this.#getAccount(publicKey, effectiveSignal),
      effectiveSignal,
    );
  }

  #assemble<T>(
    method: string,
    args: xdr.ScVal[],
    parse: (value: unknown) => T,
    source: Account,
    signal?: AbortSignal,
  ): PreparedCall<T> {
    const { networkPassphrase } = this.options;
    const built = new TransactionBuilder(source, {
      fee: this.options.fee ?? BASE_FEE,
      networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(this.options.timeoutSeconds ?? 30)
      .build();

    const retryConfig = {
      attempts: this.options.retry?.attempts ?? 3,
      baseDelayMs: this.options.retry?.baseDelayMs ?? 100,
    };

    return new PreparedCall({
      server: this.server,
      built,
      parse,
      networkPassphrase,
      ...(this.options.pollAttempts !== undefined ? { pollAttempts: this.options.pollAttempts } : {}),
      ...(this.options.pollIntervalMs !== undefined ? { pollIntervalMs: this.options.pollIntervalMs } : {}),
      retryConfig,
      ...(signal !== undefined ? { signal } : {}),
      ...(this.options.feeMultiplier !== undefined ? { feeMultiplier: this.options.feeMultiplier } : {}),
      ...(this.options.maxFee !== undefined ? { maxFee: this.options.maxFee } : {}),
    });
  }

  /**
   * Builds a call and simulates it immediately. For read-only methods.
   *
   * Without a `publicKey` the call is simulated from the null account
   * (`GAAA…WHF`, sequence 0), as stellar-sdk's own contract client does:
   * simulation never checks the source or its sequence, so a viewer with no
   * wallet can still read a position. Nothing built this way can be signed
   * or sent, and writes still require a `publicKey`.
   */
  protected async read<T>(
    method: string,
    args: xdr.ScVal[],
    parse: (value: unknown) => T,
    signal?: AbortSignal,
  ): Promise<T> {
    const { publicKey, timeoutMs } = this.options;
    const effectiveSignal = timeoutMs !== undefined
      ? AbortSignal.timeout(timeoutMs)
      : signal;

    const call = publicKey
      ? await this.prepare(method, args, parse, effectiveSignal)
      : this.#assemble(method, args, parse, new Account(READ_ONLY_SOURCE, "0"), effectiveSignal);
    return call.simulate(effectiveSignal !== undefined ? { signal: effectiveSignal } : undefined);
  }
}
