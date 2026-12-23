import { describe, expect, it } from "vitest";
import { storedPromptTokens } from "./gemma-context-usage.js";

describe("storedPromptTokens", () => {
  it("adds cache buckets to the uncached input", () => {
    expect(
      storedPromptTokens({ inputTokens: 10_000, cacheReadTokens: 2_000, cacheWriteTokens: 0 }),
    ).toBe(12_000);
  });

  it("stays unknown when the provider stored no input count", () => {
    expect(storedPromptTokens({ inputTokens: null, cacheReadTokens: 4 })).toBeNull();
  });
});
