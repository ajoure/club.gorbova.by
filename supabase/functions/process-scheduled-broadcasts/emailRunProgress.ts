/** A durable queue owns its live counters and terminal timestamp. The
 * dispatcher can return after enqueue even if a worker has already advanced
 * this run; writing zeros or a completion time here would erase that evidence. */
export function emailRunProgress(queued: boolean, counts: { sent: number; failed: number; skipped: number }, finishedAt: string) {
  return queued ? {} : {
    finished_at: finishedAt,
    sent_count: counts.sent,
    failed_count: counts.failed,
    skipped_count: counts.skipped,
  };
}

/** Store the dispatch marker in the same row mutation that consumes the slot. */
export function emailDispatchClaim(channels: string[], startedAt: string, forced = false) {
  return {
    ...(!forced ? { next_run_at: null } : {}),
    ...(channels.includes('email') ? { email_queue_dispatch_started_at: startedAt } : {}),
  };
}

/** The completion update releases its marker atomically with schedule advance. */
export function emailDispatchCompletion(patch: Record<string, unknown>, ownsMarker: boolean) {
  return { ...patch, ...(ownsMarker ? { email_queue_dispatch_started_at: null } : {}) };
}
