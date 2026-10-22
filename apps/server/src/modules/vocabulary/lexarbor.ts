import { z } from "zod";
import { AppError } from "../../http/errors";
export interface VocabularyOptions {
  lexarborBaseUrl?: string;
  fetch?: typeof fetch;
}
export const entrySchema = z.object({
  wordId: z.string().min(1),
  word: z.string().min(1),
  normalizedWord: z.string().min(1),
  meaningId: z.string().min(1),
  meaning: z.string().min(1),
  meaningKey: z.string().min(1),
  positions: z
    .array(
      z.object({
        unitId: z.string(),
        unitNumber: z.number(),
        section: z.string().nullable().optional(),
        entryKind: z.string().nullable().optional(),
      }),
    )
    .default([]),
});
export type Entry = z.infer<typeof entrySchema>;
export class LexarborClient {
  constructor(private options: VocabularyOptions) {}
  async get(
    path: string,
    init: RequestInit = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    let base: URL;
    try {
      base = new URL(this.options.lexarborBaseUrl ?? "");
      if (
        !["http:", "https:"].includes(base.protocol) ||
        base.username ||
        base.password ||
        base.search ||
        base.hash
      )
        throw new Error();
    } catch {
      throw new AppError(
        503,
        "VOCAB_CATALOG_UNAVAILABLE",
        "词库未配置或暂不可用",
      );
    }
    try {
      const deadline = AbortSignal.timeout(5000);
      const bounded = signal ? AbortSignal.any([deadline, signal]) : deadline;
      const response = await (this.options.fetch ?? fetch)(
        `${base.href.replace(/\/$/, "")}/${path}`,
        {
          ...init,
          signal: bounded,
          redirect: "error",
          credentials: "omit",
          headers: { "Content-Type": "application/json" },
        },
      );
      if (response.status !== 200) {
        await response.body?.cancel();
        if (
          response.status === 404 ||
          response.status === 422 ||
          response.status === 429
        )
          throw new AppError(
            response.status,
            response.status === 404
              ? "VOCAB_NOT_FOUND"
              : response.status === 422
                ? "VOCAB_SCOPE_DISABLED"
                : "VOCAB_RATE_LIMITED",
            "词库目标不可用",
          );
        throw new Error();
      }
      if (!response.body) throw new Error();
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 2_000_000) {
          await reader.cancel();
          throw new Error();
        }
        chunks.push(part.value);
      }
      const joined = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.length;
      }
      const envelope = z
        .object({ success: z.literal(true), data: z.unknown() })
        .parse(JSON.parse(new TextDecoder().decode(joined)));
      if (envelope.data === undefined || envelope.data === null)
        throw new Error();
      return envelope.data;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        503,
        "VOCAB_CATALOG_UNAVAILABLE",
        "词库暂不可用，请稍后重试",
      );
    }
  }
  async scope(
    bookId: string,
    unitIds: string[],
    signal?: AbortSignal,
  ): Promise<Entry[]> {
    const deadline = AbortSignal.timeout(20000);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const units = z
        .object({ units: z.array(z.object({ id: z.string() })) })
        .parse(
          await this.get(
            `api/vocabulary-books/${encodeURIComponent(bookId)}/units`,
            {},
            signal,
          ),
        );
      if (unitIds.some((id) => !units.units.some((u) => u.id === id)))
        throw new AppError(404, "VOCAB_UNIT_NOT_FOUND", "单元不存在");
      const all: Entry[] = [];
      let calls = 0;
      for (const unitId of unitIds.length ? unitIds : [null]) {
        let page = 1;
        let totalPage = 1;
        do {
          if (++calls > 200)
            throw new AppError(
              503,
              "VOCAB_SCOPE_TOO_LARGE",
              "词库范围超出本次读取上限",
            );
          const data = z
            .object({
              items: z.array(entrySchema),
              totalPage: z.number().int().min(0),
              totalCount: z.number().int().min(0),
              wordCount: z.number().int().min(0),
            })
            .parse(
              await this.get(
                `api/vocabulary-books/${encodeURIComponent(bookId)}/entries?page=${page}&size=100${unitId ? `&unitId=${encodeURIComponent(unitId)}` : ""}`,
                {},
                signal,
              ),
            );
          all.push(...data.items);
          totalPage = data.totalPage;
          page++;
        } while (page <= totalPage);
      }
      const seen = new Set<string>();
      return all.filter((e) => {
        const key = JSON.stringify([e.normalizedWord, e.meaningKey]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        503,
        "VOCAB_CATALOG_UNAVAILABLE",
        "词库范围格式不正确",
      );
    }
  }
}
