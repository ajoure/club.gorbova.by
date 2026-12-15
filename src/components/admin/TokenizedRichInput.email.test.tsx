import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { TokenizedRichInput } from "./TokenizedRichInput";

const editorState = vi.hoisted(() => ({ editor: null as Editor | null }));
vi.mock("@tiptap/react", async (importOriginal) => {
  const original = await importOriginal<typeof import("@tiptap/react")>();
  return { ...original, useEditor: (...args: Parameters<typeof original.useEditor>) => {
    const editor = original.useEditor(...args);
    editorState.editor = editor;
    return editor;
  } };
});
vi.mock("@/utils/templateAutoSuggest", () => ({ loadCanonicalTokenRefs: async () => [], loadRegistryRefs: async () => [] }));
vi.mock("@/lib/tokens/tokenRegistry", () => ({
  loadProductFields: async () => [], setProductFieldsCache: () => {}, tokenStringToLabel: () => "Имя",
  setRegistryRefsCache: () => {}, extractShortUuid: () => "", loadTokensForContext: async () => [],
}));
vi.mock("@/components/ai-documents/FieldPickerPopover", () => ({ FieldPickerPopover: () => null }));

const clients: QueryClient[] = [];
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); editorState.editor = null; });
function setup(value: string, format: "message" | "html-source" = "html-source") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const onChange = vi.fn();
  const view = render(<QueryClientProvider client={client}><TokenizedRichInput format={format} value={value} onChange={onChange} isActive={false} /></QueryClientProvider>);
  return { ...view, onChange };
}

