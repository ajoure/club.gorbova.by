import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({ read: vi.fn(), verify: vi.fn(), enroll: vi.fn(), remove: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "synthetic-user" }, signOut: vi.fn() }) }));
vi.mock("@/lib/adminMfa", () => ({ readMfa: mock.read, verifyMfa: mock.verify, removeMfa: mock.remove }));
vi.mock("@/lib/appAuthMutations", () => ({ authMutations: { mfaEnroll: mock.enroll } }));
import { AdminMfaPanel } from "./AdminMfaPanel";
const show = (challengeOnly = false) => render(<QueryClientProvider client={new QueryClient()}><AdminMfaPanel challengeOnly={challengeOnly} /></QueryClientProvider>);
describe("MFA panel", () => {
  beforeEach(() => { vi.resetAllMocks(); mock.read.mockResolvedValue({ factors: [], aal: "aal1" }); });
  it("shows optional setup and keeps pending seed out of persistent storage", async () => {
    mock.enroll.mockResolvedValue({ data: { id: "synthetic-factor", type: "totp", totp: { qr_code: "data:image/svg+xml,test", secret: "SYNTHETICONLY" } } });
    const storage = vi.spyOn(localStorage, "setItem"); show();
    fireEvent.click(await screen.findByText("Подключить приложение"));
    expect(await screen.findByText("SYNTHETICONLY")).toBeInTheDocument();
    expect(storage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Скрыть ключ")); expect(screen.queryByText("SYNTHETICONLY")).not.toBeInTheDocument();
    storage.mockRestore();
  });
  it("does not offer enrollment in challenge flow and supports a reserve factor", async () => {
    mock.read.mockResolvedValue({ factors: [{ id: "first" }, { id: "reserve" }], aal: "aal1" }); show(true);
    expect(await screen.findByLabelText("Приложение")).toBeInTheDocument();
    expect(screen.queryByText("Подключить приложение")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Приложение"), { target: { value: "reserve" } });
    fireEvent.change(screen.getByLabelText("Код из приложения"), { target: { value: "000000" } });
    fireEvent.click(screen.getByText("Подтвердить код"));
    await waitFor(() => expect(mock.verify).toHaveBeenCalledWith("reserve", "000000"));
  });
  it("disables removal at aal1", async () => {
    mock.read.mockResolvedValue({ factors: [{ id: "first" }], aal: "aal1" }); show();
    expect(await screen.findByText("Удалить")).toBeDisabled(); expect(mock.remove).not.toHaveBeenCalled();
  });
  it("fails visibly and does not expose a raw auth error", async () => {
    mock.read.mockRejectedValue(new Error("provider-details")); show();
    expect(await screen.findByRole("alert")).toBeInTheDocument(); expect(screen.queryByText("provider-details")).not.toBeInTheDocument();
  });
});

it("lists pending own factors so an interrupted setup can be cleaned after aal2", async () => {
  mock.read.mockResolvedValue({ allFactors: [{id:"pending",status:"unverified"}], factors: [], aal:"aal1" }); show();
  expect(await screen.findByText("Приложение 1 — не подтверждено")).toBeInTheDocument();
  expect(screen.getByText("Удалить")).toBeDisabled();
});

it("can select and verify a different factor when native aal2 is not trusted", async () => {
  mock.read.mockResolvedValue({ factors:[{id:"untrusted"},{id:"reserve"}],aal:"aal2" }); show(true);
  fireEvent.change(await screen.findByLabelText("Приложение"),{target:{value:"reserve"}});
  fireEvent.change(screen.getByLabelText("Код из приложения"),{target:{value:"000000"}});
  fireEvent.click(screen.getByText("Подтвердить код"));
  await waitFor(()=>expect(mock.verify).toHaveBeenCalledWith("reserve","000000"));
});
