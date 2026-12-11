import { describe, expect, it } from "vitest";
import { parseTokenizedDoc, serializeTokenizedDoc } from "./tokenizedInputFormat";
import { contactMarkdownToTelegramHtml } from "../../../supabase/functions/telegram-admin-chat/messageFormat";

describe("literal email HTML source", () => {
  it("round-trips links, CSS punctuation, whitespace and tokens without Markdown conversion", () => {
    const source = '<!doctype html>\n<style>.a_b { font-family: *; }</style>\n  <a href="https://example.test/a_b?q=1&amp;x=2">{{contact.first_name}}</a>\n<img src=\'https://example.test/image_file.png\' srcset="https://example.test/a.png 1x, https://example.test/b.png 2x">\n<p>[literal](https://example.test/x) _literal_ `literal`</p>\n';
    const doc = parseTokenizedDoc(source, "html-source");
    expect(serializeTokenizedDoc(doc, "html-source")).toBe(source);
    expect(doc.content?.flatMap(block => block.content ?? []).find(node => node.type === "token")?.attrs?.tokenString).toBe("{{contact.first_name}}");
    expect(doc.content?.flatMap(block => block.content ?? []).some(node => node.marks?.length)).toBe(false);
  });

  it("never serializes stale link or formatting marks into HTML attributes", () => {
    const doc = { type: "doc", content: [{ type: "paragraph", attrs: { textAlign: "center" }, content: [
      { type: "text", text: '<img src="' },
      { type: "text", text: 'https://example.test/a_b.png', marks: [{ type: "link", attrs: { href: "https://example.test/a_b.png" } }, { type: "italic" }] },
      { type: "text", text: '">' },
    ] }] };
    expect(serializeTokenizedDoc(doc, "html-source")).toBe('<img src="https://example.test/a_b.png">');
  });

  it("keeps Telegram Markdown and alignment behavior in the default message format", () => {
    const message = '*Жирный* _Курсив_ `Код` [Ссылка](https://example.test/page)\n{{contact.first_name}}';
    const result = serializeTokenizedDoc(parseTokenizedDoc(message));
    expect(result).toBe(message);
    expect(contactMarkdownToTelegramHtml(result)).toBe('<b>Жирный</b> <i>Курсив</i> <code>Код</code> <a href="https://example.test/page">Ссылка</a>\n{{contact.first_name}}');
    const aligned = '[[align:center]]Текст';
    expect(serializeTokenizedDoc(parseTokenizedDoc(aligned))).toBe(aligned);
  });
});
