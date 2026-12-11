import type { JSONContent } from "@tiptap/core";

export type TokenizedInputFormat = "message" | "html-source";

export function serializeTokenizedDoc(doc: JSONContent, format: TokenizedInputFormat = "message"): string {
  if (!doc.content) return "";

  const lines: string[] = [];

  for (const block of doc.content) {
    const align = block.attrs?.textAlign;
    const prefix = format === "message" && align && align !== "left" ? `[[align:${align}]]` : "";
    lines.push(prefix + serializeInline(block.content || [], format));
  }

  return lines.join("\n");
}

function serializeInline(nodes: JSONContent[], format: TokenizedInputFormat): string {
  return nodes
    .map((node) => {
      if (node.type === "hardBreak") return "\n";
      if (node.type === "token") {
        return node.attrs?.tokenString || "";
      }
      if (node.type === "text") {
        let text = node.text || "";
        // HTML source is literal text, even if an old editor transaction left marks.
        const marks = format === "html-source" ? [] : node.marks || [];
        for (const mark of marks) {
          if (mark.type === "code") text = "`" + text + "`";
          if (mark.type === "bold") text = "*" + text + "*";
          if (mark.type === "italic") text = "_" + text + "_";
          if (mark.type === "link") text = `[${text}](${mark.attrs?.href || ""})`;
        }
        return text;
      }
      return "";
    })
    .join("");
}

const ALIGN_PREFIX_RE = /^\[\[align:(left|center|right)\]\]/;

export function parseTokenizedDoc(value: string, format: TokenizedInputFormat = "message"): JSONContent {
  const lines = value.split("\n");
  const content = lines.map((line) => {
    const m = format === "message" ? line.match(ALIGN_PREFIX_RE) : null;
    const textAlign = m ? m[1] : null;
    const cleanLine = m ? line.slice(m[0].length) : line;
    return {
      type: "paragraph",
      attrs: textAlign ? { textAlign } : undefined,
      content: parseInline(cleanLine, format),
    };
  });

  return { type: "doc", content };
}

function parseInline(text: string, format: TokenizedInputFormat): JSONContent[] {
  if (!text) return [];

  const nodes: JSONContent[] = [];
  const parts = text.split(/(\{\{[^}]+\}\})/g);

  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("{{") && part.endsWith("}}")) {
      nodes.push({
        type: "token",
        attrs: { tokenString: part },
      });
    } else {
      const textNodes = format === "html-source" ? [{ type: "text", text: part }] : parseMarkdownText(part);
      nodes.push(...textNodes);
    }
  }

  return nodes;
}

function parseMarkdownText(text: string): JSONContent[] {
  if (!text) return [];

  const MD_RE = /`([^`]+)`|\[([^\]]+)\]\(((?:[^)\s])+)\)|\*([^*\s][^*]*[^*\s]|\S)\*|_([^_\s][^_]*[^_\s]|\S)_/g;

  const nodes: JSONContent[] = [];
  let lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = MD_RE.exec(text)) !== null) {
    if (m.index > lastIndex) {
      nodes.push({ type: "text", text: text.slice(lastIndex, m.index) });
    }

    if (m[1] !== undefined) {
      nodes.push({ type: "text", text: m[1], marks: [{ type: "code" }] });
    } else if (m[2] !== undefined && m[3] !== undefined) {
      nodes.push({ type: "text", text: m[2], marks: [{ type: "link", attrs: { href: m[3] } }] });
    } else if (m[4] !== undefined) {
      nodes.push({ type: "text", text: m[4], marks: [{ type: "bold" }] });
    } else if (m[5] !== undefined) {
      nodes.push({ type: "text", text: m[5], marks: [{ type: "italic" }] });
    }

    lastIndex = m.index + m[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push({ type: "text", text: text.slice(lastIndex) });
  }

  return nodes.length > 0 ? nodes : [{ type: "text", text }];
}

