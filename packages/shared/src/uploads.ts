export interface LearningImage { id: string; dataUrl: string; fingerprint: string; }
export type UploadClassification = "mistake" | "homework";
export type UploadStatus = "staged" | "processing" | "review" | "completed" | "returned";
export interface LearningUpload { id: string; studentId: string; subject: string; classification: UploadClassification; status: UploadStatus; images: LearningImage[]; revision: string; comments: string; returnReason: string; createdAt: number; }
export interface UploadSourceSnapshot { id: string; uploadId: string; studentId: string; revision: string; subject: string; images: LearningImage[]; createdAt: number; consumedAt: number | null; }
