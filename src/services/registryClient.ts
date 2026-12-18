import {
  Keypair,
  FeeBumpTransaction,
  TransactionBuilder,
  xdr,
  Address,
  scValToNative,
} from "@stellar/stellar-sdk";
import {
  Client,
  Errors,
  listResources,
  networkPassphraseForX402,
  type Resource,
} from "../../packages/registry-client/dist/index.js";
import { config } from "../config.js";
import { getLogger } from "../lib/logger.js";
import { usdcToStroops } from "../utils/usdc.js";

export { stroopsToUsdc, usdcToStroops } from "../utils/usdc.js";

const NETWORK_PASSPHRASE = networkPassphraseForX402(config.NETWORK);

/**
 * Thrown when a signed XDR does not match the operation the caller expects.
 * Callers should reject the request before broadcasting.
 */
export class SignedTxValidationError extends Error {
  readonly code = "VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "SignedTxValidationError";
  }
}

export type ExpectedSignedTx = {
  /** Contract id the transaction must invoke. Defaults to the registry contract. */
  contractId?: string;
  /** Contract function name that must be invoked. */
  functionName: "register" | "set_price" | "transfer_ownership";
  /** Resource id that must be the first argument of the invocation. */
  resourceId: string;
  /** Stellar account (G...) that must be the transaction source. */
  owner: string;
};

/**
 * Decode a signed transaction envelope and assert it invokes exactly the
 * expected registry contract, function, resource id, and source account.
 * Throws SignedTxValidationError on any mismatch.
 */
