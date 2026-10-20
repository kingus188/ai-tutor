import type { AuthUser } from "./auth";

export const LEARNING_SUBJECTS = ["chinese", "math", "english", "physics", "chemistry", "biology", "history", "geography", "politics"] as const;
export type LearningSubject = typeof LEARNING_SUBJECTS[number];
export interface LearningSubjectGrant { subject: LearningSubject; startDate: string; endDate: string | null; }
export interface LearningAccountMapping { userId: string; isDefault: boolean; }
export interface LearningStudent { id: string; name: string; grade: string; subjects: LearningSubject[]; createdAt: string; accounts: LearningAccountMapping[]; }
export interface CreateLearningStudent { name: string; grade: string; subjects: LearningSubject[]; accountIds: string[]; }
export interface LearningStaff { userId: string; kind: "teacher" | "assistant"; subjects: LearningSubject[]; studentIds: string[]; }
export interface LearningOverview { user: AuthUser; students: LearningStudent[]; staff: LearningStaff | null; }
