#!/usr/bin/env tsx
/**
 * Backfill script: register listed resources missing on-chain
 *
 * Finds resources that are listed=true but onchain_status != "registered"
 * and registers them on the vault registry contract.
 *
 * Usage:
 *   npx tsx scripts/backfill-registry.ts [--dry-run]
 *
 * Prerequisites:
 *   - .env configured with valid Supabase + Stellar testnet credentials
 *   - REGISTRY_SECRET_KEY set to a funded Stellar account
 *   - REGISTRY_CONTRACT_ID set to deployed vault registry contract
 */

import { and, asc, eq, gt } from "drizzle-orm";
import { db, pgClient } from "../src/db/client.js";
import { resources } from "../src/db/schema.js";
import { contract } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, registryClient, registryKeypair } from "../src/services/registryClient.js";
import { config } from "../src/config.js";
import { usdcToStroops } from "../src/utils/usdc.js";
import { RegistryPersistError, registerAndReconcile } from "./registry-reconcile.js";
import { resourceExists } from "../src/services/registryClient.js";

interface BackfillStats {
  totalListed: number;
  alreadyRegistered: number;
  needsRegistration: number;
  registered: number;
  failed: number;
  errors: Array<{ resourceId: string; error: string }>;
}

const PAGE_SIZE = 100;

type RegistrationCandidate = {
  id: string;
  title: string;
  price: string;
  description: string | null;
  contentHash: string | null;
  mimeType: string | null;
};

export async function scanListedResources(
  onNeedsRegistration: (resource: RegistrationCandidate) => Promise<void>,
  pageSize = PAGE_SIZE,
): Promise<Pick<BackfillStats, "totalListed" | "alreadyRegistered" | "needsRegistration">> {
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error("pageSize must be a positive integer");
  }

  const stats = { totalListed: 0, alreadyRegistered: 0, needsRegistration: 0 };
  let cursor: string | undefined;

  while (true) {
    const rows = await db
      .select({
        id: resources.id,
        title: resources.title,
        price: resources.price,
        description: resources.description,
        contentHash: resources.contentHash,
        mimeType: resources.mimeType,
        onchainStatus: resources.onchainStatus,
      })
      .from(resources)
      .where(
        and(eq(resources.listed, true), ...(cursor ? [gt(resources.id, cursor)] : [])),
      )
      .orderBy(asc(resources.id))
      .limit(pageSize);

    for (const resource of rows) {
      cursor = resource.id;
      stats.totalListed++;

      if (resource.onchainStatus === "registered") {
        stats.alreadyRegistered++;
      } else {
        stats.needsRegistration++;
        await onNeedsRegistration(resource);
      }
    }

    if (rows.length < pageSize) break;
  }

  return stats;
}

async function main() {
  const isDryRun = process.argv.includes("--dry-run");

  console.log("=== SynapsVault Registry Backfill ===");
  console.log(`Mode: ${isDryRun ? "DRY RUN" : "LIVE"}`);
  console.log(`Registry Contract: ${config.REGISTRY_CONTRACT_ID}`);
  console.log(`Registry Account: ${registryKeypair.publicKey()}`);
  console.log();

  const stats: BackfillStats = {
    totalListed: 0,
    alreadyRegistered: 0,
    needsRegistration: 0,
    registered: 0,
    failed: 0,
    errors: [],
  };

  if (isDryRun) {
    console.log("DRY RUN - Resources that would be registered:");
  } else {
    console.log("Registering resources on-chain...");
  }

  const totals = await scanListedResources(async (resource) => {
    if (isDryRun) {
      console.log(`  - ${resource.id}: "${resource.title}" (${resource.price} USDC)`);
      return;
    }

    try {
      console.log(`Registering ${resource.id}: "${resource.title}"`);

      // Convert price from USDC string to stroops (7 decimals)
      const priceStroops = usdcToStroops(resource.price);

      // Build metadata string (could be enhanced with more fields)
      const metadata = JSON.stringify({
        title: resource.title,
        description: resource.description,
        contentHash: resource.contentHash,
        mimeType: resource.mimeType,
      });

      // Verify chain state first, submit if needed, then persist status
      await registerAndReconcile(resource.id, {
        existsOnChain: resourceExists,
        submit: async () => {
          const tx = await registryClient.register({
            creator: registryKeypair.publicKey(),
            id: resource.id,
            price: BigInt(priceStroops),
            metadata,
            tags: [],
          });
          await tx.signAndSend(contract.basicNodeSigner(registryKeypair, NETWORK_PASSPHRASE));
        },
        markRegistered: async () => {
          await db
            .update(resources)
            .set({ onchainStatus: "registered" })
            .where(eq(resources.id, resource.id));
        },
      });

      stats.registered++;
      console.log(`  ✓ Registered successfully`);
    } catch (error) {
      stats.failed++;
      const errorMsg = error instanceof Error ? error.message : String(error);
      stats.errors.push({ resourceId: resource.id, error: errorMsg });

      console.log(`  ✗ Failed: ${errorMsg}`);

      // Chain succeeded but DB write failed: leave status untouched so a retry reconciles
      if (error instanceof RegistryPersistError) return;

      // Update database to reflect failure
      await db
        .update(resources)
        .set({ onchainStatus: "failed" })
        .where(eq(resources.id, resource.id));
    }
  });
  Object.assign(stats, totals);

  console.log(`Found ${stats.totalListed} listed resources`);
  console.log(`Already registered: ${stats.alreadyRegistered}`);
  console.log(`Needs registration: ${stats.needsRegistration}`);
  console.log();

  if (stats.totalListed === 0) {
    console.log("No listed resources found. Nothing to backfill.");
    return;
  }

  if (stats.needsRegistration === 0) {
    console.log("All listed resources are already registered on-chain.");
    return;
  }

  if (isDryRun) {
    console.log();
    console.log(`Would register ${stats.needsRegistration} resources.`);
    return;
  }

  // Summary
  console.log();
  console.log("=== Backfill Summary ===");
  console.log(`Total listed resources: ${stats.totalListed}`);
  console.log(`Already registered: ${stats.alreadyRegistered}`);
  console.log(`Attempted registration: ${stats.needsRegistration}`);
  console.log(`Successfully registered: ${stats.registered}`);
  console.log(`Failed: ${stats.failed}`);

  if (stats.errors.length > 0) {
    console.log();
    console.log("Errors:");
    for (const { resourceId, error } of stats.errors) {
      console.log(`  ${resourceId}: ${error}`);
    }
  }

  console.log();
  console.log(`Backfill complete. ${stats.registered} resources registered on-chain.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let exitCode = 0;
  main()
    .catch((error) => {
      console.error("Backfill failed:", error);
      exitCode = 1;
    })
    .finally(async () => {
      try {
        await pgClient.end({ timeout: 5 });
      } catch (error) {
        console.error("Failed to close database client:", error);
      }
      process.exit(exitCode);
    });
}
