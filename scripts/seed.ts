/**
 * Seed script — populates the catalog with sample resources for local dev.
 *
 * Safe to re-run: skips any resource whose title already exists for the seed
 * publisher (identified by the fixed seed email).
 *
 * Usage:
 *   npm run seed                  # DB only
 *   npm run seed -- --onchain     # DB + register each resource on Stellar testnet
 */

import { and, eq, isNull, notInArray } from "drizzle-orm";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { db } from "../src/db/client.js";
import { publishers, resources } from "../src/db/schema.js";
import { registerPublisher } from "../src/services/publisherService.js";
import { createLinkResource } from "../src/services/resourceService.js";
import { contract } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, registryClient, registryKeypair } from "../src/services/registryClient.js";
import { config } from "../src/config.js";
import { usdcToStroops } from "../src/utils/usdc.js";

const SEED_EMAIL = "seed-dev@synapsvault.local";

const SAMPLE_RESOURCES = [
  {
    title: "GPT Prompt Engineering Cheatsheet",
    description: "A concise reference for writing effective prompts across major LLM providers.",
    price: "0.25",
    externalUrl: "https://example.com/prompt-cheatsheet",
  },
  {
    title: "Stellar Smart Contract Patterns",
    description: "Common Soroban contract patterns with annotated Rust examples.",
    price: "0.50",
    externalUrl: "https://example.com/soroban-patterns",
  },
  {
    title: "AI Agent Evaluation Dataset",
    description: "500 labelled task/response pairs for benchmarking autonomous agents.",
    price: "1.00",
    externalUrl: "https://example.com/agent-eval-dataset",
  },
  {
    title: "Minimal RAG Pipeline (Python)",
    description: "A single-file retrieval-augmented generation pipeline using FAISS and OpenAI.",
    price: "0.10",
    externalUrl: "https://example.com/rag-pipeline",
  },
  {
    title: "DeFi Yield Farming Research Report",
    description: "Analysis of yield strategies across Stellar, Ethereum, and Solana ecosystems.",
    price: "2.00",
    externalUrl: "https://example.com/defi-yield-report",
  },
] as const;

async function getOrCreateSeedPublisher() {
  const [existing] = await db
    .select()
    .from(publishers)
    .where(eq(publishers.email, SEED_EMAIL))
    .limit(1);

  if (existing) {
    console.log(`  Publisher already exists (id: ${existing.id})`);
    return existing;
  }

  const { publisher } = await registerPublisher({
    name: "SynapsVault Seed",
    email: SEED_EMAIL,
    walletAddress: config.PAY_TO,
  });
  console.log(`  Created seed publisher (id: ${publisher.id})`);
  return publisher;
}

export type SeedResourceRow = {
  id: string;
  title: string;
  description: string | null;
  price: string;
  contentHash: string | null;
  mimeType: string | null;
  verificationStatus: "pending" | "verified" | "rejected" | "skipped" | "review_required";
  listed: boolean;
  adminDelistedAt: Date | null;
  onchainStatus: "none" | "pending" | "registered" | "failed";
};

export function isModeratedSeedResource(resource: Pick<SeedResourceRow, "verificationStatus" | "adminDelistedAt">): boolean {
  return (
    resource.adminDelistedAt != null ||
    resource.verificationStatus === "rejected" ||
    resource.verificationStatus === "review_required" ||
    resource.verificationStatus === "skipped"
  );
}

