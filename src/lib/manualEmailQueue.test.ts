import { describe, expect, it, vi } from "vitest";
import { BroadcastSmtpError, processManualEmailBatch, type ManualEmailJob } from "../../supabase/functions/email-mass-broadcast/manualEmailQueue";

const jobs: ManualEmailJob[] = Array.from({ length: 10 }, (_, index) => ({ delivery_id: String(index), account_id: "account", recipient: "test@example.invalid", subject: "test", html: "<p>test</p>", attempts: 1 }));
const dependencies = () => ({ now: () => 0, pause: vi.fn().mockResolvedValue(undefined), send: vi.fn().mockResolvedValue(undefined), accepted: vi.fn().mockResolvedValue(undefined), settle: vi.fn().mockResolvedValue(undefined), cooldown: vi.fn().mockResolvedValue(undefined) });

describe("durable manual email batches", () => {
  it("persists every acceptance before sending the next recipient", async () => {
    const deps = dependencies();
    const order: string[] = [];
    deps.send.mockImplementation(async (job) => { order.push(`send:${job.delivery_id}`); });
    deps.accepted.mockImplementation(async (job) => { order.push(`accepted:${job.delivery_id}`); });
    expect(await processManualEmailBatch(jobs, deps)).toEqual({ accepted: 10, failed: 0, deferred: 0 });
    expect(order.slice(0, 4)).toEqual(["send:0", "accepted:0", "send:1", "accepted:1"]);
  });

  it("SMTP 450 stops the batch and delays only unsent jobs for 15 minutes", async () => {
    const deps = dependencies();
    deps.send.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new BroadcastSmtpError(450, false));
    expect(await processManualEmailBatch(jobs, deps)).toEqual({ accepted: 2, failed: 0, deferred: 8 });
    expect(deps.send).toHaveBeenCalledTimes(3);
    expect(deps.cooldown).toHaveBeenCalledWith("1970-01-01T00:15:00.000Z");
    expect(deps.settle.mock.calls.filter((call) => call[1] === "queued").map((call) => call[0].delivery_id)).toEqual(["2", "3", "4", "5", "6", "7", "8", "9"]);
  });

  it("never retries an uncertain SMTP outcome or overwrites it as accepted", async () => {
    const deps = dependencies();
    deps.send.mockRejectedValueOnce(new BroadcastSmtpError(0, true));
    await processManualEmailBatch(jobs.slice(0, 1), deps);
    expect(deps.settle).toHaveBeenCalledWith(jobs[0], "uncertain", "smtp_outcome_unknown");
    expect(deps.accepted).not.toHaveBeenCalled();
    expect(deps.cooldown).not.toHaveBeenCalled();
  });

  it("stops on an acceptance-journal failure without retrying or sending more", async () => {
    const deps = dependencies();
    deps.accepted.mockRejectedValueOnce(new Error("journal unavailable"));
    await expect(processManualEmailBatch(jobs, deps)).rejects.toThrow("journal unavailable");
    expect(deps.send).toHaveBeenCalledTimes(1);
    expect(deps.settle.mock.calls.map((call) => call[0].delivery_id)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
    expect(deps.settle.mock.calls.every((call) => call[1] === "queued")).toBe(true);
  });

  it("retries a connection failure before DATA without treating it as acceptance", async () => {
    const deps = dependencies();
    deps.send.mockRejectedValueOnce(new BroadcastSmtpError(0, false));
    expect(await processManualEmailBatch(jobs, deps)).toEqual({ accepted: 0, failed: 0, deferred: 10 });
    expect(deps.accepted).not.toHaveBeenCalled();
    expect(deps.cooldown).toHaveBeenCalledTimes(1);
  });

  it("returns untouched jobs to the queue before the worker wall time expires", async () => {
    const deps = dependencies();
    let now = 0;
    deps.now = () => now;
    deps.send.mockImplementation(async () => { now += 31_000; });
    expect(await processManualEmailBatch(jobs, deps)).toEqual({ accepted: 2, failed: 0, deferred: 8 });
    expect(deps.send).toHaveBeenCalledTimes(2);
  });
});


describe("scheduled email queue pacing and retry bounds", () => {
  it("spaces SMTP attempts at least six seconds and journals before the next attempt", async () => {
    const deps = dependencies();
    let now = 0;
    const starts: number[] = [];
    deps.now = () => now;
    deps.pause.mockImplementation(async (ms) => { now += ms; });
    deps.send.mockImplementation(async () => { starts.push(now); now += 1_000; });
    expect(await processManualEmailBatch(jobs, deps)).toEqual({ accepted: 10, failed: 0, deferred: 0 });
    expect(starts).toEqual([0, 6_000, 12_000, 18_000, 24_000, 30_000, 36_000, 42_000, 48_000, 54_000]);
  });

  it("consumes retry allowance only for the recipient rejected with 450", async () => {
    const deps = dependencies();
    deps.send.mockRejectedValueOnce(new BroadcastSmtpError(450, false));
    await processManualEmailBatch(jobs, deps);
    expect(deps.settle).toHaveBeenCalledWith(jobs[0], "queued", "smtp_temporary_450", "1970-01-01T00:15:00.000Z");
    expect(deps.settle).toHaveBeenCalledWith(jobs[1], "queued", undefined, "1970-01-01T00:15:00.000Z");
  });

  it("terminates exhausted 450 retries but still cools down the provider before untouched recipients", async () => {
    const deps = dependencies();
    deps.send.mockRejectedValueOnce(new BroadcastSmtpError(450, false));
    expect(await processManualEmailBatch([{ ...jobs[0], attempts: 8 }, jobs[1]], deps)).toEqual({ accepted: 0, failed: 1, deferred: 1 });
    expect(deps.settle).toHaveBeenCalledWith(expect.objectContaining({ attempts: 8 }), "failed", "smtp_rejected_450");
    expect(deps.cooldown).toHaveBeenCalledTimes(1);
    expect(deps.send).toHaveBeenCalledTimes(1);
  });
});
