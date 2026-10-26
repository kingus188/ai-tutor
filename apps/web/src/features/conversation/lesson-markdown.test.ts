import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../../shared/ui/Markdown";
import { availableQuestionLength, composeFollowUp } from "./follow-up";
import { rehypeLesson, type FollowUpContext } from "./lesson-markdown";

function render(text: string) {
  const contexts: FollowUpContext[] = [];
  const html = renderToStaticMarkup(createElement(Markdown, {
    text, rehypePlugins: [[rehypeLesson, { id: "reply-1" }]],
    components: { section: ({ node, children, ...props }) => {
      if (node?.data?.followUp) contexts.push(node.data.followUp);
      return createElement("section", props, children);
    } },
  }));
  return { html, contexts };
}

test("groups explicit questions and steps, keeping their original text and question context", () => {
  const { html, contexts } = render("说明。\n\n### 第 1 题\n\n#### 解题思路\n\n先求边长。\n\n#### 步骤 1：求面积\n\n结果为 $a^2$。\n\n#### 最终答案\n\n$a^2$\n\n### 第2题\n\n**第一步：代入**\n\n代入 $a=2$。");
  assert.match(html, /说明。/);
  assert.equal((html.match(/class="lesson-question"/g) ?? []).length, 2);
  assert.match(html, /aria-label="解答题目导航"/);
  assert.match(html, /lesson-approach/);
  assert.match(html, /lesson-answer/);
  assert.equal(contexts.length, 2);
  assert.match(contexts[0].label, /第 1 题 · 步骤 1/);
  assert.match(contexts[1].label, /第2题 · 第一步/);
  assert.doesNotMatch(contexts[0].excerpt, /最终答案|第2题/);
});

test("preserves plain replies, ordinary numbered headings and numbered lists", () => {
  const source = "普通段落。\n\n### 2. 求 $S_2$\n\n1. 求边长。\n2. 求面积。";
  const { html, contexts } = render(source);
  assert.match(html, /<h3>2\. 求/);
  assert.match(html, /<ol>/);
  assert.doesNotMatch(html, /lesson-navigation|lesson-step|lesson-question/);
  assert.equal(contexts.length, 0);
  assert.equal(render("没有标题的旧对话。").html, "<p>没有标题的旧对话。</p>");
});

test("keeps math, code and reference links in a single Markdown tree", () => {
  const source = "### 第1题\n\n#### 步骤1：计算\n\n参见[公式][ref]：\\[S_1=(2b-a)^2\\]\n\n```md\n### 第99题\n步骤9\n```\n\n#### 答案\n\n\\(S_1\\)\n\n[ref]: https://example.com/math";
  const { html, contexts } = render(source);
  const normal = renderToStaticMarkup(createElement(Markdown, { text: source }));
  assert.equal((html.match(/class="katex"/g) ?? []).length, (normal.match(/class="katex"/g) ?? []).length);
  assert.match(html, /href="https:\/\/example.com\/math"/);
  assert.match(html, /<code class="language-md">### 第99题/);
  assert.equal((html.match(/class="lesson-question"/g) ?? []).length, 1);
  assert.equal(contexts.length, 1);
});

test("keeps deeper calculation headings inside the step reference", () => {
  for (const heading of ["#### 步骤1：代入", "**步骤1：代入**"]) {
    for (const introduction of ["", "先整理已知条件。\n\n"]) {
      const { html, contexts } = render(`### 第1题\n\n${heading}\n\n${introduction}##### 化简过程\n\n解得 $x=2$。\n\n#### 答案\n\nx=2`);
      assert.equal(contexts.length, 1);
      assert.match(contexts[0].excerpt, /##### 化简过程/);
      assert.match(contexts[0].excerpt, /解得 \$x=2\$/);
      assert.doesNotMatch(contexts[0].excerpt, /#### 答案/);
      assert.match(html, /class="lesson-section lesson-step">[\s\S]*<h5>化简过程<\/h5>[\s\S]*?<\/section>/);
    }
  }
});

test("streamed prefixes preserve rendered content and stable question anchors", () => {
  const source = "### 第1题\n\n#### 步骤1：计算\n\n由 $a=2$，得 \\[S=a^2\\]。";
  const visibleText = (html: string) => html.replace(/<[^>]*>/g, "");
  for (let end = 1; end <= source.length; end++) {
    const prefix = source.slice(0, end);
    const normal = renderToStaticMarkup(createElement(Markdown, { text: prefix }));
    assert.equal(visibleText(render(prefix).html), visibleText(normal), `prefix ${end}`);
  }
  assert.match(render(source).html, /id="reply-1-q-0"/);
  assert.equal(render(source).html, render(source).html);
});

test("follow-up messages reserve space for the reference without truncating the student's draft", () => {
  const context = { label: "第1题 · 步骤1", excerpt: "已知边长为 a。" };
  const limit = availableQuestionLength(context);
  assert.equal(composeFollowUp("问".repeat(limit), context).length, 2000);
  assert.equal(composeFollowUp("问".repeat(limit + 1), context).length, 2001);
  assert.match(composeFollowUp("", context), /请再解释/);
  assert.equal(composeFollowUp(" 原始问题 "), "原始问题");
});
