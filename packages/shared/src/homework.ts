export type HomeworkType = "Normal" | "PeriodicCheckIn" | "VocabularyPlan";
export type HomeworkStatus = "Pending" | "Submitted" | "Reviewed";
export type HomeworkGradingType = "Points" | "Percentage" | "CommentOnly";
export interface HomeworkImage { id: string; dataUrl: string; fingerprint: string; }
export interface HomeworkAnnotation { sourceImageId: string; documentJson: string; editToken: string; updatedBy: string; updatedAt: number; }
export interface HomeworkLog { id: string; action: string; actorId: string; details: string; createdAt: number; }
export interface Homework {
  id: string; studentId: string; teacherId: string; subject: string; title: string;
  homeworkType: HomeworkType; status: HomeworkStatus; assignmentInstructions: string;
  gradingType: HomeworkGradingType | null; maxScore: number | null; deadline: string | null;
  batchId: string; planId: string | null; operationId: string | null;
  startDate: string | null; periodDays: number | null; images: HomeworkImage[];
  assignmentImages: HomeworkImage[]; submissionComments: string; submittedAt: number | null;
  gradeValue: number | null; reviewComments: string; reviewedBy: string | null; reviewedAt: number | null;
  createdAt: number; updatedAt: number; annotations: HomeworkAnnotation[];
}
export interface CreateHomework {
  studentIds: string[]; subject: string; title?: string; assignmentInstructions?: string;
  homeworkType?: "Normal" | "PeriodicCheckIn"; gradingType?: HomeworkGradingType; maxScore?: number;
  deadline?: string | null; startDate?: string; periodDays?: number; uploadIds?: string[];
}
export interface HomeworkSubmission { uploadIds?: string[]; comments?: string; }
export interface HomeworkDailySubmission { id: string; homeworkId: string; studentId: string; subDate: string; images: HomeworkImage[]; submittedAt: number; }
export interface HomeworkCalendar { requiredDays: number; actualDays: number; completionRate: number; windowStart: string; windowEnd: string; days: { date: string; status: "submitted" | "absent"; submission: HomeworkDailySubmission | null }[]; }
export interface VocabularyHomeworkAssignment { operationId: string; title?: string; assignmentInstructions?: string; items: { studentId: string; planId: string }[]; }
