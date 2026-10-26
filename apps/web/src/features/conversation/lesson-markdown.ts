import type { Element, ElementContent, Root, RootContent } from "hast";

export interface FollowUpContext {
  label: string;
  excerpt: string;
}

declare module "hast" {
  interface ElementData { followUp?: FollowUpContext }
}

type SectionKind = "question" | "approach" | "step" | "answer" | "detail";
interface Heading { title: string; kind: SectionKind; depth: number | null }

function textOf(node: RootContent | ElementContent): string {
  if (node.type === "text") return node.value;
  return node.type === "element" ? node.children.map(textOf).join("") : "";
}

function headingOf(node: RootContent): Heading | null {
  if (node.type !== "element") return null;
  const title = textOf(node).trim();
  const question = /^第\s*[\d一二三四五六七八九十百]+\s*题(?:\s|[：:、.．·（(]|$)/.test(title);
  const kind: SectionKind = question ? "question"
    : /^(?:解题思路|思路|分析|解题分析)(?:[：:]|$)/.test(title) ? "approach"
    : /^(?:步骤\s*[\d一二三四五六七八九十]+|第\s*[\d一二三四五六七八九十]+\s*步)(?:\s|[：:、.．（(]|$)/.test(title) ? "step"
    : /^(?:最终答案|答案|结论|关键结论|答)(?:[：:]|$)/.test(title) ? "answer" : "detail";
  if (/^h[1-6]$/.test(node.tagName)) return { title, kind, depth: Number(node.tagName[1]) };
  // 兼容旧回复中的独行加粗标题，普通段落和数字列表保持原样。
  const meaningful = node.children.filter((child) => child.type !== "text" || child.value.trim());
  if (node.tagName === "p" && meaningful.length === 1 && meaningful[0].type === "element"
    && meaningful[0].tagName === "strong" && kind !== "detail") return { title, kind, depth: null };
  return null;
}

function element(tagName: string, children: ElementContent[], properties: Element["properties"] = {}): Element {
  return { type: "element", tagName, properties, children };
}

// 只移动完整根节点；数学、代码、列表及引用链接始终属于同一份文档。
export function rehypeLesson({ id }: { id: string }) {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value);
    const result: RootContent[] = [];
    const questions: { id: string; title: string }[] = [];
    let group: Element | null = null;
    let section: Element | null = null;
    let currentQuestion = "";
    let currentHeading: Heading | null = null;
    let sectionNodes: RootContent[] = [];

    function finishSection() {
      if (!section || currentHeading?.kind !== "step") return;
      const located = sectionNodes.filter((node) => node.position);
      const first = located[0]?.position?.start.offset;
      const last = located.at(-1)?.position?.end.offset;
      if (first !== undefined && last !== undefined && located.length > 1) {
        section.data = { followUp: {
          label: [currentQuestion, currentHeading.title].filter(Boolean).join(" · ").slice(0, 120),
          excerpt: source.slice(first, last).slice(0, 800),
        } satisfies FollowUpContext };
      }
    }

    for (const node of tree.children) {
      const heading = headingOf(node);
      // 更深的普通子标题仍属于当前步骤，追问需携带其下的完整计算。
      if (heading && !(heading.kind === "detail" && currentHeading
        && (currentHeading.depth === null || (heading.depth !== null && heading.depth > currentHeading.depth)))) {
        finishSection();
        section = null;
        sectionNodes = [];
        currentHeading = heading;
        if (heading.kind === "question") {
          currentQuestion = heading.title;
          const questionId = `${id}-q-${node.position?.start.offset ?? questions.length}`;
          group = element("section", [], { className: ["lesson-question"], id: questionId });
          questions.push({ id: questionId, title: heading.title });
          result.push(group);
          group.children.push(node as Element);
          currentHeading = null;
          continue;
        }
        section = element("section", [], { className: ["lesson-section", `lesson-${heading.kind}`] });
        (group ? group.children : result).push(section);
      }
      if (section) {
        section.children.push(node as ElementContent);
        sectionNodes.push(node);
      } else {
        (group ? group.children : result).push(node as ElementContent);
      }
    }
    finishSection();
    if (questions.length > 1) {
      const links = questions.map((question) => element("a", [{ type: "text", value: question.title }], { href: `#${question.id}` }));
      result.unshift(element("nav", [
        element("span", [{ type: "text", value: `本次共 ${questions.length} 题` }]),
        ...links,
      ], { className: ["lesson-navigation"], ariaLabel: "解答题目导航" }));
    }
    tree.children = result;
  };
}
