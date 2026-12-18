import { describe, expect, it, vi } from "vitest";
import { RegistryPersistError, registerAndReconcile } from "./registry-reconcile.js";

describe("registerAndReconcile()", () => {
  it("submits then persists when not on chain", async () => {
    const deps = { existsOnChain: vi.fn().mockResolvedValue(false), submit: vi.fn(), markRegistered: vi.fn() };
    expect(await registerAndReconcile("r1", deps)).toBe("registered");
    expect(deps.submit).toHaveBeenCalledOnce();
  });

  it("throws RegistryPersistError when DB write fails after chain success", async () => {
    const deps = {
      existsOnChain: vi.fn().mockResolvedValue(false),
      submit: vi.fn(),
      markRegistered: vi.fn().mockRejectedValue(new Error("db down")),
    };
    await expect(registerAndReconcile("r1", deps)).rejects.toBeInstanceOf(RegistryPersistError);
  });

  it("retry repairs local state without resubmitting", async () => {
    const deps = { existsOnChain: vi.fn().mockResolvedValue(true), submit: vi.fn(), markRegistered: vi.fn() };
    expect(await registerAndReconcile("r1", deps)).toBe("already_on_chain");
    expect(deps.submit).not.toHaveBeenCalled();
    expect(deps.markRegistered).toHaveBeenCalledOnce();
  });
});
