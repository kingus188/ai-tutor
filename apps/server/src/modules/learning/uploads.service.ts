import { createHash, randomUUID } from "node:crypto";
import type {
  AuthUser,
  LearningImage,
  LearningUpload,
  UploadSourceSnapshot,
  UploadClassification,
} from "@ai-tutor/shared";
import { AppError } from "../../http/errors";
import type { LearningContext } from "./learning.context";

type UploadRow = {
  id: string;
  student_id: string;
  subject: string;
  classification: UploadClassification;
  status: LearningUpload["status"];
  images: string;
  revision: string;
  comments: string;
  return_reason: string;
  created_at: number;
};

export function initializeUploads(ctx: LearningContext): void {
  ctx.db
    .exec(`CREATE TABLE IF NOT EXISTS learning_uploads(id TEXT PRIMARY KEY,student_id TEXT NOT NULL REFERENCES learning_students(id),subject TEXT NOT NULL,classification TEXT NOT NULL,status TEXT NOT NULL,images TEXT NOT NULL,created_at INTEGER NOT NULL,revision TEXT NOT NULL,comments TEXT NOT NULL DEFAULT '',return_reason TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS learning_upload_fingerprints(student_id TEXT NOT NULL,fingerprint TEXT NOT NULL,upload_id TEXT,PRIMARY KEY(student_id,fingerprint));
    CREATE TABLE IF NOT EXISTS learning_source_snapshots(id TEXT PRIMARY KEY,upload_id TEXT NOT NULL,student_id TEXT NOT NULL,revision TEXT NOT NULL,subject TEXT NOT NULL,images TEXT NOT NULL,created_at INTEGER NOT NULL,consumed_at INTEGER,UNIQUE(upload_id,revision));
    CREATE INDEX IF NOT EXISTS learning_upload_student ON learning_uploads(student_id,created_at);`);
  const columns = new Set(
    ctx.db
      .prepare("PRAGMA table_info(learning_source_snapshots)")
      .all()
      .map((column) => column.name),
  );
  if (!columns.has("purpose"))
    ctx.db.exec(
      "ALTER TABLE learning_source_snapshots ADD COLUMN purpose TEXT NOT NULL DEFAULT 'teaching'",
    );
  if (!columns.has("released_at"))
    ctx.db.exec(
      "ALTER TABLE learning_source_snapshots ADD COLUMN released_at INTEGER",
    );
}

export function parseImage(dataUrl: string): LearningImage {
  const match =
    /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(
      dataUrl,
    );
  if (!match || match[2]!.length > 7_000_000)
    throw new AppError(
      400,
      "INVALID_IMAGE",
      "请上传不超过5MB的PNG、JPEG或WebP图片",
    );
  const bytes = Buffer.from(match[2]!, "base64");
  const mime = match[1];
  const valid =
    mime === "image/png"
      ? bytes.length >= 24 &&
        bytes
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
        bytes.toString("ascii", 12, 16) === "IHDR"
      : mime === "image/jpeg"
        ? bytes.length >= 4 &&
          bytes[0] === 255 &&
          bytes[1] === 216 &&
          bytes[2] === 255 &&
          bytes[bytes.length - 2] === 255 &&
          bytes[bytes.length - 1] === 217
        : bytes.length >= 16 &&
          bytes.toString("ascii", 0, 4) === "RIFF" &&
          bytes.toString("ascii", 8, 12) === "WEBP";
  if (
    !valid ||
    bytes.length > 5 * 1024 * 1024 ||
    bytes.toString("base64") !== match[2]
  )
    throw new AppError(400, "INVALID_IMAGE", "图片格式或内容无效");
  return {
    id: randomUUID(),
    dataUrl,
    fingerprint: createHash("sha256").update(bytes).digest("hex"),
  };
}

