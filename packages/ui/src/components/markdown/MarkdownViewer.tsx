// UI Enhancement Pack v0 — lightweight markdown viewer (no deps).
//
// Per the audit: no markdown libraries are installed in the UI
// package. This component implements a small parser that handles the
// cases operators hit when reading canon docs:
//   - YAML frontmatter (rendered as a metadata header above the body)
//   - Headings (# / ## / ### / ####)
//   - Lists (- / * / nested by 2-space indent)
//   - Numbered lists (1. / 2. / ...)
//   - Code blocks (``` with language tag → SyntaxHighlight component)
//   - Inline code (`...`)
//   - Bold (**...**) / italic (*...*) — light support
//   - Links ([text](url)) and images (![alt](url))
//   - Tables (| col | col |)
//   - Mermaid code blocks → "[render mermaid]" placeholder per PRD
//     item 2 carve-out (no mermaid lib bundled at v0 — named v0+1
//     trigger applies if dogfood reports the click-to-render flow is
//     friction)
//
// Image src resolution: absolute URLs and `data:` URIs pass through;
// relative paths are resolved against the optional `assetBasePath`
// prop so the daemon's /api/files/asset endpoint or the slice's
// /api/slices/<name>/proof-asset/ endpoint can serve them.

import { useMemo, useState } from "react";
import { SyntaxHighlight } from "./SyntaxHighlight.js";
import { extractKind, isFencedBlockLanguage } from "./storytelling-primitives.js";
import { FencedBlockRenderer } from "./blocks.js";
import { KindFrame } from "./kind-frame.js";

export interface MarkdownViewerProps {
  content: string;
  /** Used to resolve relative image src + link href. Optional. */
  assetBasePath?: string | undefined;
  /** Hide the YAML frontmatter metadata header (default false). */
  hideFrontmatter?: boolean;
  /** Operator Surface Reconciliation v0 item 4: hide the raw/rendered
   *  toggle for callers (e.g., the steering Priority Stack panel) where
   *  the toggle would visually compete with the surrounding shell. */
  hideRawToggle?: boolean;
}

export function MarkdownViewer({ content, assetBasePath, hideFrontmatter = false, hideRawToggle = false }: MarkdownViewerProps): JSX.Element {
  const parsed = useMemo(() => parseMarkdown(content), [content]);
  // Operator Surface Reconciliation v0 item 4: per-instance toggle
  // between rendered (default) and raw (monospace pre-rendered text +
  // visible Markdown source). Frontmatter metadata header still
  // renders in raw mode unless hideFrontmatter is set.
  const [mode, setMode] = useState<"rendered" | "raw">("rendered");
  return (
    <article data-testid="markdown-viewer" data-mode={mode} className="prose-tactical max-w-none">
      {!hideRawToggle && (
        <div data-testid="markdown-viewer-mode-toggle" className="mb-2 flex items-center gap-1">
          <button
            type="button"
            data-testid="markdown-viewer-mode-rendered"
            data-active={mode === "rendered"}
            onClick={() => setMode("rendered")}
            className={`border px-2 py-0.5 font-mono text-[9px] uppercase tracking-[0.10em] ${
              mode === "rendered"
                ? "border-on-surface bg-inverse-surface text-background"
                : "border-outline-variant text-on-surface hover:bg-surface-low"
            }`}
          >
            rendered
          </button>
          <button
            type="button"
            data-testid="markdown-viewer-mode-raw"
            data-active={mode === "raw"}
            onClick={() => setMode("raw")}
            className={`border px-2 py-0.5 font-mono text-[9px] uppercase tracking-[0.10em] ${
              mode === "raw"
                ? "border-on-surface bg-inverse-surface text-background"
                : "border-outline-variant text-on-surface hover:bg-surface-low"
            }`}
          >
            raw
          </button>
        </div>
      )}
      {!hideFrontmatter && parsed.frontmatter && (
        <FrontmatterHeader frontmatter={parsed.frontmatter} />
      )}
      {mode === "raw" ? (
        <pre data-testid="markdown-viewer-raw" className="overflow-x-auto whitespace-pre-wrap break-words bg-background p-3 font-mono text-[10px] text-on-surface">
          {content}
        </pre>
      ) : (
        <RenderedBody parsed={parsed} assetBasePath={assetBasePath} />
      )}
    </article>
  );
}

