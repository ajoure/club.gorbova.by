import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthMutationFacade } from "./authMutationFacade";
import { installLocks } from "@/test/adminReturn/fixture";
import { withAuthLease, writeFence } from "./impersonationStorage";
function setup(aal = "aal1") {
  const enroll = vi.fn().mockResolvedValue({ data: {} });
  const verify = vi.fn().mockResolvedValue({ data: {} });
  const remove = vi.fn().mockResolvedValue({ data: {} });
  const auth = { mfa: { listFactors: vi.fn().mockResolvedValue({ data: { all: [] } }), enroll, challengeAndVerify: verify, unenroll: remove, getAuthenticatorAssuranceLevel: vi.fn().mockResolvedValue({ data: { currentLevel: aal } }) } };
  return { enroll, verify, remove, facade: createAuthMutationFacade(auth as unknown as Parameters<typeof createAuthMutationFacade>[0]) };
}
beforeEach(() => { localStorage.clear(); installLocks(); vi.stubGlobal("BroadcastChannel", undefined); });
afterEach(() => vi.unstubAllGlobals());
describe("MFA serialized facade", () => {
  it("refuses deletion from aal1 before dispatch", async () => {
    const s = setup(); await expect(s.facade.mfaUnenroll({ factorId: "synthetic" })).rejects.toThrow("MFA_STEP_UP_REQUIRED"); expect(s.remove).not.toHaveBeenCalled();
  });
  it("permits deletion after aal2 under the lease", async () => {
    const s = setup("aal2"); await s.facade.mfaUnenroll({ factorId: "synthetic" }); expect(s.remove).toHaveBeenCalledOnce();
  });
  it("does not dispatch any MFA mutation while return recovery owns the session", async () => {
    const s = setup("aal2");
    await withAuthLease(async lease => writeFence({ operationId: "synthetic-return", phase: "recovery", deadline: Date.now() + 30000 }, lease));
    await expect(s.facade.mfaEnroll({ factorType: "totp" })).rejects.toThrow("RETURN_RECOVERY_REQUIRED");
    await expect(s.facade.mfaVerify({ factorId: "synthetic", code: "000000" })).rejects.toThrow("RETURN_RECOVERY_REQUIRED");
    await expect(s.facade.mfaUnenroll({ factorId: "synthetic" })).rejects.toThrow("RETURN_RECOVERY_REQUIRED");
    expect(s.enroll).not.toHaveBeenCalled(); expect(s.verify).not.toHaveBeenCalled(); expect(s.remove).not.toHaveBeenCalled();
  });
});
