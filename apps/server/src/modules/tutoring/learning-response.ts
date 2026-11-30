export async function readCallbackJson(
  response: Response,
  limit: number,
): Promise<unknown> {
  if (
    !response.ok ||
    !/^application\/json(?:;|$)/i.test(
      response.headers.get("Content-Type") ?? "",
    )
  )
    throw new Error("Unavailable learning response");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing learning response");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new Error("Learning response exceeds budget");
      parts.push(chunk.value);
    }
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)),
    );
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