export async function seedResources(publisherId: string, onchain: boolean) {
async function seedResources(publisherId: string, onchain: boolean) {
  const summary = { attempted: 0, succeeded: 0, failed: 0 };
  const track = async (resource: Parameters<typeof registerOnChain>[0]) => {
    summary.attempted++;
    if (await registerOnChain(resource)) summary.succeeded++;
    else summary.failed++;
  };

  const existing = await db
    .select({
      id: resources.id,
      title: resources.title,
      description: resources.description,
      price: resources.price,
      contentHash: resources.contentHash,
      mimeType: resources.mimeType,
      verificationStatus: resources.verificationStatus,
      listed: resources.listed,
      adminDelistedAt: resources.adminDelistedAt,
      onchainStatus: resources.onchainStatus,
    })
    .from(resources)
    .where(eq(resources.publisherId, publisherId));

  const existingByTitle = new Map<string, SeedResourceRow[]>();
  for (const row of existing) {
    const matches = existingByTitle.get(row.title) ?? [];
    matches.push(row);
    existingByTitle.set(row.title, matches);
  }

  for (const sample of SAMPLE_RESOURCES) {
    const existingMatches = existingByTitle.get(sample.title) ?? [];
    const recoverable = existingMatches.find((resource) => !isModeratedSeedResource(resource));
    let resource: SeedResourceRow;
    let created = false;

    if (recoverable) {
      resource = recoverable;
    } else if (existingMatches.length > 0) {
      console.log(`  Skipping "${sample.title}" (existing resource is intentionally moderated)`);
  const existingByTitle = new Map(existing.map((r) => [r.title, r]));
  const existingTitles = new Set(existingByTitle.keys());

  for (const sample of SAMPLE_RESOURCES) {
    if (existingTitles.has(sample.title)) {
      const row = existingByTitle.get(sample.title)!;
      if (onchain && row.onchainStatus !== "registered") {
        console.log(`  Registering existing "${sample.title}" on-chain (id: ${row.id})`);
        await track(row);
        continue;
      }
      console.log(`  Skipping "${sample.title}" (already exists)`);
      continue;
    } else {
      const createdResource = await createLinkResource({
        publisherId,
        title: sample.title,
        description: sample.description,
        price: sample.price,
        walletAddress: config.PAY_TO,
        externalUrl: sample.externalUrl,
      });
      resource = createdResource as SeedResourceRow;
      created = true;
    }

    // The create and catalog-update operations are intentionally separate:
    // reruns must repair the row left by an interrupted update.
    if (!isModeratedSeedResource(resource) && (resource.verificationStatus !== "verified" || !resource.listed)) {
      await db
        .update(resources)
        .set({ verificationStatus: "verified", listed: true })
        .where(
          and(
            eq(resources.id, resource.id),
            isNull(resources.adminDelistedAt),
            notInArray(resources.verificationStatus, ["rejected", "review_required", "skipped"]),
          ),
        );
      resource = { ...resource, verificationStatus: "verified", listed: true };
    }

    console.log(
      created
        ? `  Created "${sample.title}" ($${sample.price}) — id: ${resource.id}`
        : `  Ensured "${sample.title}" is visible — id: ${resource.id}`,
    );

    if (onchain && resource.onchainStatus !== "registered") {
      await registerOnChain(resource);
    if (onchain) {
      await track(resource);
    }
  }
  return summary;
}

async function registerOnChain(resource: {
  id: string;
  title: string;
  description: string | null;
  price: string;
  contentHash: string | null;
  mimeType: string | null;
}): Promise<boolean> {
  try {
    const metadata = JSON.stringify({
      title: resource.title,
      description: resource.description,
      contentHash: resource.contentHash,
      mimeType: resource.mimeType,
    });

    const tx = await registryClient.register({
      creator: registryKeypair.publicKey(),
      id: resource.id,
      price: usdcToStroops(resource.price),
      metadata,
      tags: [],
    });

    await tx.signAndSend(contract.basicNodeSigner(registryKeypair, NETWORK_PASSPHRASE));

    await db
      .update(resources)
      .set({ onchainStatus: "registered" })
      .where(eq(resources.id, resource.id));

    console.log(`    ✓ Registered on-chain`);
    return true;
  } catch (err) {
    console.warn(`    ⚠ On-chain registration failed: ${(err as Error).message}`);
    return false;
  }
}

async function main() {
  const onchain = process.argv.includes("--onchain");

  console.log("Seeding SynapsVault catalog...");
  if (onchain) console.log("  (--onchain: will register on Stellar testnet)");

  const publisher = await getOrCreateSeedPublisher();
  const summary = await seedResources(publisher.id, onchain);

  if (onchain) {
    console.log(
      `On-chain registrations: ${summary.succeeded} succeeded, ${summary.failed} failed (of ${summary.attempted})`,
    );
  }
  console.log("Done.");
  process.exit(summary.failed > 0 ? 1 : 0);
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
