export type MistakeReviewStatus = "pending" | "confirmed" | "rejected";
export interface MistakeImage { id: string; dataUrl: string; fingerprint: string; }
export interface MistakeRegion { imageId: string; boundingBox?: { x1: number; y1: number; x2: number; y2: number }; }
export interface MistakePractice { id: string; mistakeId: string; isCorrect: boolean; notes: string; actorId: string; createdAt: number; }
export interface MistakeProcessLog { id: string; mistakeId: string | null; uploadId: string; action: string; details: string; actorId: string; createdAt: number; }
export interface MistakeItem { id: string; studentId: string; uploadId: string; subject: string; grade: string; question: string; answer: string; rootCause: string; knowledgePoints: string[]; regions: MistakeRegion[]; images: MistakeImage[]; status: MistakeReviewStatus; reviewerId: string | null; reviewedAt: number | null; createdAt: number; updatedAt: number; version: number; }
export interface MistakeDetail extends MistakeItem { practices: MistakePractice[]; logs: MistakeProcessLog[]; }
export interface MistakeUploadSummary { id: string; studentId: string; subject: string; status: string; pendingCount: number; itemCount: number; createdAt: number; }
export interface SubmitMistake { uploadId: string; revision?: string; }
export interface EditMistake { question?: string; answer?: string; rootCause?: string; knowledgePoints?: string[]; subject?: string; grade?: string; regions?: MistakeRegion[]; version?: number; }

/** Integer coordinates normalized to the original image, in the range 0..1000. */
export interface QuestionSplitBox { x1: number; y1: number; x2: number; y2: number; }
/** One independent question, with 1..8 disjoint regions in reading order. */
export interface SplitQuestion { label: string; regions: QuestionSplitBox[]; }
export interface SplitQuestionsResponse { questions: SplitQuestion[]; }
