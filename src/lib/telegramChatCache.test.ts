import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { latestObservedIncomingBoundary, latestObservedSupportIncoming, telegramMessageCacheKey } from "./telegramChatCache";

describe("observed Telegram read boundary", () => {
  it("reads the mounted chat cache instead of a stale legacy cache or outgoing timestamp", () => {
    const cache = new QueryClient();
    cache.setQueryData(["telegram-messages", "contact"], [{ direction: "incoming", created_at: "2026-10-22T08:00:00Z" }]);
    cache.setQueryData(telegramMessageCacheKey("contact"), [
      { direction: "incoming", created_at: "2026-10-22T10:20:41.029785Z" },
      { direction: "outgoing", created_at: "2026-10-22T11:00:00Z" },
      { direction: "incoming", created_at: "invalid" },
    ]);
    expect(latestObservedIncomingBoundary(cache.getQueryData(telegramMessageCacheKey("contact"))))
      .toBe("2026-10-22T10:20:41.029785Z");
    expect(cache.getQueryData(telegramMessageCacheKey("other-contact"))).toBeUndefined();
    expect(cache.getQueryData(telegramMessageCacheKey("contact", "support-bot:synthetic"))).toBeUndefined();
  });
  it("never invents a boundary without a loaded incoming message", () => {
    expect(latestObservedIncomingBoundary(undefined)).toBeNull();
    expect(latestObservedIncomingBoundary([{ direction: "outgoing", created_at: "2026-10-22T11:00:00Z" }])).toBeNull();
  });
  it("preserves PostgreSQL microseconds when messages share one JavaScript millisecond", () => {
    expect(latestObservedIncomingBoundary([
      { direction: "incoming", created_at: "2026-10-22T10:20:41.029785Z" },
      { direction: "incoming", created_at: "2026-10-22T10:20:41.029786Z" },
    ])).toBe("2026-10-22T10:20:41.029786Z");
  });
});

describe("support bot observed incoming", () => {
  const bot = { id: "bot-incoming", bot_id: "support", transport: "bot", direction: "incoming", created_at: "2026-12-23T09:29:41.000001Z", business_account_id: null, business_connection_id: null };
  it("ignores newer Business, mislabeled Business, other bots and outgoing messages", () => {
    const newer = { ...bot, created_at: "2026-12-23T09:37:02Z" };
    expect(latestObservedSupportIncoming([bot,
      { ...newer, id: "business", transport: "business", business_account_id: "account", business_connection_id: "connection" },
      { ...newer, id: "mislabeled-account", business_account_id: "account" },
      { ...newer, id: "mislabeled-connection", business_connection_id: "connection" },
      { ...newer, id: "other", bot_id: "other" },
      { ...newer, id: "outgoing", direction: "outgoing" },
      { ...newer, id: "unknown", transport: null },
    ], "support")?.id).toBe(bot.id);
  });
  it("returns no boundary for a Business-only snapshot", () => {
    expect(latestObservedSupportIncoming([{ ...bot, transport: "business" }], "support")).toBeNull();
  });
  it("retains microseconds and resolves equal timestamps by descending id", () => {
    expect(latestObservedSupportIncoming([bot,
      { ...bot, id: "a", created_at: "2026-12-23T09:29:41.000002Z" },
      { ...bot, id: "z", created_at: "2026-12-23T09:29:41.000002Z" },
    ], "support")?.id).toBe("z");
  });
});
