import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ list: vi.fn(), assurance: vi.fn(), verify: vi.fn(), remove: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { auth: { mfa: { listFactors: mocks.list, getAuthenticatorAssuranceLevel: mocks.assurance } } } }));
vi.mock("./appAuthMutations", () => ({ authMutations: { mfaVerify: mocks.verify, mfaUnenroll: mocks.remove } }));
import { readMfa, verifyMfa, removeMfa } from "./adminMfa";
describe("MFA read and verification boundary", () => {
  beforeEach(() => vi.resetAllMocks());
  it("fails closed when the factor list is unavailable", async () => {
    mocks.list.mockResolvedValue({ error: {} }); mocks.assurance.mockResolvedValue({ data: { currentLevel: "aal1" } });
    await expect(readMfa()).rejects.toThrow("MFA_UNAVAILABLE");
  });
  it("uses verified TOTP list, not unverified pending factors", async () => {
    mocks.list.mockResolvedValue({ data: { totp: [{ id: "synthetic-factor" }], all: [{ id: "unverified" }] } });
    mocks.assurance.mockResolvedValue({ data: { currentLevel: "aal1" } });
    expect(await readMfa()).toEqual({ allFactors: [], factors: [{ id: "synthetic-factor" }], aal: "aal1" });
  });
  it("does not dispatch invalid code", async () => {
    await expect(verifyMfa("synthetic-factor", "123")).rejects.toThrow("MFA_CODE_FORMAT");
    expect(mocks.verify).not.toHaveBeenCalled();
  });
  it("reports failed verification without forwarding provider details", async () => {
    mocks.verify.mockResolvedValue({ error: { message: "provider details" } });
    await expect(verifyMfa("synthetic-factor", "000000")).rejects.toThrow("MFA_VERIFY_FAILED");
  });
  it("delegates deletion to the serialized facade", async () => {
    mocks.remove.mockResolvedValue({ data: {} }); await removeMfa("synthetic-factor");
    expect(mocks.remove).toHaveBeenCalledWith({ factorId: "synthetic-factor" });
  });
});
