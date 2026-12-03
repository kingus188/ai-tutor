import { AppError } from "../../http/errors";

export const originalStreamMedia = /^application\/x-ndjson(?:\s*;|$)/i;
const manifestLimit = 8 * 1024 * 1024;
export const pageLineLimit = 20 * 1024 * 1024 + 128 * 1024;
export const originalStreamLimit = manifestLimit + 30 * pageLineLimit + 31;

// Split on wire bytes. Never buffer a whole worksheet or let an unterminated line grow indefinitely.
export async function* worksheetLines(
  request: Request,
  reserve: (amount: number) => void,
) {
  if (!request.body)
    throw new AppError(400, "INVALID_ANALYSIS_REQUEST", "缺少试卷");
  const reader = request.body.getReader();
  let buffer = Buffer.alloc(0),
    length = 0,
    lines = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let start = 0; start < value.length;) {
        const end = value.indexOf(10, start);
        const part = value.subarray(start, end === -1 ? value.length : end);
        const size = length + part.length;
        if (lines >= 31 || size > (lines ? pageLineLimit : manifestLimit))
          throw new AppError(413, "PAYLOAD_TOO_LARGE", "试卷上传超过限制");
        reserve(size);
        if (size > buffer.length) {
          const next = Buffer.allocUnsafe(
            Math.min(
              lines ? pageLineLimit : manifestLimit,
              Math.max(size, 4096, buffer.length * 2),
            ),
          );
          buffer.copy(next, 0, 0, length);
          buffer = next;
        }
        buffer.set(part, length);
        length = size;
        if (end === -1) break;
        const line = buffer.toString("utf8", 0, length);
        buffer = Buffer.alloc(0);
        length = 0;
        lines++;
        yield line;
        start = end + 1;
      }
    }
    if (length) yield buffer.toString("utf8", 0, length);
    complete = true;
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
