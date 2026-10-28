import type { LearningUpload, MistakeItem } from "@ai-tutor/shared";

/** Never adopt an arbitrary duplicate: ownership, subject, classification and every image must match. */
export function findQuestionUpload(
  uploads: LearningUpload[],
  scope: Pick<LearningUpload, "studentId" | "subject">,
  image: string,
): string | undefined {
  const matches = uploads.filter(upload => upload.studentId === scope.studentId && upload.subject === scope.subject
    && upload.classification === "mistake" && upload.images.length === 1 && upload.images[0]!.dataUrl === image);
  if (matches.length > 1) throw new Error("无法唯一恢复此题上传，请在下方核对记录");
  return matches[0]?.id;
}

export interface QuestionIntakeEntry {
  image: string;
  uploadId?: string;
  completed: boolean;
}

interface QuestionIntakeDependencies {
  upload: (image: string) => Promise<string>;
  recoverUpload?: (image: string) => Promise<string | undefined>;
  existing: (uploadId: string, image: string) => Promise<MistakeItem[]>;
  analyze: (uploadId: string, image: string) => Promise<MistakeItem[]>;
  onProgress: (entries: QuestionIntakeEntry[]) => void;
}

/** Each crop gets its own upload, so subsequent AI grouping cannot merge questions. */
export async function intakeQuestionCrops(
  entries: QuestionIntakeEntry[],
  deps: QuestionIntakeDependencies,
): Promise<MistakeItem[]> {
  const queue = entries.map((entry) => ({ ...entry }));
  const created: MistakeItem[] = [];
  for (const entry of queue) {
    if (entry.completed) continue;
    let retry = Boolean(entry.uploadId);
    try {
      if (!entry.uploadId) {
        try { entry.uploadId = await deps.upload(entry.image); }
        catch (failure) {
          const recovered = await deps.recoverUpload?.(entry.image);
          if (!recovered) throw failure;
          entry.uploadId = recovered;
          retry = true;
        }
        deps.onProgress(queue.map((item) => ({ ...item })));
      }
      // A previous response may have been lost after the server committed analysis.
      const existing = retry ? await deps.existing(entry.uploadId, entry.image) : [];
      const items = existing.length ? existing : await deps.analyze(entry.uploadId, entry.image);
      if (!items.length) throw new Error("此题尚未生成有效的错题记录");
      entry.completed = true;
      created.push(...items);
      deps.onProgress(queue.map((item) => ({ ...item })));
    } catch (error) {
      const done = queue.filter((item) => item.completed).length;
      const reason = error instanceof Error ? error.message : "请求失败";
      throw new Error(
        `已完成 ${done}/${queue.length} 道题。${reason}。已保存的图片可在下方继续处理；重试只处理未完成的题目。`,
        { cause: error },
      );
    }
  }
  return created;
}
