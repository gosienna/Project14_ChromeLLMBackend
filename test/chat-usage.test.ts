import { describe, expect, it } from "vitest";
import { contextUsage, usageText } from "../src/ui/chat/usage";

describe("chat token meter", () => {
  it("reports used, left and the longest next reply", () => {
    const u = contextUsage({ inputQuota: 8192, maxOutputTokens: 4096 }, 1234);
    expect(u).toEqual({ used: 1234, quota: 8192, left: 6958, maxReply: 4096 });
    expect(usageText(u)).toBe("Context 1,234 / 8,192 used · 6,958 left · max reply 4,096");
  });

  it("caps the reply at the context still free and never goes negative", () => {
    expect(contextUsage({ inputQuota: 8192, maxOutputTokens: 16384 }, 8000)).toMatchObject({ left: 192, maxReply: 192 });
    expect(contextUsage({ inputQuota: 8192, maxOutputTokens: 16384 }, 9000)).toMatchObject({ left: 0, maxReply: 0 });
  });
});