export function validateSignedTx(signedXdr: string, expected: ExpectedSignedTx): void {
  const expectedContractId = expected.contractId ?? config.REGISTRY_CONTRACT_ID;

  let tx: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    tx = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  } catch (err) {
    throw new SignedTxValidationError(
      `Malformed signed transaction: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (tx instanceof FeeBumpTransaction) {
    throw new SignedTxValidationError("Fee-bump transactions are not supported");
  }

  // Source account must be the resource owner.
  const source = tx.source;
  if (source !== expected.owner) {
    throw new SignedTxValidationError(
      `Transaction source account ${source} does not match resource owner ${expected.owner}`,
    );
  }

  // Must contain exactly one operation.
  const operations = tx.operations;
  if (operations.length !== 1) {
    throw new SignedTxValidationError(
      `Expected exactly one operation, found ${operations.length}`,
    );
  }

  const op = operations[0];
  if (op.type !== "invokeHostFunction") {
    throw new SignedTxValidationError(
      `Expected invokeHostFunction operation, found ${op.type}`,
    );
  }

  const hostFn = (op as any).func as xdr.HostFunction;
  if (!hostFn || hostFn.switch().name !== "hostFunctionTypeInvokeContract") {
    throw new SignedTxValidationError("Expected an invokeContract host function");
  }

  const invokeContract = hostFn.invokeContract();
  const contractAddress = Address.fromScAddress(invokeContract.contractAddress()).toString();
  if (contractAddress !== expectedContractId) {
    throw new SignedTxValidationError(
      `Transaction targets contract ${contractAddress}, expected ${expectedContractId}`,
    );
  }

  const functionName = invokeContract.functionName().toString();
  if (functionName !== expected.functionName) {
    throw new SignedTxValidationError(
      `Transaction invokes function ${functionName}, expected ${expected.functionName}`,
    );
  }

  const args = invokeContract.args();
  if (args.length < 1) {
    throw new SignedTxValidationError("Transaction invocation has no arguments");
  }

  const resourceIdArg = scValToNative(args[0]);
  if (String(resourceIdArg) !== expected.resourceId) {
    throw new SignedTxValidationError(
      `Transaction resource id ${String(resourceIdArg)} does not match expected ${expected.resourceId}`,
    );
  }
}

export type TransactionStatus = "SUCCESS" | "FAILED" | "PENDING";

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;

  const rpcError = error as { code?: unknown; message?: unknown };
  if (typeof rpcError.code === "number" && rpcError.code === -32004) return true;

  const text = [
    typeof rpcError.code === "string" ? rpcError.code : "",
    typeof rpcError.message === "string" ? rpcError.message : "",
  ].join(" ");
  return /\bNOT[_ -]?FOUND\b|transaction (?:was )?not found/i.test(text);
}

function isPermanentRpcError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (isNotFoundError(error)) return false;

  const rpcError = error as { code?: unknown; message?: unknown };
  if (typeof rpcError.code === "number") {
    // JSON-RPC parse/request/method/params failures are client/protocol errors,
    // while server/internal and server-specific errors may be transient.
    if ([-32700, -32600, -32601, -32602].includes(rpcError.code)) return true;
  }

  const message = typeof rpcError.message === "string" ? rpcError.message : "";
  return /\b(?:invalid request|invalid params?|method not found|parse error)\b/i.test(message);
}

/**
 * Shared HTTP client for JSON-RPC requests with bounded timeout and error handling.
 * Returns parsed JSON result or error details. Handles non-JSON responses gracefully.
 */
async function fetchJsonRpcResult(
  rpcUrl: string,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  httpStatus?: number;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}> {
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      }),
      signal,
    });

    // Permanent HTTP client/protocol errors
    if (
      response.ok === false &&
      [400, 401, 403, 404, 405, 422].includes(response.status)
    ) {
      return { ok: false, httpStatus: response.status };
    }

    const data = await response.json();
    return {
      ok: true,
      result: data.result,
      error: data.error,
    };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw err;
    if (err instanceof SyntaxError) {
      return { ok: false, error: { message: "Invalid JSON response" } };
    }
    throw err;
  }
}

/**
 * Poll Soroban RPC getTransaction until the transaction reaches a terminal
 * state or the attempt budget is exhausted. Returns PENDING on timeout.
 *
 * Each RPC attempt has a bounded deadline covering both response headers and
 * JSON body consumption. A timed-out attempt is transient and consumes one
 * attempt; exhaustion returns PENDING because transaction confirmation remains
 * unknown.
 */
export async function pollTransactionStatus(
  txHash: string,
  opts: {
    maxAttempts: number;
    intervalMs: number;
    timeoutMs?: number;
    requestTimeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<{ status: TransactionStatus; txHash: string }> {
  const rpcUrl = registryClient.options.rpcUrl;
  const timeoutMs = opts.timeoutMs ?? opts.requestTimeoutMs ?? config.REQUEST_TIMEOUT_MS;

  for (let attempt = 0; attempt < opts.maxAttempts; attempt++) {
    if (opts.signal?.aborted) {
      throw opts.signal.reason instanceof Error
        ? opts.signal.reason
        : new DOMException("Transaction polling was aborted", "AbortError");
    }

    await new Promise<void>((resolve, reject) => {
      let delayTimer: ReturnType<typeof setTimeout>;
      const onAbort = () => {
        clearTimeout(delayTimer);
        reject(
          opts.signal?.reason instanceof Error
            ? opts.signal.reason
            : new DOMException("Transaction polling was aborted", "AbortError"),
        );
      };
      const onDelayComplete = () => {
        opts.signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      delayTimer = setTimeout(onDelayComplete, opts.intervalMs);
    });

    const controller = new AbortController();
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const onExternalAbort = () => {
      controller.abort(
        opts.signal?.reason instanceof Error
          ? opts.signal.reason
          : new DOMException("Transaction polling was aborted", "AbortError"),
      );
    };
    opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      if (opts.signal?.aborted) onExternalAbort();

      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          controller.abort(
            new DOMException("Transaction status request timed out", "TimeoutError"),
          );
          reject(new Error(`Transaction status request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });

      const statusResultPromise = fetchJsonRpcResult(
        rpcUrl,
        "getTransaction",
        { hash: txHash },
        controller.signal,
      );

      const outcome = await Promise.race([statusResultPromise, timeoutPromise]);
      if (outcome.ok === false) {
        return { status: "FAILED", txHash };
      }

      if (outcome.error) {
        if (isPermanentRpcError(outcome.error)) {
          return { status: "FAILED", txHash };
        }
        // NOT_FOUND, internal, server, and unknown transient errors continue polling.
        continue;
      }

      const status = (outcome.result as any)?.status;
      if (status === "SUCCESS") return { status: "SUCCESS", txHash };
      if (status === "FAILED") return { status: "FAILED", txHash };
      // NOT_FOUND / PENDING: continue polling.
    } catch (error) {
      if (opts.signal?.aborted) {
        throw opts.signal.reason instanceof Error
          ? opts.signal.reason
          : new DOMException("Transaction polling was aborted", "AbortError");
      }
      if (timedOut) {
        // Timeout is transient; consume this attempt.
        continue;
      }
      if (error instanceof Error && error.name === "AbortError") {
        throw error;
      }
      // RPC, timeout, and response parsing failures are transient; consume this attempt.
      continue;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      opts.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  return { status: "PENDING", txHash };
}