/** 0.3.1 slice 06 — kind-aware rendered body. When the frontmatter
 *  declares a known `kind:`, the body is wrapped in a KindFrame so
 *  the viewer presents a header chrome + optional TL;DR slate + the
 *  rest of the body. Unknown kind or missing frontmatter falls
 *  through to the plain block flow — the same rendering that's been
 *  in place since UI Enhancement Pack v0. Fenced-block grammars
 *  (timeline / stats / risk-table / compare / slate) are intercepted
 *  inside BlockRenderer regardless of whether a kind is set so the
 *  primitives are usable from any markdown surface. */
function RenderedBody({ parsed, assetBasePath }: { parsed: ParsedDocument; assetBasePath?: string | undefined }) {
  const kind = extractKind(parsed.frontmatter);
  const body = (
    <div className="space-y-3" data-testid="markdown-viewer-rendered">
      {parsed.blocks.map((block, idx) => (
        <BlockRenderer key={idx} block={block} assetBasePath={assetBasePath} />
      ))}
    </div>
  );
  if (kind && parsed.frontmatter) {
    return <KindFrame kind={kind} frontmatter={parsed.frontmatter}>{body}</KindFrame>;
  }
  return body;
}

interface ParsedDocument {
  frontmatter: Record<string, string> | null;
  blocks: Block[];
}

type Block =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "paragraph"; text: string }
  | { type: "code"; language: string | null; text: string; isMermaid: boolean }
  | { type: "list"; ordered: boolean; items: { depth: number; text: string; ordinal: number | null }[] }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "blank" };

// One grammar owns list-item recognition and capture. Requiring authored text
// keeps a bare marker out of the list branch, so it advances once through the
// ordinary paragraph path and remains visible instead of looping or vanishing.
const LIST_ITEM_LINE = /^(\s*)(?:([-*])|(\d+)\.)\s+(.+)$/;

