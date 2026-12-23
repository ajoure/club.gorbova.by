/** Message caches are isolated by the history scope, never by sender UI alone. */
export const COMBINED_TELEGRAM_SCOPE = "combined-senders-v1";

export function telegramMessageCacheKey(userId: string, scope = COMBINED_TELEGRAM_SCOPE) {
  return ["telegram-messages", userId, scope] as const;
}

export function latestObservedIncomingBoundary(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  let boundary: string | null = null;
  const subMillisecond = (value: string) =>
    (value.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/)?.[1] || "").padEnd(9, "0").slice(3, 9);
  for (const message of messages) {
    if (message?.direction !== "incoming" || typeof message.created_at !== "string" ||
        !Number.isFinite(Date.parse(message.created_at))) continue;
    if (!boundary || Date.parse(message.created_at) > Date.parse(boundary) ||
        (Date.parse(message.created_at) === Date.parse(boundary) &&
          subMillisecond(message.created_at) > subMillisecond(boundary))) boundary = message.created_at;
  }
  return boundary;
}

/** Match the server support boundary: Business IDs override any bot label. */
export function latestObservedSupportIncoming(messages: unknown, botId: string): { id: string; created_at: string } | null {
  if (!Array.isArray(messages)) return null;
  const incoming = messages.filter(message => message?.direction === "incoming" &&
    message.bot_id === botId && message.transport === "bot" &&
    message.business_account_id == null && message.business_connection_id == null &&
    typeof message.id === "string");
  const boundary = latestObservedIncomingBoundary(incoming);
  if (!boundary) return null;
  return incoming.filter(message => message.created_at === boundary)
    .sort((a, b) => b.id.localeCompare(a.id))[0] ?? null;
}