const keypair = Keypair.fromSecret(config.REGISTRY_SECRET_KEY);

// A read-only simulation does not require an active signing account.
export const registryReader = new Client({
  contractId: config.REGISTRY_CONTRACT_ID,
  rpcUrl: config.SOROBAN_RPC_URL,
  networkPassphrase: NETWORK_PASSPHRASE,
});

export const registryClient = new Client({
  contractId: config.REGISTRY_CONTRACT_ID,
  rpcUrl: config.SOROBAN_RPC_URL,
  networkPassphrase: NETWORK_PASSPHRASE,
  publicKey: keypair.publicKey(),
});

export { NETWORK_PASSPHRASE, keypair as registryKeypair };
export type { Resource };

/**
 * Map contract error variants to actionable results.
 * Returns null only for the NotFound variant (Errors[2]).
 */
function mapGetResourceError(err: { message?: string }): Error | null {
  if (err.message === Errors[2].message) {
    return null; // NotFound variant
  }
  return new Error(`Contract error: ${err.message}`);
}

/**
 * Fetch a resource from the on-chain vault registry.
 * Returns the parsed Resource (creator, price, metadata) or null if not found.
 */
export async function getResource(id: string): Promise<Resource | null> {
  const tx = await registryReader.get({ id });
  const result = tx.result;
  if (result.isErr()) {
    const err = result.unwrapErr();
    const mapped = mapGetResourceError(err);
    if (mapped === null) return null;
    throw mapped;
  }
  return result.unwrap();
}

/**
 * Check whether a resource with the given id is registered on-chain.
 */
export async function resourceExists(id: string): Promise<boolean> {
  const tx = await registryReader.exists({ id });
  return tx.result;
}

export async function getResourcePage(start: number, limit: number): Promise<Resource[]> {
  return listResources(registryReader, start, limit);
}

/**
 * Total number of resources ever registered on-chain.
 */
export async function resourceCount(): Promise<number> {
  const tx = await registryReader.count();
  return Number(tx.result);
}

/**
 * Convert a USDC decimal string (e.g. "0.50") to i128 stroops.
 * Stellar USDC uses 7 decimal places: 1 USDC = 10_000_000 stroops.
 */
/**
 * Build an unsigned set_price transaction for the resource owner to sign.
 * Returns the transaction XDR string.
 */
export async function setPrice(id: string, newPriceUsdc: string): Promise<string> {
  const tx = await (registryClient as any).set_price(
    { id, new_price: usdcToStroops(newPriceUsdc) },
    { simulate: false },
  );
  return tx.toXDR();
}

/**
 * Build an unsigned transfer_ownership transaction for the resource owner to sign.
 * Returns the transaction XDR string.
 */
export async function transferOwnership(id: string, newCreator: string): Promise<string> {
  const tx = await (registryClient as any).transfer_ownership(
    { id, new_creator: newCreator },
    { simulate: false },
  );
  return tx.toXDR();
}

/**
 * Build an unsigned register transaction for the resource creator to sign.
 * Returns the transaction XDR string.
 */
export async function buildRegisterTx(
  creator: string,
  id: string,
  priceUsdc: string,
  metadata: string,
): Promise<string> {
  const tx = await (registryClient as any).register(
    {
      creator,
      id,
      price: usdcToStroops(priceUsdc),
      metadata,
      tags: [],
    },
    { simulate: false },
  );
  return tx.toXDR();
}

/**
 * Delist a resource on the vault registry (set_listed(id, false)).
 *
 * The DELETE /resources/:id flow has no client wallet to sign with, so this
 * signs with the registry keypair — the same server-side signing pattern the
 * legacy on-chain register flow uses. It is best-effort by design: the caller
 * keeps the DB delist authoritative and treats on-chain failure as non-fatal.
 *
 * Resources that were never registered on-chain should not reach here (callers
 * guard on `onchainStatus`), but if one does the contract returns NotFound and
 * we surface it as a failed result rather than throwing.
 */
