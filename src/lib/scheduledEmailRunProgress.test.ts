import { describe, expect, it } from "vitest";
import dispatcherSource from "../../supabase/functions/process-scheduled-broadcasts/index.ts?raw";
import { emailRunProgress, emailDispatchClaim, emailDispatchCompletion } from "../../supabase/functions/process-scheduled-broadcasts/emailRunProgress";

describe("scheduled email progress after durable enqueue", () => {
  it("preserves live acceptance counters when the dispatcher returns after a worker", () => {
    const existing = { sent_count: 7, failed_count: 1, skipped_count: 2, finished_at: null };
    expect({ ...existing, ...emailRunProgress(true, { sent: 0, failed: 0, skipped: 0 }, "later") }).toEqual(existing);
  });
  it("preserves even an early terminal timestamp from the queue worker", () => {
    const existing = { sent_count: 10, finished_at: "worker-finished" };
    expect({ ...existing, ...emailRunProgress(true, { sent: 0, failed: 0, skipped: 0 }, "dispatcher-returned") }).toEqual(existing);
  });
  it("still records terminal synchronous channels and empty batches", () => {
    expect(emailRunProgress(false, { sent: 3, failed: 1, skipped: 2 }, "done")).toEqual({ finished_at: "done", sent_count: 3, failed_count: 1, skipped_count: 2 });
  });
});


describe("atomic email dispatch marker", () => {
  it("sets the marker in the same claim patch that consumes a scheduled slot", () => {
    expect(emailDispatchClaim(['telegram', 'email'], 'start')).toEqual({ next_run_at: null, email_queue_dispatch_started_at: 'start' });
  });
  it("marks a force email dispatch without consuming its original scheduled time", () => {
    expect(emailDispatchClaim(['email'], 'force-start', true)).toEqual({ email_queue_dispatch_started_at: 'force-start' });
    expect(emailDispatchClaim(['telegram'], 'start')).toEqual({ next_run_at: null });
  });
  it("releases only an owned marker atomically with the new schedule", () => {
    const patch = { next_run_at: 'tomorrow', last_run_at: 'today' };
    expect(emailDispatchCompletion(patch, true)).toEqual({ ...patch, email_queue_dispatch_started_at: null });
    expect(emailDispatchCompletion(patch, false)).toEqual(patch);
  });
});


it("uses one atomic marker/slot CAS and guards schedule release by the acquired marker", () => {
  expect(dispatcherSource).toMatch(/\.update\(emailDispatchClaim\(channels, emailDispatchStartedAt\)\)[\s\S]*?\.eq\('next_run_at', tpl.next_run_at\)[\s\S]*?\.is\('email_queue_dispatch_started_at', null\)/);
  expect(dispatcherSource).toContain('.update(emailDispatchClaim(channels, emailDispatchStartedAt, true))');
  expect(dispatcherSource).toContain('.update(emailDispatchCompletion(patch, Boolean(marker)))');
  expect(dispatcherSource).toContain("if (marker) update = update.eq('email_queue_dispatch_started_at', marker)");
});