export class UploadService {
  constructor(private readonly ctx: LearningContext) {
    initializeUploads(ctx);
  }
  private dto(row: UploadRow): LearningUpload {
    return {
      id: row.id,
      studentId: row.student_id,
      subject: row.subject,
      classification: row.classification,
      status: row.status,
      images: JSON.parse(row.images),
      revision: row.revision,
      comments: row.comments,
      returnReason: row.return_reason,
      createdAt: row.created_at,
    };
  }
  private row(actor: AuthUser, id: string): UploadRow {
    const row = this.ctx.db
      .prepare("SELECT * FROM learning_uploads WHERE id=?")
      .get(id) as UploadRow | undefined;
    if (!row) throw new AppError(404, "UPLOAD_NOT_FOUND", "上传记录不存在");
    this.ctx.requireStudent(actor, row.student_id);
    this.subject(actor, row.student_id, row.subject);
    return row;
  }
  private subject(
    actor: AuthUser,
    studentId: string,
    subject: string,
    teaching = false,
  ): void {
    const student = this.ctx.db
      .prepare("SELECT subjects FROM learning_students WHERE id=?")
      .get(studentId)!;
    if (!(JSON.parse(String(student.subjects)) as string[]).includes(subject))
      throw new AppError(403, "SUBJECT_CLOSED", "学生未开放此学科");
    if (actor.roles.some((r) => r.name === "administrator")) return;
    if (
      !teaching &&
      this.ctx.db
        .prepare(
          "SELECT 1 FROM learning_student_accounts WHERE student_id=? AND user_id=?",
        )
        .get(studentId, actor.id)
    )
      return;
    const staff = this.ctx.db
      .prepare("SELECT subjects FROM learning_staff WHERE user_id=?")
      .get(actor.id);
    if (
      !staff ||
      !(JSON.parse(String(staff.subjects)) as string[]).includes(subject)
    )
      throw new AppError(403, "SUBJECT_FORBIDDEN", "未分配此学科");
  }
  private editable(row: UploadRow): void {
    if (row.status === "processing" || row.status === "review")
      throw new AppError(
        409,
        "UPLOAD_PROCESSING",
        "图片正在处理或审核，不能修改",
      );
    if (
      this.ctx.db
        .prepare(
          "SELECT 1 FROM learning_source_snapshots WHERE upload_id=? AND consumed_at IS NULL AND released_at IS NULL",
        )
        .get(row.id)
    )
      throw new AppError(
        409,
        "SOURCE_FROZEN",
        "来源快照尚未消费，不能修改图片",
      );
  }
  private images(studentId: string, dataUrls: string[]): LearningImage[] {
    const images = dataUrls.map(parseImage);
    const seen = new Set<string>();
    for (const image of images) {
      if (
        seen.has(image.fingerprint) ||
        this.ctx.db
          .prepare(
            "SELECT 1 FROM learning_upload_fingerprints WHERE student_id=? AND fingerprint=?",
          )
          .get(studentId, image.fingerprint)
      )
        throw new AppError(
          409,
          "DUPLICATE_IMAGE",
          "此学生已经上传过相同图片，请勿重复提交",
        );
      seen.add(image.fingerprint);
    }
    return images;
  }
  private register(
    studentId: string,
    id: string,
    images: LearningImage[],
  ): void {
    const insert = this.ctx.db.prepare(
      "INSERT INTO learning_upload_fingerprints VALUES (?,?,?)",
    );
    for (const image of images) insert.run(studentId, image.fingerprint, id);
  }
  private release(row: UploadRow, images: LearningImage[]): void {
    const snapshots = this.ctx.db
      .prepare(
        "SELECT images FROM learning_source_snapshots WHERE student_id=?",
      )
      .all(row.student_id);
    const protectedHashes = new Set(
      snapshots.flatMap((s) =>
        (JSON.parse(String(s.images)) as LearningImage[]).map(
          (i) => i.fingerprint,
        ),
      ),
    );
    for (const image of images) {
      if (protectedHashes.has(image.fingerprint))
        this.ctx.db
          .prepare(
            "UPDATE learning_upload_fingerprints SET upload_id=NULL WHERE student_id=? AND fingerprint=?",
          )
          .run(row.student_id, image.fingerprint);
      else
        this.ctx.db
          .prepare(
            "DELETE FROM learning_upload_fingerprints WHERE student_id=? AND fingerprint=?",
          )
          .run(row.student_id, image.fingerprint);
    }
  }
  list(actor: AuthUser, studentId: string): LearningUpload[] {
    this.ctx.requireStudent(actor, studentId);
    return (
      this.ctx.db
        .prepare(
          "SELECT * FROM learning_uploads WHERE student_id=? ORDER BY created_at DESC,id",
        )
        .all(studentId) as UploadRow[]
    )
      .filter((row) => {
        try {
          this.subject(actor, studentId, row.subject);
          return true;
        } catch (error) {
          if (error instanceof AppError && error.status === 403) return false;
          throw error;
        }
      })
      .map((row) => this.dto(row));
  }
  get(actor: AuthUser, id: string): LearningUpload {
    return this.dto(this.row(actor, id));
  }
  create(
    actor: AuthUser,
    input: {
      studentId: string;
      subject: string;
      classification: UploadClassification;
      images: string[];
      comments?: string;
    },
  ): LearningUpload {
    this.ctx.requireStudent(actor, input.studentId);
    this.subject(actor, input.studentId, input.subject);
    return this.ctx.transaction(() => {
      const images = this.images(input.studentId, input.images);
      const id = randomUUID();
      this.ctx.db
        .prepare(
          "INSERT INTO learning_uploads(id,student_id,subject,classification,status,images,created_at,revision,comments) VALUES (?,?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          input.studentId,
          input.subject,
          input.classification,
          "staged",
          JSON.stringify(images),
          this.ctx.now(),
          randomUUID(),
          input.comments ?? "",
        );
      this.register(input.studentId, id, images);
      return this.get(actor, id);
    });
  }
  classify(
    actor: AuthUser,
    id: string,
    input: { classification: UploadClassification; subject: string },
  ): LearningUpload {
    return this.ctx.transaction(() => {
      const row = this.row(actor, id);
      this.editable(row);
      this.subject(actor, row.student_id, input.subject);
      const revision = randomUUID();
      this.ctx.db
        .prepare(
          "UPDATE learning_uploads SET classification=?,subject=?,status='processing',revision=?,return_reason='' WHERE id=?",
        )
        .run(input.classification, input.subject, revision, id);
      return this.get(actor, id);
    });
  }
  append(actor: AuthUser, id: string, dataUrls: string[]): LearningUpload {
    return this.ctx.transaction(() => {
      const row = this.row(actor, id);
      this.editable(row);
      const current = this.dto(row).images;
      if (current.length + dataUrls.length > 20)
        throw new AppError(400, "TOO_MANY_IMAGES", "每批最多20张图片");
      const added = this.images(row.student_id, dataUrls);
      this.register(row.student_id, id, added);
      this.ctx.db
        .prepare(
          "UPDATE learning_uploads SET images=?,revision=?,status='staged' WHERE id=?",
        )
        .run(JSON.stringify([...current, ...added]), randomUUID(), id);
      return this.get(actor, id);
    });
  }
  replaceImage(
    actor: AuthUser,
    id: string,
    imageId: string,
    dataUrl: string,
  ): LearningUpload {
    return this.ctx.transaction(() => {
      const row = this.row(actor, id);
      this.editable(row);
      const images = this.dto(row).images;
      const index = images.findIndex((image) => image.id === imageId);
      if (index < 0) throw new AppError(404, "IMAGE_NOT_FOUND", "图片不存在");
      const replacement = parseImage(dataUrl);
      const previous = images[index]!;
      if (replacement.fingerprint === previous.fingerprint)
        return this.dto(row);
      if (
        this.ctx.db
          .prepare(
            "SELECT 1 FROM learning_upload_fingerprints WHERE student_id=? AND fingerprint=?",
          )
          .get(row.student_id, replacement.fingerprint)
      )
        throw new AppError(
          409,
          "DUPLICATE_IMAGE",
          "旋转后的图片与已上传图片重复",
        );
      this.release(row, [previous]);
      replacement.id = imageId;
      images[index] = replacement;
      this.register(row.student_id, id, [replacement]);
      this.ctx.db
        .prepare(
          "UPDATE learning_uploads SET images=?,revision=?,status='staged' WHERE id=?",
        )
        .run(JSON.stringify(images), randomUUID(), id);
      return this.get(actor, id);
    });
  }
  remove(actor: AuthUser, id: string, imageId?: string): void {
    this.ctx.transaction(() => {
      const row = this.row(actor, id);
      this.editable(row);
      const images = this.dto(row).images;
      const removed = imageId ? images.filter((i) => i.id === imageId) : images;
      if (!removed.length)
        throw new AppError(404, "IMAGE_NOT_FOUND", "图片不存在");
      this.release(row, removed);
      const remaining = images.filter((i) => !removed.includes(i));
      if (!remaining.length)
        this.ctx.db.prepare("DELETE FROM learning_uploads WHERE id=?").run(id);
      else
        this.ctx.db
          .prepare("UPDATE learning_uploads SET images=?,revision=? WHERE id=?")
          .run(JSON.stringify(remaining), randomUUID(), id);
    });
  }
  reset(actor: AuthUser, id: string): LearningUpload {
    return this.ctx.transaction(() => {
      const row = this.row(actor, id);
      this.ctx.requireStudent(actor, row.student_id, "teach");
      this.subject(actor, row.student_id, row.subject, true);
      if (
        this.ctx.db
          .prepare(
            "SELECT 1 FROM learning_source_snapshots WHERE upload_id=? AND consumed_at IS NULL AND released_at IS NULL",
          )
          .get(id)
      )
        throw new AppError(409, "SOURCE_FROZEN", "来源已冻结，不能重置");
      this.ctx.db
        .prepare("UPDATE learning_uploads SET status='staged' WHERE id=?")
        .run(id);
      return this.get(actor, id);
    });
  }
  snapshot(
    actor: AuthUser,
    id: string,
    revision: string,
    purpose: "teaching" | "homework" | "mistake" = "teaching",
  ): UploadSourceSnapshot {
    return this.ctx.transaction(() => {
      const row = this.row(actor, id);
      this.ctx.requireStudent(
        actor,
        row.student_id,
        purpose === "teaching" ? "teach" : "read",
      );
      if (purpose === "teaching")
        this.subject(actor, row.student_id, row.subject, true);
      if (purpose !== "teaching" && row.classification !== purpose)
        throw new AppError(
          409,
          "CLASSIFICATION_CONFLICT",
          "来源图片分类与提交用途不匹配",
        );
      const existing = this.ctx.db
        .prepare(
          "SELECT id,released_at,purpose,consumed_at FROM learning_source_snapshots WHERE upload_id=? AND revision=?",
        )
        .get(id, revision);
      if (existing?.released_at != null)
        throw new AppError(
          409,
          "SOURCE_RELEASED",
          "来源处理已取消，请重新读取当前图片",
        );
      if (existing) {
        if (purpose !== "teaching" && existing.purpose !== purpose) {
          if (existing.purpose !== "teaching" || existing.consumed_at !== null)
            throw new AppError(
              409,
              "SOURCE_PURPOSE_CONFLICT",
              "来源已由其他业务流程持有",
            );
          this.ctx.db
            .prepare(
              "UPDATE learning_source_snapshots SET purpose=? WHERE id=?",
            )
            .run(purpose, existing.id);
        }
        return this.getSnapshot(actor, String(existing.id));
      }
      if (row.revision !== revision)
        throw new AppError(
          409,
          "REVISION_CONFLICT",
          "来源图片已变化，请重新读取",
        );
      if (
        purpose === "teaching"
          ? row.status !== "processing"
          : !["staged", "processing", "completed"].includes(row.status)
      )
        throw new AppError(
          409,
          "SOURCE_STATE_CONFLICT",
          "当前上传状态不能取得来源快照",
        );
      const snapshotId = randomUUID();
      this.ctx.db
        .prepare(
          "INSERT INTO learning_source_snapshots(id,upload_id,student_id,revision,subject,images,created_at,purpose) VALUES (?,?,?,?,?,?,?,?)",
        )
        .run(
          snapshotId,
          id,
          row.student_id,
          revision,
          row.subject,
          row.images,
          this.ctx.now(),
          purpose,
        );
      return this.getSnapshot(actor, snapshotId);
    });
  }
  getSnapshot(actor: AuthUser, id: string): UploadSourceSnapshot {
    const row = this.ctx.db
      .prepare("SELECT * FROM learning_source_snapshots WHERE id=?")
      .get(id);
    if (!row) throw new AppError(404, "SNAPSHOT_NOT_FOUND", "来源快照不存在");
    this.ctx.requireStudent(actor, String(row.student_id));
    this.subject(actor, String(row.student_id), String(row.subject));
    return {
      id: String(row.id),
      uploadId: String(row.upload_id),
      studentId: String(row.student_id),
      revision: String(row.revision),
      subject: String(row.subject),
      images: JSON.parse(String(row.images)),
      createdAt: Number(row.created_at),
      consumedAt: row.consumed_at === null ? null : Number(row.consumed_at),
    };
  }
  consume(
    actor: AuthUser,
    id: string,
    snapshotId: string,
    revision: string,
    purpose: "teaching" | "homework" | "mistake" = "teaching",
  ): UploadSourceSnapshot {
    return this.ctx.transaction(() => {
      const snapshot = this.getSnapshot(actor, snapshotId);
      this.ctx.requireStudent(
        actor,
        snapshot.studentId,
        purpose === "teaching" ? "teach" : "read",
      );
      if (purpose === "teaching")
        this.subject(actor, snapshot.studentId, snapshot.subject, true);
      const ownership = this.ctx.db
        .prepare(
          "SELECT purpose,released_at FROM learning_source_snapshots WHERE id=?",
        )
        .get(snapshotId)!;
      if (ownership.released_at !== null || ownership.purpose !== purpose)
        throw new AppError(
          409,
          "SOURCE_PURPOSE_CONFLICT",
          "来源已释放或由其他业务流程持有",
        );
      if (
        purpose !== "teaching" &&
        this.row(actor, id).classification !== purpose
      )
        throw new AppError(
          409,
          "CLASSIFICATION_CONFLICT",
          "来源图片分类与提交用途不匹配",
        );
      if (snapshot.uploadId !== id || snapshot.revision !== revision)
        throw new AppError(409, "REVISION_CONFLICT", "来源快照不匹配");
      if (snapshot.consumedAt !== null) return snapshot;
      const row = this.row(actor, id);
      if (row.revision !== revision)
        throw new AppError(409, "REVISION_CONFLICT", "来源已变化，不能消费");
      this.ctx.db
        .prepare(
          "UPDATE learning_source_snapshots SET consumed_at=? WHERE id=?",
        )
        .run(this.ctx.now(), snapshotId);
      this.ctx.db
        .prepare("UPDATE learning_uploads SET status='completed' WHERE id=?")
        .run(id);
      return this.getSnapshot(actor, snapshotId);
    });
  }
}
