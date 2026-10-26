import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { Markdown } from "./Markdown";

function render(text: string) {
  return renderToStaticMarkup(createElement(Markdown, { text }));
}

function formulaCount(html: string) {
  return (html.match(/class="katex"/g) ?? []).length;
}

test("uses the same KaTeX version for rendering and styles", () => {
  const require = createRequire(import.meta.url);
  const rendererRequire = createRequire(require.resolve("rehype-katex"));
  assert.equal(require("katex/package.json").version, rendererRequire("katex/package.json").version);
});

test("renders the screenshot's inline and boxed display formulas", () => {
  const html = render(String.raw`### 2. 求 \(S_2\)

另一个阴影小正方形的边长，是大正方形边长与小正方形边长之差，即
\[a-b.\]
所以
\[\boxed{S_2=(a-b)^2}.\]

### 3. 求 \(S_3\)

图②中，阴影长方形的长是 \(b\)，宽是两个小正方形在竖直方向上的重叠长度：
\[b+b-a=2b-a.\]
所以
\[\boxed{S_3=b(2b-a)}.\]
因此，第（1）问为
\[\boxed{S_1=(2b-a)^2,\quad S_2=(a-b)^2,\quad S_3=b(2b-a)}.\]`);
  assert.equal(formulaCount(html), 8);
  assert.equal((html.match(/class="katex-display"/g) ?? []).length, 5);
  assert.match(html, /<menclose notation="box">/);
  assert.doesNotMatch(html, /katex-error/);
});

test("keeps existing dollar-delimited formulas working", () => {
  assert.equal(formulaCount(render("行内 $x^2$\n\n$$\n\\frac{1}{2}\n$$")), 2);
});

test("preserves inline code and fenced code containing LaTeX delimiters", () => {
  const html = render(String.raw`代码：\`\(x\)\`，公式：\(y\)。`.replace(/\\`/g, "`") +
    "\n\n```latex\n\\[x^2\\]\n```\n\n~~~latex\n\\(a-b\\)\n~~~");
  assert.equal(formulaCount(html), 1);
  assert.match(html, /<code>\\\(x\\\)<\/code>/);
  assert.match(html, /<code class="language-latex">\\\[x\^2\\\]/);
  assert.match(html, /<code class="language-latex">\\\(a-b\\\)/);
});

test("preserves unclosed fenced code while an answer is streaming", () => {
  const html = render("```latex\n\\[x^2\\]");
  assert.equal(formulaCount(html), 0);
  assert.match(html, /<code class="language-latex">/);
});

test("renders a formula when the final streamed delimiter arrives", () => {
  const prefix = String.raw`所以 \[\boxed{S_2=(a-b)^2}`;
  assert.equal(formulaCount(render(prefix)), 0);
  assert.equal(formulaCount(render(prefix + String.raw`\]`)), 1);
});

test("preserves literal escaped delimiters and ordinary brackets", () => {
  const html = render(String.raw`普通 [a-b]、(b)；转义 \\[x^2\\]。`);
  assert.equal(formulaCount(html), 0);
  assert.match(html, /普通 \[a-b\]、\(b\)/);
});

test("preserves indented code and longer backtick fences", () => {
  const html = render("    \\(code\\)\n\n````latex\n```\n\\[code\\]\n````\n\n\\(x\\)");
  assert.equal(formulaCount(html), 1);
  assert.match(html, /<code>\\\(code\\\)/);
});
