/**
 * Re-encrypt publisher signing / webhook secrets under the active key.
 *
 *   npm run secrets:reencrypt -- --dry-run
 *   npm run secrets:reencrypt -- [--field signing|webhook] [--batch-size 100]
 *                                [--after <publisherId>] [--max-batches N]
 *                                [--encrypt-plaintext]
 *
 * --batch-size (default 100) and --max-batches (default: unlimited) must be
 * positive safe integers; anything else is rejected before the service runs.
 *
 * Resumable: progress lines print a `cursor`; pass it back with --after to
 * continue. Idempotent: rows already on the active key are skipped. Plaintext
 * secret values are never printed. See docs/secret-key-rotation.md.
 */
import { signingKeyring, webhookKeyring } from "../src/lib/secretKeys.js";
import { reencryptSecrets, type SecretField } from "../src/services/secretReencryption.js";

/** Parse a CLI flag value as a finite positive safe integer; throws otherwise. */
export function parsePositiveInt(flag: string, raw: string): number {
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n) || !Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive safe integer (>= 1), got '${raw}'`);
  }
  return n;
}

function parseArgs(argv: string[]) {
  const opts: {
    dryRun: boolean;
    encryptPlaintext: boolean;
    batchSize: number;
    after?: string;
    maxBatches?: number;
    fields: SecretField[];
  } = { dryRun: false, encryptPlaintext: false, batchSize: 100, fields: [] };

  const fieldsSet = new Set<SecretField>();
  let explicitFields = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} requires a value`);
      return v;
    };
    switch (arg) {
      case "--dry-run": opts.dryRun = true; break;
      case "--encrypt-plaintext": opts.encryptPlaintext = true; break;
      case "--batch-size": opts.batchSize = parsePositiveInt(arg, value()); break;
      case "--after": opts.after = value(); break;
      case "--max-batches": opts.maxBatches = parsePositiveInt(arg, value()); break;
      case "--field": {
        const f = value();
        if (f !== "signing" && f !== "webhook") throw new Error("--field must be 'signing' or 'webhook'");
        const field = f === "signing" ? "signingSecret" : "webhookSecret";
        if (fieldsSet.has(field)) throw new Error(`Duplicate --field: '${f}' specified multiple times`);
        fieldsSet.add(field);
        explicitFields = true;
        break;
      }
      default: throw new Error(`Unknown argument: ${arg}`);
    }
  }

  // If explicit fields were specified, use them; otherwise use defaults
  if (explicitFields) {
    opts.fields = Array.from(fieldsSet);
  } else {
    opts.fields = ["signingSecret", "webhookSecret"];
  }

  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const keyrings = { signingSecret: signingKeyring(), webhookSecret: webhookKeyring() };
  for (const field of opts.fields) {
    if (!keyrings[field]) console.warn(`[reencrypt] no active key configured for ${field}; it will be reported as no_key`);
  }

  console.log(JSON.stringify({ event: "reencrypt_start", dryRun: opts.dryRun, fields: opts.fields, after: opts.after ?? null }));
  const report = await reencryptSecrets({
    ...opts,
    keyrings,
    onBatch: (p) => console.log(JSON.stringify({ event: "reencrypt_batch", batch: p.batch, rowsScanned: p.rowsScanned, cursor: p.cursor, counts: p.counts })),
  });
  console.log(JSON.stringify({ event: "reencrypt_done", ...report }));
  if (!report.done) console.log(`[reencrypt] stopped early — resume with --after ${report.cursor}`);
  process.exit(report.undecryptable.length > 0 ? 2 : 0);
}

main().catch((err: unknown) => {
  // Only the message: errors from the DB driver never contain secret values,
  // but avoid dumping arbitrary objects just in case.
  console.error(`[reencrypt] failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
