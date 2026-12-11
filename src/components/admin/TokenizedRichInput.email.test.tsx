import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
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
