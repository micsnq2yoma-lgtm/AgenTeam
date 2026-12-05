import { render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import Markdown from "./Markdown";

const markdownStyles = readFileSync(
  resolve(process.cwd(), "src/renderer/components/Markdown.css"),
  "utf8",
);
const codeBlockSource = readFileSync(
  resolve(process.cwd(), "src/renderer/components/markdown/CodeBlock.tsx"),
  "utf8",
);

describe("Markdown typography contract", () => {
  it("contributes content widths for short IDs, line breaks and long Chinese cells", () => {
    const { container } = render(<Markdown raw>{"| 编号 | 成员 | 描述 |\n| --- | --- | --- |\n| 01 | 张明<br>产品经理 | 完成需求分析并整理用户反馈和功能优先级 |"}</Markdown>);
    const cells = container.querySelectorAll("tbody td");
    expect([...cells].map(cell => cell.getAttribute("data-table-sizing"))).toEqual([
      "01", "张明\n产品经理", "完成需求分析并整理用户反馈和功能优先级",
    ]);
    expect(cells[0].textContent).toBe("01");
    expect(cells[1].querySelectorAll("br")).toHaveLength(1);
  });
  it("uses one default rhythm for normal chat and document rendering", () => {
    const { container } = render(
      <Markdown raw>
        {[
          "# Release notes",
          "",
          "A paragraph with **important context**.",
          "",
          "- First item",
          "- Second item",
          "  - Nested item",
          "",
          "> Quoted guidance",
          "",
          "| Name | State |",
          "| --- | --- |",
          "| Renderer | Ready |",
        ].join("\n")}
      </Markdown>,
    );

    const root = container.querySelector(".markdown-content");
    expect(root).toBeInTheDocument();
    expect(root).toHaveClass("min-w-0", "max-w-full");
    expect(root).not.toHaveClass("markdown-content--compact");
    expect(root?.querySelector("h1")).toHaveClass(
      "markdown-heading",
      "markdown-h1",
    );
    expect(root?.querySelector("p")).toHaveClass("markdown-paragraph");
    expect(root?.querySelector("strong")).toHaveClass("markdown-strong");
    expect(root?.querySelector("ul")).toHaveClass(
      "markdown-list",
      "markdown-list-unordered",
    );
    expect(root?.querySelector("li")).toHaveClass("markdown-list-item");
    expect(root?.querySelector("blockquote")).toHaveClass(
      "markdown-blockquote",
    );
    expect(root?.querySelector("table")?.closest(".markdown-table")).toHaveClass(
      "markdown-table",
      "max-w-full",
    );
  });

  it("keeps wide code content inside the host width", () => {
    expect(codeBlockSource).toContain(
      "w-full min-w-0 max-w-full overflow-hidden",
    );
    expect(codeBlockSource).toContain('className="overflow-x-auto"');
  });

  it("makes compact a whole-system density variant", () => {
    const { container } = render(
      <Markdown compact raw>
        {"## Compact heading\n\nCompact paragraph.\n\n1. First\n2. Second"}
      </Markdown>,
    );

    expect(container.querySelector(".markdown-content")).toHaveClass(
      "markdown-content--compact",
    );
    expect(markdownStyles).toMatch(
      /\.markdown-content--compact\s*\{[\s\S]*?--markdown-font-size:\s*var\(--text-sm\)/,
    );
    expect(markdownStyles).toMatch(
      /\.markdown-content--compact\s*\{[\s\S]*?--markdown-line-height:\s*1\.55/,
    );
    expect(markdownStyles).toMatch(
      /\.markdown-content--compact\s*\{[\s\S]*?--markdown-list-item-gap:\s*var\(--space-1\)/,
    );
    expect(markdownStyles).toMatch(
      /\.markdown-content--compact\s*\{[\s\S]*?--markdown-list-indent:\s*var\(--space-6\)/,
    );
  });

  it("pins the large reading rhythm", () => {
    expect(markdownStyles).toMatch(
      /\.markdown-content\s*\{[\s\S]*?--markdown-line-height:\s*1\.7/,
    );
    expect(markdownStyles).toMatch(
      /\.markdown-content\s*\{[\s\S]*?--markdown-paragraph-gap:\s*var\(--space-4\)/,
    );
    expect(markdownStyles).toMatch(
      /\.markdown-content\s*\{[\s\S]*?--markdown-list-block-gap:\s*var\(--space-2\)/,
    );
    expect(markdownStyles).toMatch(
      /\.markdown-content\s*\{[\s\S]*?--markdown-list-item-gap:\s*var\(--space-2\)/,
    );
    expect(markdownStyles).toMatch(
      /\.markdown-content\s*\{[\s\S]*?--markdown-loose-list-item-gap:\s*var\(--space-3\)/,
    );
    expect(markdownStyles).toMatch(
      /\.markdown-content\s*\{[\s\S]*?--markdown-after-list-gap:\s*var\(--space-5\)/,
    );
    expect(markdownStyles).toMatch(
      /\.markdown-content\s*\{[\s\S]*?--markdown-list-indent:\s*var\(--space-6\)/,
    );
    expect(markdownStyles).toMatch(
      /\.markdown-list\s*\{[\s\S]*?margin-inline-start:\s*var\(--markdown-list-indent\)/,
    );
    expect(markdownStyles).toMatch(
      /\.markdown-strong\s*\{[\s\S]*?font-weight:\s*var\(--font-weight-emphasis\)/,
    );
  });

  it("uses standard rhythm unless large is explicitly selected, without targeting compact or live editor roots", () => {
    expect(markdownStyles).toMatch(
      /html:not\(\[data-markdown-reading-size='large'\]\)\s*\.markdown-content:not\(\.markdown-content--compact\):not\(\.md-editor-host \*\)\s*\{[\s\S]*?--markdown-font-size:\s*var\(--text-sm\)/,
    );
    expect(markdownStyles).toMatch(/--markdown-line-height:\s*1\.6/);
    expect(markdownStyles).toMatch(/--markdown-flow-gap:\s*var\(--space-2-5\)/);
    expect(markdownStyles).toMatch(/--markdown-paragraph-gap:\s*var\(--space-3-5\)/);
    expect(markdownStyles).toMatch(/--markdown-list-item-gap:\s*var\(--space-1-5\)/);
    expect(markdownStyles).toMatch(/--markdown-heading-content-gap:\s*var\(--space-1-5\)/);
    expect(markdownStyles).toMatch(/--markdown-after-list-gap:\s*var\(--space-4\)/);
    expect(markdownStyles).toMatch(/\.markdown-h1\s*\{\s*margin-block-start:\s*var\(--space-6\);\s*font-size:\s*var\(--text-xl\)/);
    expect(markdownStyles).toMatch(/:is\(\.markdown-table-cell, \.markdown-table-header\)\s*\{\s*padding:\s*var\(--space-1-5\) var\(--space-2\);\s*font-size:\s*var\(--text-xs\)/);
  });

  it("keeps chat markdown tables aligned to the prose column width instead of breaking out horizontally", () => {
    expect(markdownStyles).toMatch(/\.markdown-table\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*100%;/);
    expect(markdownStyles).not.toMatch(
      /\.markdown-wide-surface\s+\.ai-message-content\s*>\s*\.markdown-content:not\(\.markdown-content--compact\)\s*>\s*\.markdown-table[\s\S]*?transform:\s*translateX\(-50%\)/,
    );
  });

  it("preserves GFM column alignment on both headers and cells", () => {
    const { container } = render(<Markdown raw>{"| Name | State | Value |\n| :--- | :---: | ---: |\n| OpenAI | Ready | 100 |"}</Markdown>);
    for (const tag of ["th", "td"]) {
      const cells = container.querySelectorAll(tag);
      expect(cells[0]).toHaveStyle({ textAlign: "left" });
      expect(cells[1]).toHaveStyle({ textAlign: "center" });
      expect(cells[2]).toHaveStyle({ textAlign: "right" });
    }
  });

  it("preserves sanitized footnote headings and safe content-extension semantics", () => {
    const { container } = render(<Markdown raw>{[
      "Text with a footnote[^one].", "", "[^one]: Readable footnote.", "",
      '<details open><summary>More information</summary><p><mark>Highlight</mark> <kbd>Ctrl</kbd></p></details>',
      '', '<mark style="position:fixed" onclick="alert(1)">Safe highlight</mark>',
    ].join("\n")}</Markdown>);
    const footnotes = container.querySelector("[data-footnotes]");
    const label = footnotes?.querySelector("h2");
    expect(label).toHaveClass("sr-only");
    expect(label?.id).toBe("user-content-footnote-label");
    expect(container.querySelector("[data-footnote-ref]")).toHaveAttribute("aria-describedby", label?.id);
    expect(container.querySelector("details")).toHaveAttribute("open");
    expect(container.querySelector("summary")).toHaveTextContent("More information");
    expect(container.querySelector("kbd")).toHaveTextContent("Ctrl");
    for (const mark of container.querySelectorAll("mark")) {
      expect(mark).not.toHaveAttribute("style");
      expect(mark).not.toHaveAttribute("onclick");
    }
  });

  it("preserves GFM task-list classes so checkboxes replace list markers", () => {
    const { container } = render(
      <Markdown raw>
        {"- [x] Typography reviewed\n- [ ] Visual QA pending"}
      </Markdown>,
    );

    const list = container.querySelector("ul");
    const items = container.querySelectorAll("li");
    expect(list).toHaveClass("markdown-list", "contains-task-list");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveClass("markdown-list-item", "task-list-item");
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(
      2,
    );
  });
});
