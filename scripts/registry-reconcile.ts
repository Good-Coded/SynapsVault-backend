/**
 * Registration with reconciliation: separates chain submission from the local
 * status write, so a DB failure after a successful on-chain register is not
 * recorded as a contract rejection, and retries verify the chain first.
 */

export type ReconcileOutcome = "already_on_chain" | "registered" | "persist_failed";

export type ReconcileDeps = {
  existsOnChain: (id: string) => Promise<boolean>;
  submit: () => Promise<void>;
  markRegistered: () => Promise<void>;
};

export class RegistryPersistError extends Error {
  constructor(public readonly resourceId: string, public readonly cause: unknown) {
    super(
      `registered on-chain but local status write failed for ${resourceId}: ` +
        (cause instanceof Error ? cause.message : String(cause)),
    );
    this.name = "RegistryPersistError";
  }
}

/**
 * Verifies existing registration before submitting. Contract/submit errors
 * propagate unchanged; a failed local write after chain success throws
 * RegistryPersistError so callers do not mark the resource "failed".
 */
export async function registerAndReconcile(
  resourceId: string,
  deps: ReconcileDeps,
): Promise<ReconcileOutcome> {
  const onChain = await deps.existsOnChain(resourceId);
  if (!onChain) await deps.submit();

  try {
    await deps.markRegistered();
  } catch (err) {
    throw new RegistryPersistError(resourceId, err);
  }
  return onChain ? "already_on_chain" : "registered";
}
