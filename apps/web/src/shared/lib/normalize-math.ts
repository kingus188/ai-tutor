function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  while (index > 0 && text[--index] === "\\") slashes++;
  return slashes % 2 === 1;
}

function findClosingMarker(text: string, marker: string, start: number): number {
  let index = text.indexOf(marker, start);
  while (index !== -1) {
    const character = marker[0];
    const exactRun = character !== "`" && character !== "$" ||
      text[index - 1] !== character && text[index + marker.length] !== character;
    // Backslashes inside a Markdown code span do not escape its closing backticks.
    if (exactRun && (character === "`" || !isEscaped(text, index))) return index;
    index = text.indexOf(marker, index + marker.length);
  }
  return -1;
}

// remark-math accepts dollar delimiters. Normalize the other common LaTeX
// delimiters before Markdown consumes their backslashes, preserving code/math.
export function normalizeMathDelimiters(text: string): string {
  const tokens = /^ {0,3}(?<fence>`{3,}|~{3,})[^\r\n]*(?:\r?\n|$)|(?<indented>^(?: {4}|\t)[^\r\n]*(?:\r?\n|$))|(?<code>`+)|(?<dollar>\${1,2})|\\\\|\\(?<math>\[|\()/gm;
  let result = "";
  let cursor = 0;
  let token: RegExpExecArray | null;

  while ((token = tokens.exec(text))) {
    const { fence, code, dollar, math } = token.groups!;
    if (!fence && isEscaped(text, token.index)) continue;
    let end = tokens.lastIndex;
    let replacement = token[0];

    if (fence) {
      const closingFence = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*(?:\\r?\\n|$)`, "gm");
      closingFence.lastIndex = end;
      const closing = closingFence.exec(text);
      end = closing ? closing.index + closing[0].length : text.length;
      replacement = text.slice(token.index, end);
    } else if (code || dollar) {
      const marker = code || dollar;
      const closing = findClosingMarker(text, marker, end);
      if (closing !== -1) {
        end = closing + marker.length;
        replacement = text.slice(token.index, end);
      }
    } else if (math) {
      const closing = findClosingMarker(text, math === "[" ? "\\]" : "\\)", end);
      if (closing !== -1) {
        const formula = text.slice(end, closing).trim();
        end = closing + 2;
        replacement = formula
          ? math === "[" ? `\n$$\n${formula}\n$$\n` : `$${formula}$`
          : text.slice(token.index, end);
      }
    }

    result += text.slice(cursor, token.index) + replacement;
    cursor = end;
    tokens.lastIndex = end;
  }

  return result + text.slice(cursor);
}
