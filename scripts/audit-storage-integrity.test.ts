/**
 * Tests for the injectable `runAudit` runner extracted from the
 * audit-storage-integrity CLI.  No Supabase or Postgres required.
 */
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { runAudit, type AuditDeps, type ResourceRow } from "./audit-storage-integrity.js";
import { StorageNotFoundError } from "../src/storage/supabaseStorage.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Reproduce the same hash formula used in production. */
function makeHash(buf: Buffer, title: string): string {
  return createHash("sha256").update(Buffer.from(title, "utf8")).update(buf).digest("hex");
}

function row(overrides: Partial<ResourceRow> & { id: string; title: string }): ResourceRow {
  return {
    storagePath: `${overrides.id}/file.pdf`,
    contentHash: null,
    ...overrides,
  };
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

const goodBuf = Buffer.from("good content");
const mismatchBuf = Buffer.from("current bytes in storage");

const goodRow = row({
  id: "r-valid",
  title: "Good File",
  contentHash: makeHash(goodBuf, "Good File"),
});

const mismatchRow = row({
  id: "r-mismatch",
  title: "Drifted File",
  // recorded hash was computed over different bytes
  contentHash: makeHash(Buffer.from("original bytes"), "Drifted File"),
});

const missingMetaRow = row({
  id: "r-no-meta",
  title: "No Hash",
  storagePath: "r-no-meta/file.pdf",
  contentHash: null, // missing recorded hash — metadata gap
});

const missingObjectRow = row({
  id: "r-missing-object",
  title: "Gone File",
  contentHash: "deadbeef",
});

const transientRow = row({
  id: "r-transient",
  title: "Flaky File",
  contentHash: "deadbeef",
});

// ── Fake deps ─────────────────────────────────────────────────────────────────

function makeDeps(rows: ResourceRow[]): AuditDeps {
  return {
    fetchPage: async ({ after, limit }) => {
      const start = after ? rows.findIndex((r) => r.id === after) + 1 : 0;
      return rows.slice(start, start + limit);
    },

    download: async (storagePath) => {
      if (storagePath === missingObjectRow.storagePath) {
        throw new StorageNotFoundError(storagePath);
      }
      if (storagePath === transientRow.storagePath) {
        throw new Error("connection reset by peer");
      }
      if (storagePath === mismatchRow.storagePath) {
        return { buffer: mismatchBuf };
      }
      return { buffer: goodBuf };
    },
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("runAudit()", () => {
  it("classifies all five cases in one batch and continues after each failure", async () => {
    const rows = [goodRow, mismatchRow, missingMetaRow, missingObjectRow, transientRow];
    const deps = makeDeps(rows);

    const result = await runAudit({ limit: 500, dryRun: false }, deps);

    // All rows were inspected
    expect(result.checked).toBe(5);
    expect(result.issueCount).toBe(4);
    expect(result.mode).toBe("report-only");

    const byId = Object.fromEntries(result.issues.map((i) => [i.resourceId, i]));

    // 1. Valid content — no issue recorded
    expect(byId["r-valid"]).toBeUndefined();

    // 2. Hash mismatch
    expect(byId["r-mismatch"]?.status).toBe("mismatch");
    expect(byId["r-mismatch"]?.expectedHash).toBe(mismatchRow.contentHash);
    expect(byId["r-mismatch"]?.actualHash).toBe(makeHash(mismatchBuf, "Drifted File"));

    // 3. Missing metadata (null contentHash)
    expect(byId["r-no-meta"]?.status).toBe("error");
    expect(byId["r-no-meta"]?.error).toMatch(/missing its storage path or recorded content hash/);

    // 4. Missing storage object
    expect(byId["r-missing-object"]?.status).toBe("missing");

    // 5. Transient failure
    expect(byId["r-transient"]?.status).toBe("error");
    expect(byId["r-transient"]?.error).toMatch(/connection reset by peer/);
  });

  it("sets nextAfter to the last inspected id", async () => {
    const rows = [goodRow, mismatchRow];
    const result = await runAudit({ limit: 500, dryRun: false }, makeDeps(rows));
    expect(result.nextAfter).toBe("r-mismatch");
  });

  it("honours limit and pages via cursor", async () => {
    const rows = [goodRow, mismatchRow, missingMetaRow, missingObjectRow, transientRow];
    const deps = makeDeps(rows);

    // First pass: fetch only 2
    const first = await runAudit({ limit: 2, dryRun: false }, deps);
    expect(first.checked).toBe(2);
    expect(first.nextAfter).toBe("r-mismatch");

    // Second pass: continue from cursor
    const second = await runAudit({ limit: 500, after: first.nextAfter!, dryRun: false }, deps);
    expect(second.checked).toBe(3);
    expect(second.nextAfter).toBe("r-transient");
  });

  it("reports dry-run mode in the result without changing classification", async () => {
    const result = await runAudit({ limit: 500, dryRun: true }, makeDeps([goodRow]));
    expect(result.mode).toBe("dry-run");
    expect(result.checked).toBe(1);
    expect(result.issueCount).toBe(0);
  });

  it("returns empty result when the page is empty", async () => {
    const deps: AuditDeps = {
      fetchPage: async () => [],
      download: async () => { throw new Error("should not be called"); },
    };
    const result = await runAudit({ limit: 500, dryRun: false }, deps);
    expect(result.checked).toBe(0);
    expect(result.issues).toHaveLength(0);
    expect(result.nextAfter).toBeNull();
  });
});