describe("email source editor", () => {
  it("preserves a full multiline document, blank lines, indentation and trailing newline", async () => {
    const { container, onChange } = setup("");
    await waitFor(() => expect(editorState.editor).not.toBeNull());
    const source = '<!doctype html>\n<html lang="ru">\n<head>\n  <style>.mail_box { color:#123456; }</style>\n</head>\n\n<body>\n  <p>Первая строка</p>\n  <a href="https://example.test/a_b?q=1&amp;x=2">{{contact.first_name}}</a>\n</body>\n</html>\n';
    fireEvent.paste(container.querySelector(".ProseMirror")!, { clipboardData: { getData: (type: string) => type === "text/plain" ? source.replace(/\n/g, "\r\n") : "<p>Preview</p>" } });
    expect(onChange).toHaveBeenLastCalledWith(source);
    expect(container.querySelector(".ProseMirror html, .ProseMirror style, .ProseMirror a")).toBeNull();
    expect(editorState.editor!.state.selection.empty).toBe(true);
  });

  it("joins pasted lines to the surrounding selection without losing its prefix or suffix", async () => {
    const { container, onChange } = setup('<p>before REPLACE after</p>');
    await waitFor(() => expect(editorState.editor).not.toBeNull());
    act(() => editorState.editor!.commands.setTextSelection({ from: 11, to: 18 }));
    fireEvent.paste(container.querySelector(".ProseMirror")!, { clipboardData: { getData: () => 'first\n\n  last' } });
    expect(onChange).toHaveBeenLastCalledWith('<p>before first\n\n  last after</p>');
  });

  it("can paste when a Fragment from a second module instance is rejected by the active view", async () => {
    const { container, onChange } = setup("");
    await waitFor(() => expect(editorState.editor).not.toBeNull());
    // The published failure is an instanceof boundary: ESM and CJS are real,
    // distinct module instances, not a mock of the editor's paste handler.
    const { Fragment } = createRequire(import.meta.url)("prosemirror-model");
    const editor = editorState.editor!;
    const foreign = Fragment.fromJSON(editor.schema, [
      { type: "text", text: "first" }, { type: "hardBreak" }, { type: "text", text: "second" },
    ]);
    expect(() => editor.state.tr.replaceWith(1, 1, foreign)).toThrow(/multiple versions of prosemirror-model/);
    fireEvent.paste(container.querySelector(".ProseMirror")!, { clipboardData: { getData: () => 'first\nsecond' } });
    expect(onChange).toHaveBeenLastCalledWith('first\nsecond');
  });

  it.each(['<p>Одна строка <a href="https://example.test/a_b">ссылка</a></p>', 'Обычный текст https://example.test/a_b?q=1&x=2'])('keeps single-line source and ordinary text literal: %s', async source => {
    const { container, onChange } = setup("");
    await waitFor(() => expect(editorState.editor).not.toBeNull());
    fireEvent.paste(container.querySelector(".ProseMirror")!, { clipboardData: { getData: () => source } });
    expect(onChange).toHaveBeenLastCalledWith(source);
    expect(container.querySelector(".ProseMirror a")).toBeNull();
  });

  it("does not delete selected source when the clipboard has no plain text", async () => {
    const source = '<p>Keep this</p>';
    const { container, onChange } = setup(source);
    await waitFor(() => expect(editorState.editor).not.toBeNull());
    act(() => editorState.editor!.commands.selectAll());
    fireEvent.paste(container.querySelector(".ProseMirror")!, { clipboardData: { getData: () => '' } });
    expect(onChange).not.toHaveBeenCalled();
    expect(container.querySelector(".ProseMirror")!.textContent).toBe(source);
  });

  it("edits HTML without auto-linkifying URLs or interpreting Markdown", async () => {
    const source = '<img src="https://example.test/a_b.png"><p>_literal_ {{contact.first_name}}</p>';
    const { onChange } = setup(source);
    await waitFor(() => expect(editorState.editor).not.toBeNull());
    act(() => { editorState.editor!.commands.insertContentAt(editorState.editor!.state.doc.content.size - 1, { type: "text", text: " " }); });
    expect(onChange).toHaveBeenLastCalledWith(source + " ");
    expect(editorState.editor!.schema.marks.link).toBeUndefined();
    expect(editorState.editor!.schema.marks.italic).toBeUndefined();
  });

  it("pastes HTML source as text even when the clipboard also contains rich HTML", async () => {
    const { container, onChange } = setup("");
    await waitFor(() => expect(editorState.editor).not.toBeNull());
    const source = '<a href="https://example.test/a_b">{{contact.first_name}}</a>\n<img src="https://example.test/x.png">';
    fireEvent.paste(container.querySelector(".ProseMirror")!, { clipboardData: { getData: (type: string) => type === "text/plain" ? source : '<p><a href="https://example.test/a_b">rendered preview</a></p>' } });
    expect(onChange).toHaveBeenLastCalledWith(source);
    expect(container.querySelector(".ProseMirror")?.textContent).toContain('<a href="https://example.test/a_b">');
    expect(container.querySelector(".ProseMirror a")).toBeNull();
  });

  it("pastes a URL inside an HTML attribute without splitting or wrapping it", async () => {
    const { container, onChange } = setup('<img src="">');
    await waitFor(() => expect(editorState.editor).not.toBeNull());
    act(() => { editorState.editor!.commands.setTextSelection(11); });
    fireEvent.paste(container.querySelector(".ProseMirror")!, { clipboardData: { getData: () => 'https://example.test/a_b.png' } });
    expect(onChange).toHaveBeenLastCalledWith('<img src="https://example.test/a_b.png">');
  });

  it("retains link and formatting marks for Telegram messages", async () => {
    const message = '*Жирный* [Ссылка](https://example.test/page)';
    const { onChange } = setup(message, "message");
    await waitFor(() => expect(editorState.editor).not.toBeNull());
    act(() => { editorState.editor!.commands.insertContentAt(editorState.editor!.state.doc.content.size - 1, { type: "text", text: "!" }); });
    expect(onChange).toHaveBeenLastCalledWith('*Жирный* [Ссылка!](https://example.test/page)');
    expect(editorState.editor!.schema.marks.link).toBeDefined();
    expect(editorState.editor!.schema.marks.bold).toBeDefined();
  });
});
