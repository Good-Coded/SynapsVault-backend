import { and, asc, eq, gt } from "drizzle-orm";
import { db, pgClient } from "../src/db/client.js";
import { resources } from "../src/db/schema.js";
import { StorageNotFoundError, downloadFile } from "../src/storage/supabaseStorage.js";
import { hashFileResource } from "../src/utils/crypto.js";

const MAX_LIMIT = 5_000;
const DEFAULT_LIMIT = 500;

// ── Types ────────────────────────────────────────────────────────────────────

export interface AuditIssue {
  resourceId: string;
  storagePath: string;
  status: "missing" | "mismatch" | "error";
  expectedHash?: string;
  actualHash?: string;
  error?: string;
}

export interface AuditResult {
  mode: "dry-run" | "report-only";
  checked: number;
  nextAfter: string | null;
  issueCount: number;
  issues: AuditIssue[];
}

export interface ResourceRow {
  id: string;
  title: string;
  storagePath: string | null;
  contentHash: string | null;
}

/**
 * Injectable dependencies for `runAudit`.
 *
 * Both are async functions so tests can substitute fixtures without touching
 * Supabase or Postgres.
 */
export interface AuditDeps {
  /**
   * Fetch the next page of file resources, ordered by id ascending, keyed
   * past `after` when provided.
   */
  fetchPage: (opts: { after: string | undefined; limit: number }) => Promise<ResourceRow[]>;

  /**
   * Download an object from storage and return its bytes. Must throw
   * `StorageNotFoundError` for missing objects so the runner can distinguish
   * "missing" from generic "error".
   */
  download: (storagePath: string) => Promise<{ buffer: Buffer }>;
}

// ── Core audit runner (injectable) ──────────────────────────────────────────

export async function runAudit(
  options: { limit: number; after?: string; dryRun: boolean },
  deps: AuditDeps,
): Promise<AuditResult> {
  const issues: AuditIssue[] = [];
  let checked = 0;
  let cursor = options.after;

  while (checked < options.limit) {
    const batchSize = Math.min(100, options.limit - checked);
    const rows = await deps.fetchPage({ after: cursor, limit: batchSize });

    if (rows.length === 0) break;

    for (const resource of rows) {
      cursor = resource.id;
      checked++;

      if (!resource.storagePath || !resource.contentHash) {
        issues.push({
          resourceId: resource.id,
          storagePath: resource.storagePath ?? "",
          status: "error",
          error: "Resource is missing its storage path or recorded content hash",
        });
        continue;
      }

      try {
        const { buffer } = await deps.download(resource.storagePath);
        const actualHash = hashFileResource(buffer, resource.title);
        if (actualHash !== resource.contentHash) {
          issues.push({
            resourceId: resource.id,
            storagePath: resource.storagePath,
            status: "mismatch",
            expectedHash: resource.contentHash,
            actualHash,
          });
        }
      } catch (error) {
        issues.push({
          resourceId: resource.id,
          storagePath: resource.storagePath,
          status: error instanceof StorageNotFoundError ? "missing" : "error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (rows.length < batchSize) break;
  }

  return {
    mode: options.dryRun ? "dry-run" : "report-only",
    checked,
    nextAfter: cursor ?? null,
    issueCount: issues.length,
    issues,
  };
}

// ── CLI wiring ───────────────────────────────────────────────────────────────

function parseArgs(args: string[]): { limit: number; after?: string; dryRun: boolean } {
  let limit = DEFAULT_LIMIT;
  let after: string | undefined;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--limit": {
        const parsed = Number(args[++i]);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
          throw new Error(`--limit must be an integer from 1 to ${MAX_LIMIT}`);
        }
        limit = parsed;
        break;
      }
      case "--after":
        after = args[++i];
        if (!after) throw new Error("--after requires a resource id");
        break;
      case "--dry-run":
        dryRun = true;
        break;
      default:
        throw new Error(`Unknown argument: ${args[i]}`);
    }
  }

  return { limit, after, dryRun };
}

/** Real implementations wired to Postgres and Supabase for the CLI. */
function buildRealDeps(): AuditDeps {
  return {
    fetchPage: ({ after, limit }) =>
      db
        .select({
          id: resources.id,
          title: resources.title,
          storagePath: resources.storagePath,
          contentHash: resources.contentHash,
        })
        .from(resources)
        .where(and(eq(resources.resourceType, "file"), ...(after ? [gt(resources.id, after)] : [])))
        .orderBy(asc(resources.id))
        .limit(limit),

    download: downloadFile,
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const result = await runAudit(options, buildRealDeps());
  console.log(JSON.stringify(result, null, 2));
  if (result.issues.length > 0) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await pgClient.end();
}
