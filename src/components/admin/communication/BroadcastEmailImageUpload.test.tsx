import { fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BroadcastEmailImageUpload } from "./BroadcastEmailImageUpload";

vi.mock("@/lib/featureFlags", () => ({ BROADCAST_EMAIL_IMAGE_UPLOAD_RELEASED: true }));

const mocks = vi.hoisted(() => ({
  admin: true, loading: false,
  validate: vi.fn(), decode: vi.fn(), upload: vi.fn(), from: vi.fn(), copy: vi.fn(),
}));
vi.mock("@/hooks/usePermissions", () => ({ usePermissions: () => ({ isAdmin: () => mocks.admin, loading: mocks.loading }) }));
vi.mock("@/lib/broadcastEmailImage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/broadcastEmailImage")>()),
  BROADCAST_EMAIL_IMAGE_ACCEPT: ".png,.jpg,.jpeg,.gif,.webp",
  BROADCAST_EMAIL_IMAGE_BUCKET: "broadcast-email-images",
  validateBroadcastEmailImage: mocks.validate,
  decodeBroadcastEmailImage: mocks.decode,
}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { storage: { from: mocks.from } } }));

const publicUrl = "https://example.test/functions/v1/broadcast-email-image?image=00000000-0000-4000-8000-000000000001.png";
const choose = () => fireEvent.change(screen.getByLabelText("Выбрать картинку для письма"), {
  target: { files: [new File(["pixels"], "private-original.png", { type: "image/png" })] },
});
beforeEach(() => {
  vi.stubEnv("VITE_SUPABASE_URL", "https://example.test");
  vi.spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000001");
  vi.clearAllMocks(); mocks.admin = true; mocks.loading = false;
  mocks.validate.mockResolvedValue({ extension: "png", contentType: "image/png" });
  mocks.decode.mockResolvedValue(undefined); mocks.upload.mockResolvedValue({ error: null });
  mocks.copy.mockResolvedValue(undefined);
  mocks.from.mockReturnValue({ upload: mocks.upload });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: mocks.copy } });
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
describe("email illustration uploader", () => {
  it.each([[false, false], [true, true]])("hides upload without confirmed admin role (admin=%s/loading=%s)", (admin, loading) => {
    mocks.admin = admin; mocks.loading = loading; render(<BroadcastEmailImageUpload />);
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("returns/copies a stable Edge URL without public or signed Storage URLs", async () => {
    render(<BroadcastEmailImageUpload />); choose();
    expect(await screen.findByDisplayValue(publicUrl)).toBeTruthy();
    expect(mocks.from).toHaveBeenCalledWith("broadcast-email-images");
    expect(mocks.upload).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f-]{36}\.png$/), expect.any(File), {
      contentType: "image/png", upsert: false, cacheControl: "31536000",
    });
    fireEvent.click(screen.getByRole("button", { name: "Скопировать" }));
    await screen.findByRole("button", { name: "Скопировано" });
    expect(mocks.copy).toHaveBeenCalledWith(publicUrl);
  }, 15_000);
  it("never uploads invalid files", async () => {
    mocks.validate.mockRejectedValue(new Error("Неверный формат"));
    render(<BroadcastEmailImageUpload />); choose();
    expect(await screen.findByRole("alert")).toHaveTextContent("Неверный формат");
    expect(mocks.upload).not.toHaveBeenCalled();
  });
  it("fails before upload when the delivery address is misconfigured", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "http://unsafe.example.test");
    render(<BroadcastEmailImageUpload />); choose();
    expect(await screen.findByRole("alert")).toHaveTextContent("Недоступен адрес хранилища");
    expect(mocks.upload).not.toHaveBeenCalled();
  });
  it("never uploads a corrupt image", async () => {
    mocks.decode.mockRejectedValue(new Error("Повреждённая картинка"));
    render(<BroadcastEmailImageUpload />); choose();
    await screen.findByRole("alert"); expect(mocks.upload).not.toHaveBeenCalled();
  });
  it("does not return a URL on failed upload or retry automatically", async () => {
    mocks.upload.mockResolvedValue({ error: new Error("offline") });
    render(<BroadcastEmailImageUpload />); choose();
    await screen.findByRole("alert"); expect(screen.queryByDisplayValue(publicUrl)).toBeNull();
    expect(mocks.upload).toHaveBeenCalledTimes(1);
  });
  it("blocks double selection while an upload is in flight", async () => {
    let complete!: (result: {error: null}) => void;
    mocks.upload.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    render(<BroadcastEmailImageUpload />); choose();
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce()); choose();
    expect(mocks.upload).toHaveBeenCalledOnce(); complete({ error: null });
    await screen.findByDisplayValue(publicUrl);
  });
  it("keeps selectable URL when clipboard access fails", async () => {
    mocks.copy.mockRejectedValue(new Error("denied")); render(<BroadcastEmailImageUpload />); choose();
    await screen.findByDisplayValue(publicUrl); fireEvent.click(screen.getByRole("button", { name: "Скопировать" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("вручную");
    expect(screen.getByDisplayValue(publicUrl)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Скопировано" })).toBeNull();
  });
});
