import { Buffer, File as BufferFile } from "node:buffer";
import { describe, expect, it } from "vitest";
import { BROADCAST_EMAIL_IMAGE_MAX_BYTES, broadcastEmailImageUrl, validateBroadcastEmailImage } from "./broadcastEmailImage";

const makeFile = (...args: ConstructorParameters<typeof BufferFile>) => new BufferFile(...args) as unknown as File;

const headers = [
  ["png", "image/png", [137,80,78,71,13,10,26,10]],
  ["jpg", "image/jpeg", [255,216,255,224]],
  ["jpeg", "image/jpeg", [255,216,255,224]],
  ["gif", "image/gif", [...Buffer.from("GIF89a")]],
  ["webp", "image/webp", [...Buffer.from("RIFF1234WEBP")]],
] as const;

describe("durable image URLs", () => {
  const image = "00000000-0000-4000-8000-000000000001.png";
  it("uses an absolute fixed Edge path without expiry or Storage public access", () => {
    expect(broadcastEmailImageUrl(image, "https://app.example.test/ignored?x=1"))
      .toBe(`https://app.example.test/functions/v1/broadcast-email-image?image=${image}`);
  });
  it.each(["../private.png", "folder/"+image, "https://example.test/a.png", image+"?token=x", "00000000-0000-1000-8000-000000000001.png", image.replace('.png','.svg')])
    ("rejects non-illustration path %s", path => expect(() => broadcastEmailImageUrl(path, "https://app.example.test")).toThrow());
  it.each(["http://app.example.test", "https://user:password@app.example.test", "not-a-url"])
    ("rejects unsafe base %s", base => expect(() => broadcastEmailImageUrl(image, base)).toThrow());
});

describe("broadcast email image validation", () => {
  it.each(headers)("accepts matching %s files", async (extension, type, header) => {
    await expect(validateBroadcastEmailImage(makeFile([new Uint8Array(header)], `photo.${extension}`, { type })))
      .resolves.toEqual({ contentType: type, extension: extension === "jpeg" ? "jpg" : extension });
  });
  it.each([
    ["picture.svg", "image/svg+xml", "<svg></svg>"],
    ["picture.png", "image/png", "<script>alert(1)</script>"],
    ["picture.jpg", "image/png", "not really a jpeg"],
    ["picture.png.html", "image/png", "html"],
    ["picture.png", "", "unknown type"],
    ["picture.png", "image/png", ""],
  ])("rejects unsafe/mismatched file %s (%s)", async (name, type, content) => {
    await expect(validateBroadcastEmailImage(makeFile([content], name, { type }))).rejects.toThrow();
  });
  it("rejects oversized files before inspecting their contents", async () => {
    await expect(validateBroadcastEmailImage(makeFile([new Uint8Array(BROADCAST_EMAIL_IMAGE_MAX_BYTES + 1)], "big.png", { type: "image/png" }))).rejects.toThrow("5 МБ");
  });
  it("accepts the exact limit and case-insensitive extensions", async () => {
    const bytes = new Uint8Array(BROADCAST_EMAIL_IMAGE_MAX_BYTES);
    bytes.set(headers[0][2]);
    await expect(validateBroadcastEmailImage(makeFile([bytes], "photo.PNG", { type: "image/png" }))).resolves.toBeTruthy();
  });
});