export async function delistOnChain(id: string): Promise<{
  txHash: string;
  success: boolean;
  error?: string;
}> {
  try {
    const tx = await (registryClient as any).delist({ id }, { simulate: true });

    const sentTx = await tx.signAndSend({
      signTransaction: async (xdr: string) => {
        const { Transaction } = await import("@stellar/stellar-sdk");
        const stellarTx = new Transaction(xdr, NETWORK_PASSPHRASE);
        stellarTx.sign(keypair);
        return { signedTxXdr: stellarTx.toXDR() };
      },
    });

    const txHash = sentTx?.sendTransactionResponse?.hash ?? "";
    getLogger().info(
      { event: "onchain_delist", resourceId: id, txHash, success: true },
      "on-chain resource delist succeeded",
    );
    return { txHash, success: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { event: "onchain_delist", resourceId: id, success: false, error: message },
      "on-chain resource delist failed",
    );
    return { txHash: "", success: false, error: message };
  }
}

export type SubmitSignedTxResult =
  | { state: "confirmed"; txHash: string }
  | { state: "failed"; txHash: string; error: string }
  | { state: "pending"; txHash: string };

/**
 * Validate, submit, and (briefly) poll a creator-signed XDR.
 *
 * Validation runs first and throws SignedTxValidationError on any mismatch so
 * the caller can reject before broadcasting. Submission errors return
 * `{ state: 'failed' }`. A timeout returns `{ state: 'pending' }` — the
 * transaction may still confirm, so the worker resolves it by hash later.
 */
export async function submitSignedTx(
  signedXdr: string,
  expected: ExpectedSignedTx,
  opts: {
    maxAttempts?: number;
    intervalMs?: number;
    timeoutMs?: number;
    requestTimeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<SubmitSignedTxResult> {
  // Validate before broadcasting; throws SignedTxValidationError on mismatch.
  validateSignedTx(signedXdr, expected);

  try {
    if (opts.signal?.aborted) {
      throw opts.signal.reason instanceof Error
        ? opts.signal.reason
        : new DOMException("Signed transaction submission was aborted", "AbortError");
    }

    const rpcUrl = registryClient.options.rpcUrl;
    const submitResult = await fetchJsonRpcResult(
      rpcUrl,
      "sendTransaction",
      { transaction: signedXdr },
      opts.signal,
    );

    if (submitResult.ok === false) {
      getLogger().warn(
        { event: "onchain_submit", phase: "send", success: false, httpStatus: submitResult.httpStatus },
        "signed transaction submission failed with HTTP error",
      );
      return { state: "failed", txHash: "", error: "Transaction submission failed" };
    }

    if (submitResult.error) {
      const message = (submitResult.error as any)?.message || "Transaction submission failed";
      getLogger().warn(
        { event: "onchain_submit", phase: "send", success: false, error: message },
        "signed transaction submission failed",
      );
      return { state: "failed", txHash: "", error: message };
    }

    const txHash: string = (submitResult.result as any)?.hash;
    if (!txHash) {
      return { state: "failed", txHash: "", error: "No transaction hash in response" };
    }

    getLogger().info(
      { event: "onchain_submit", phase: "sent", txHash },
      "signed transaction submitted",
    );

    const { status } = await pollTransactionStatus(txHash, {
      maxAttempts: opts.maxAttempts ?? 3,
      intervalMs: opts.intervalMs ?? 1000,
      timeoutMs: opts.timeoutMs,
      requestTimeoutMs: opts.requestTimeoutMs,
      signal: opts.signal,
    });

    if (status === "SUCCESS") {
      getLogger().info(
        { event: "onchain_submit", phase: "confirmed", txHash, success: true },
        "signed transaction confirmed on-chain",
      );
      return { state: "confirmed", txHash };
    }

    if (status === "FAILED") {
      getLogger().warn(
        { event: "onchain_submit", phase: "confirmed", txHash, success: false },
        "signed transaction failed on-chain",
      );
      return { state: "failed", txHash, error: "Transaction failed on-chain" };
    }

    // PENDING: the transaction may still confirm; let the worker resolve it.
    getLogger().warn(
      { event: "onchain_submit", phase: "pending", txHash },
      "signed transaction still pending after poll window",
    );
    return { state: "pending", txHash };
  } catch (error) {
    if (
      opts.signal?.aborted ||
      (error instanceof Error && error.name === "AbortError")
    ) {
      throw error instanceof Error
        ? error
        : new DOMException("Signed transaction submission was aborted", "AbortError");
    }
    getLogger().error(
      { event: "onchain_submit", phase: "error", err: error },
      "signed transaction submit failed",
    );
    return {
      state: "failed",
      txHash: "",
      error: error instanceof Error ? error.message : "Unknown error occurred",
    };
  }
}