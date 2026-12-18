import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockSelect,
  mockSelectFrom,
  mockSelectWhere,
  mockUpdate,
  mockUpdateSet,
  mockUpdateWhere,
  mockCreateLinkResource,
} = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockSelectFrom: vi.fn(),
  mockSelectWhere: vi.fn(),
  mockUpdate: vi.fn(),
  mockUpdateSet: vi.fn(),
  mockUpdateWhere: vi.fn(),
  mockCreateLinkResource: vi.fn(),
}));

vi.mock("../src/db/client.js", () => ({
  db: {
    select: mockSelect,
    update: mockUpdate,
  },
}));

vi.mock("../src/db/schema.js", () => ({
  publishers: {},
  resources: {
    publisherId: "publisherId",
    title: "title",
    id: "id",
    description: "description",
    price: "price",
    contentHash: "contentHash",
    mimeType: "mimeType",
    verificationStatus: "verificationStatus",
    listed: "listed",
    adminDelistedAt: "adminDelistedAt",
    onchainStatus: "onchainStatus",
  },
}));

vi.mock("../src/services/publisherService.js", () => ({
  registerPublisher: vi.fn(),
}));

vi.mock("../src/services/resourceService.js", () => ({
  createLinkResource: mockCreateLinkResource,
}));

vi.mock("../src/services/registryClient.js", () => ({
  NETWORK_PASSPHRASE: "test",
  registryClient: {},
  registryKeypair: { publicKey: () => "GTEST" },
}));

vi.mock("@stellar/stellar-sdk", () => ({
  contract: { basicNodeSigner: vi.fn() },
}));

vi.mock("../src/config.js", () => ({
  config: { PAY_TO: "GTEST" },
}));

import { seedResources, isModeratedSeedResource } from "./seed.js";

describe("seedResources()", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSelect.mockReturnValue({ from: mockSelectFrom });
    mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
    mockUpdate.mockReturnValue({ set: mockUpdateSet });
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
  });

  it("reruns a created row after the catalog update was interrupted", async () => {
    let persistedRows: any[] = [];
    mockSelectWhere.mockImplementation(async () => persistedRows);
    mockCreateLinkResource.mockImplementation(async () => {
      persistedRows = [{
        id: "r1",
        title: "GPT Prompt Engineering Cheatsheet",
        description: "description",
        price: "0.25",
        contentHash: null,
        mimeType: null,
        verificationStatus: "pending",
        listed: false,
        adminDelistedAt: null,
        onchainStatus: "none",
      }];
      return persistedRows[0];
    });
    mockUpdateWhere
      .mockRejectedValueOnce(new Error("injected update failure"))
      .mockResolvedValue([]);

    await expect(seedResources("publisher-1", false)).rejects.toThrow("injected update failure");

    mockCreateLinkResource.mockClear();
    await seedResources("publisher-1", false);

    expect(mockCreateLinkResource.mock.calls.some(([data]) =>
      data.title === "GPT Prompt Engineering Cheatsheet",
    )).toBe(false);
    expect(mockUpdateSet).toHaveBeenCalledWith({ verificationStatus: "verified", listed: true });
  });

  it("promotes unmoderated existing rows and leaves moderated rows untouched", async () => {
    mockSelectWhere.mockResolvedValue([
      {
        id: "pending",
        title: "GPT Prompt Engineering Cheatsheet",
        verificationStatus: "pending",
        listed: false,
        adminDelistedAt: null,
      },
      {
        id: "rejected",
        title: "Stellar Smart Contract Patterns",
        verificationStatus: "rejected",
        listed: false,
        adminDelistedAt: null,
      },
      {
        id: "review",
        title: "AI Agent Evaluation Dataset",
        verificationStatus: "review_required",
        listed: false,
        adminDelistedAt: null,
      },
      {
        id: "delisted",
        title: "Minimal RAG Pipeline (Python)",
        verificationStatus: "verified",
        listed: false,
        adminDelistedAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        id: "defi",
        title: "DeFi Yield Farming Research Report",
        verificationStatus: "verified",
        listed: true,
        adminDelistedAt: null,
      },
    ]);
    mockUpdateWhere.mockResolvedValue([]);

    await seedResources("publisher-1", false);

    expect(mockUpdateSet).toHaveBeenCalledTimes(1);
    expect(mockUpdateSet).toHaveBeenCalledWith({ verificationStatus: "verified", listed: true });
    expect(isModeratedSeedResource({ verificationStatus: "rejected", adminDelistedAt: null })).toBe(true);
  });
});
