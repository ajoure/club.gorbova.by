import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({ read: vi.fn(), admin: true }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ session: { access_token: "synthetic-token" } }) }));
vi.mock("@/hooks/useRbac", () => ({ useRbac: () => ({ hasAdminAccess: mock.admin, loading: false }) }));
vi.mock("@/lib/adminMfa", () => ({ readMfa: mock.read }));
vi.mock("./AdminMfaPanel", () => ({ AdminMfaPanel: () => <div>challenge panel</div> }));
import { AdminMfaGate } from "./AdminMfaGate";
beforeEach(() => { vi.resetAllMocks(); mock.admin = true; });
it("does not change ordinary customer flow or call MFA APIs", () => {
  mock.admin = false; render(<AdminMfaGate>customer content</AdminMfaGate>);
  expect(screen.getByText("customer content")).toBeInTheDocument(); expect(mock.read).not.toHaveBeenCalled();
});
it("leaves enrollment voluntary", async () => {
  mock.read.mockResolvedValue({ factors: [], aal: "aal1" }); render(<AdminMfaGate>admin content</AdminMfaGate>);
  expect(await screen.findByText("admin content")).toBeInTheDocument();
});
it("requires challenge after first-factor login for enrolled admins", async () => {
  mock.read.mockResolvedValue({ factors: [{ id: "synthetic-factor" }], aal: "aal1" }); render(<AdminMfaGate>admin content</AdminMfaGate>);
  expect(await screen.findByText("challenge panel")).toBeInTheDocument(); expect(screen.queryByText("admin content")).not.toBeInTheDocument();
});
it("denies the UI on an MFA read failure", async () => {
  mock.read.mockRejectedValue(new Error("unavailable")); render(<AdminMfaGate>admin content</AdminMfaGate>);
  expect(await screen.findByRole("alert")).toBeInTheDocument(); expect(screen.queryByText("admin content")).not.toBeInTheDocument();
});