function parseMarkdown(content: string): ParsedDocument {
  const { frontmatter, body } = stripFrontmatter(content);
  const lines = body.split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line === undefined) break;

    // Fenced code block. Language matcher accepts hyphens so 0.3.1
    // slice 06 fenced-block grammars like `risk-table` parse cleanly.
    const fence = /^```([\w-]*)\s*$/.exec(line);
    if (fence) {
      const language = fence[1] || null;
      const isMermaid = language?.toLowerCase() === "mermaid";
      const start = i + 1;
      let end = start;
      while (end < lines.length) {
        const endLine = lines[end];
        if (endLine === undefined || (/^```\s*$/.exec(endLine))) break;
        end++;
      }
      const text = lines.slice(start, end).join("\n");
      blocks.push({ type: "code", language, text, isMermaid });
      i = end + 1;
      continue;
    }

    // Heading.
    const heading = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const hashes = heading[1];
      const text = heading[2];
      if (hashes === undefined || text === undefined) {
        throw new Error("Expected heading capture groups");
      }
      const level: 1 | 2 | 3 | 4 = hashes.length === 1 ? 1 : hashes.length === 2 ? 2 : hashes.length === 3 ? 3 : 4;
      blocks.push({ type: "heading", level, text });
      i++;
      continue;
    }

    // List (bulleted or ordered).
    const firstListItem = LIST_ITEM_LINE.exec(line);
    if (firstListItem) {
      const items: { depth: number; text: string; ordinal: number | null }[] = [];
      const ordered = firstListItem[3] !== undefined;
      while (i < lines.length) {
        const currentLine = lines[i];
        if (currentLine === undefined) break;
        const m = LIST_ITEM_LINE.exec(currentLine);
        if (!m) break;
        const indentCapture = m[1];
        const itemText = m[4];
        if (indentCapture === undefined || itemText === undefined) {
          throw new Error("Expected list item capture groups");
        }
        const indent = indentCapture.length;
        const parts = [itemText.trim()];
        const ordinal = m[3] === undefined ? null : Number(m[3]);
        i++;
        // A nonblank, non-item line belongs to this item only when it is
        // strictly deeper than the authored marker. Joined display text uses
        // one space, retaining containment without inventing another item.
        while (i < lines.length) {
          const continuation = lines[i];
          if (continuation === undefined) break;
          if (continuation.trim() === "" || LIST_ITEM_LINE.test(continuation)) break;
          const continuationIndent = continuation.length - continuation.trimStart().length;
          if (continuationIndent <= indent) break;
          parts.push(continuation.trim());
          i++;
        }
        items.push({
          depth: Math.floor(indent / 2),
          text: parts.join(" "),
          ordinal,
        });
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    // Table (header + separator + body rows).
    const separatorLine = lines[i + 1];
    if ((/^\s*\|.*\|\s*$/.exec(line)) && separatorLine !== undefined && (/^\s*\|[\s\-:|]+\|\s*$/.exec(separatorLine))) {
      const headers = parseTableRow(line);
      i += 2; // skip header + separator
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i];
        if (rowLine === undefined || !(/^\s*\|.*\|\s*$/.exec(rowLine))) break;
        rows.push(parseTableRow(rowLine));
        i++;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Blank line.
    if (line.trim() === "") {
      blocks.push({ type: "blank" });
      i++;
      continue;
    }

    // Paragraph (collect consecutive non-blank, non-special lines).
    const paragraph: string[] = [line];
    i++;
    while (i < lines.length) {
      const next = lines[i];
      if (next === undefined || next.trim() === "") break;
      if ((/^```/.exec(next)) || (/^#{1,4}\s/.exec(next)) || LIST_ITEM_LINE.test(next) || (/^\s*\|.*\|\s*$/.exec(next))) break;
      paragraph.push(next);
      i++;
    }
    blocks.push({ type: "paragraph", text: paragraph.join(" ") });
  }
  return { frontmatter, blocks };
}

function stripFrontmatter(content: string): { frontmatter: Record<string, string> | null; body: string } {
  if (!content.startsWith("---\n") && !content.startsWith("---\r\n")) {
    return { frontmatter: null, body: content };
  }
  const rest = content.slice(content.indexOf("\n") + 1);
  const endMatch = /(^|\n)---(\n|$)/.exec(rest);
  if (!endMatch || endMatch.index === undefined) return { frontmatter: null, body: content };
  const fmText = rest.slice(0, endMatch.index);
  const body = rest.slice(endMatch.index + endMatch[0].length);
  const frontmatter: Record<string, string> = {};
  for (const line of fmText.split("\n")) {
    const m = /^([\w.-]+):\s*(.+?)\s*$/.exec(line);
    if (m) {
      const key = m[1];
      const rawValue = m[2];
      if (key === undefined || rawValue === undefined) {
        throw new Error("Expected frontmatter key/value capture groups");
      }
      let v = rawValue;
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      frontmatter[key] = v;
    }
  }
  return { frontmatter, body };
}

function parseTableRow(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
}

function FrontmatterHeader({ frontmatter }: { frontmatter: Record<string, string> }) {
  const entries = Object.entries(frontmatter);
  if (entries.length === 0) return null;
  return (
    <section
      data-testid="markdown-frontmatter"
      className="mb-4 border border-outline-variant bg-background p-3"
    >
      <div className="mb-2 font-mono text-[8px] uppercase tracking-[0.18em] text-on-surface-variant">
        Frontmatter
      </div>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
        {entries.map(([k, v]) => (
          <Fragment key={k}>
            <dt className="font-mono text-[10px] font-bold text-on-surface">{k}</dt>
            <dd className="font-mono text-[10px] text-on-surface break-all">{v}</dd>
          </Fragment>
        ))}
      </dl>
    </section>
  );
}

function BlockRenderer({ block, assetBasePath }: { block: Block; assetBasePath?: string | undefined }) {
  if (block.type === "blank") return null;
  if (block.type === "heading") {
    const sizes = { 1: "text-lg font-bold", 2: "text-base font-bold", 3: "text-sm font-bold", 4: "text-xs font-bold" } as const;
    // workspaces-o9o.171: a document is always shown inside a page that has its own h1 title, so its headings sit one level
    // below it (# renders as h2). The size and the test id still follow the source level, so nothing looks different.
    const Tag = (`h${String(block.level + 1)}` as "h2" | "h3" | "h4" | "h5");
    return <Tag data-testid={`md-heading-${String(block.level)}`} className={`${sizes[block.level]} mt-4 text-on-surface`}>{renderInline(block.text, assetBasePath)}</Tag>;
  }
  if (block.type === "paragraph") {
    return <p data-testid="md-paragraph" className="text-[12px] leading-relaxed text-on-surface">{renderInline(block.text, assetBasePath)}</p>;
  }
  if (block.type === "code") {
    // 0.3.1 slice 06 — intercept fenced-block grammars before the
    // generic SyntaxHighlight fallback. Unknown languages fall
    // through to SyntaxHighlight, preserving the original behavior.
    if (isFencedBlockLanguage(block.language)) {
      return <FencedBlockRenderer language={block.language} text={block.text} />;
    }
    if (block.isMermaid) {
      return (
        <div data-testid="md-mermaid-placeholder" className="border border-amber-300 bg-amber-50 p-3">
          <div className="mb-2 font-mono text-[8px] uppercase tracking-[0.18em] text-amber-700">
            mermaid diagram (v0+1 trigger: render-on-click flow)
          </div>
          <pre className="overflow-x-auto bg-stone-900 p-2 font-mono text-[10px] text-stone-100">
            <code>{block.text}</code>
          </pre>
          <button
            type="button"
            data-testid="md-mermaid-render-btn"
            disabled
            title="Mermaid rendering not bundled at v0 (named v0+1 trigger). Inspect the source above."
            className="mt-2 cursor-not-allowed border border-amber-400 bg-amber-100 px-2 py-1 font-mono text-[9px] uppercase tracking-[0.10em] text-amber-800"
          >
            [render mermaid] (v0+1)
          </button>
        </div>
      );
    }
    return <SyntaxHighlight code={block.text} language={block.language} />;
  }
  if (block.type === "list") {
    const ListTag = block.ordered ? "ol" : "ul";
    return (
      <ListTag data-testid={`md-list-${block.ordered ? "ol" : "ul"}`} className={`${block.ordered ? "list-decimal" : "list-disc"} ml-5 space-y-1 text-[12px] text-on-surface`}>
        {block.items.map((item, idx) => (
          <li
            key={idx}
            value={block.ordered && item.ordinal !== null ? item.ordinal : undefined}
            style={{ marginLeft: `${String(item.depth * 1)}rem` }}
          >
            {renderInline(item.text, assetBasePath)}
          </li>
        ))}
      </ListTag>
    );
  }
  if (block.type === "table") {
    return (
      <div data-testid="md-table-wrapper" className="overflow-x-auto">
        <table className="w-full border-collapse border border-outline-variant text-[10px]">
          <thead className="bg-surface-low">
            <tr>{block.headers.map((h, i) => <th key={i} className="border border-outline-variant px-2 py-1 text-left font-bold text-on-surface">{renderInline(h, assetBasePath)}</th>)}</tr>
          </thead>
          <tbody>
            {block.rows.map((row, ri) => (
              <tr key={ri} className={ri % 2 === 0 ? "bg-surface-lowest" : "bg-background"}>
                {row.map((cell, ci) => <td key={ci} className="border border-outline-variant px-2 py-1 text-on-surface">{renderInline(cell, assetBasePath)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return null;
}

// Light inline parser: handles `code`, **bold**, *italic*, [text](url), ![alt](url).
function renderInline(text: string, assetBasePath?: string): React.ReactNode {
  const nodes: React.ReactNode[] = [];
  let i = 0;
  let key = 0;
  const flushPlain = (start: number, end: number) => {
    if (end > start) nodes.push(text.slice(start, end));
  };
  let plainStart = 0;
  while (i < text.length) {
    const remaining = text.slice(i);
    // Image: ![alt](src)
    const imgMatch = /^!\[([^\]]*)\]\(([^)]+)\)/.exec(remaining);
    if (imgMatch) {
      const rawSrc = imgMatch[2];
      if (rawSrc === undefined) {
        throw new Error("Expected image src capture group");
      }
      flushPlain(plainStart, i);
      const src = resolveAssetUrl(rawSrc, assetBasePath);
      nodes.push(
        <img
          key={key++}
          data-testid="md-inline-image"
          src={src}
          alt={imgMatch[1] ?? ""}
          loading="lazy"
          className="my-2 inline-block max-w-full border border-outline-variant"
        />,
      );
      i += imgMatch[0].length;
      plainStart = i;
      continue;
    }
    // Link: [text](href)
    const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)/.exec(remaining);
    if (linkMatch) {
      flushPlain(plainStart, i);
      nodes.push(
        <a
          key={key++}
          data-testid="md-inline-link"
          href={linkMatch[2]}
          target="_blank"
          rel="noopener noreferrer"
          className="text-blue-700 underline hover:text-blue-900"
        >
          {linkMatch[1]}
        </a>,
      );
      i += linkMatch[0].length;
      plainStart = i;
      continue;
    }
    // Inline code: `...`
    if (remaining.startsWith("`")) {
      const close = remaining.indexOf("`", 1);
      if (close !== -1) {
        flushPlain(plainStart, i);
        nodes.push(
          <code
            key={key++}
            data-testid="md-inline-code"
            className="bg-surface-low px-1 font-mono text-[10px] text-on-surface"
          >
            {remaining.slice(1, close)}
          </code>,
        );
        i += close + 1;
        plainStart = i;
        continue;
      }
    }
    // Bold: **...**
    if (remaining.startsWith("**")) {
      const close = remaining.indexOf("**", 2);
      if (close !== -1) {
        flushPlain(plainStart, i);
        nodes.push(<strong key={key++} className="font-bold">{remaining.slice(2, close)}</strong>);
        i += close + 2;
        plainStart = i;
        continue;
      }
    }
    // Italic: *...*
    if (remaining.startsWith("*") && !remaining.startsWith("**")) {
      const close = remaining.indexOf("*", 1);
      if (close !== -1 && close > 1) {
        flushPlain(plainStart, i);
        nodes.push(<em key={key++} className="italic">{remaining.slice(1, close)}</em>);
        i += close + 1;
        plainStart = i;
        continue;
      }
    }
    i++;
  }
  flushPlain(plainStart, text.length);
  return nodes;
}

function resolveAssetUrl(src: string, assetBasePath?: string): string {
  if (!src) return src;
  if (src.startsWith("http://") || src.startsWith("https://") || src.startsWith("data:") || src.startsWith("/")) return src;
  if (!assetBasePath) return src;
  // Treat assetBasePath as a URL prefix; combine carefully so we don't
  // double-slash or strip the path's relative segment.
  const sep = assetBasePath.endsWith("/") ? "" : "/";
  return `${assetBasePath}${sep}${src}`;
}

// Minimal Fragment-equivalent without importing react/jsx-runtime
// directly — react-19 supplies Fragment via the named export.
import { Fragment } from "react";
import type { JSX } from "react";
