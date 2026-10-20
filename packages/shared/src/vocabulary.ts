export interface VocabularyBook { id:string;bookName:string;description?:string|null; }
export interface VocabularyUnit {id:string;number:number;title?:string|null;wordCount:number;meaningCount:number;}
export interface VocabularyPlan {id:string;studentId:string;bookId:string;unitIds:string[];dailyNewWords:number;controller:'student'|'teacher';controllerTeacherId:string|null;status:'active'|'completed'|'ended';startDate:string;totalWords:number;version:number;createdAt:number;updatedAt:number;teacherAdjustedAt:number|null;scopeKeys:string[];scopeWords:string[];}
export interface VocabularyToday {planId:string;localDate:string;newWordsTarget:number;newWordsLearned:number;dueReviewsInScope:number;reviewedInScope:number;allDueReviews:number;completedAt:number|null;}
export interface VocabularyQuestion {id:string;kind:'new'|'review'|'extra';direction:'englishToChinese'|'chineseToEnglish'|'fillLetters';prompt:string;options:{id:string;text:string}[];pattern:(string|null)[]|null;expiresAt:number;answeredAt:number|null;}
export interface VocabularyAnswer {questionId:string;result:'correct'|'wrong'|'unknown';rating:1|2|3;correctOptionId:string|null;word:string;answeredAt:number;}
export interface VocabularyPlanStats {planId:string;studentId:string;status:VocabularyPlan['status'];totalWords:number;learnedWords:number;learningProgress:number;checkinDays:number;elapsedDays:number;checkinRate:number;}
export interface TextbookAudioTrack {id:string;bookId:string;unitId:string;title:string;displayOrder:number;durationSeconds:number;version:string;}
export interface TextbookAudioPage {items:TextbookAudioTrack[];totalCount:number;totalPage:number;}
export interface TextbookAudioPlayback {trackId:string;url:string;expiresAt:string;}
