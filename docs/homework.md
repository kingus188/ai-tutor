# Homework and periodic check-ins

The `/homework` workspace supports teachers/assistants assigned to a student and linked student accounts. Administrators may manage all students. Teaching authority comes from learner staff membership, student assignment and the open subject, never from a task's creator ID. Each task records its actual creator; reviews and annotations record the actual editing teacher.

The task list and assignment subject selector display Chinese subject names (for example, `数学`); option values and API payloads retain the canonical codes (`math`). They reuse the upload workspace's subject labels from `apps/web/src/shared/lib/learning-subject-labels.ts`.

## Workflows

- Teachers create a Normal assignment for one or more students, with independent rows sharing a batch ID. Instructions are limited to 2,000 characters. Students see the grading scheme before submitting: Points (default 100, maximum 10,000, minimum 0.01), Percentage, or CommentOnly. Scores accept at most two decimal places. Teachers can update title, instructions and deadline. A subject change requires authorization and cannot invalidate existing pictures or a vocabulary reference.
- Linked student accounts submit notes and/or homework uploads. Each submission accepts at most nine images; a normal assignment retains at most thirty distinct pictures. Initial submission changes Pending to Submitted. Later submissions append without discarding existing review results or changing Reviewed status. Empty notes preserve the previous note.
- Upload IDs must belong to the student, subject and homework classification. Homework calls `UploadService.snapshot(..., 'homework')` and `consume(..., 'homework')` inside the assignment/submission transaction. This retains the shared immutable source authority and fingerprint protection, even after an upload is changed or deleted. Assignment pictures, submitted pictures and check-in pictures retain their original bytes. No filesystem paths or arbitrary image URLs are accepted by homework APIs.
- Assigned teaching staff can review Submitted or Reviewed normal assignments. The current score/comment is replaced and a lifecycle log records reviewer and score changes. Creating teacher ownership does not restrict another assigned teacher.
- Each submitted original has one current authoritative annotation JSON document, not rendered replacement imagery or historical document revisions. Saves compare `baseEditToken` and return 409 on conflict. IDs and batch IDs inside marks are retained. The editor supports pen, check and text marks, selection, repositioning, resizing and deletion; students see the same overlay on the unchanged original.
- A PeriodicCheckIn task has a start date and contiguous period. Students submit one to nine pictures for their local current date only, with a UTC offset between -720 and 840 minutes. No backdating or out-of-window writes are allowed. A repeat submission replaces that day's row and preserves the row ID. The calendar shows every day including absences, original daily images and completion rate. Batch progress is permission-filtered to the teacher's assigned students.
- A VocabularyPlan assignment stores only `planId`. Vocabulary owns creation, control, progress, statistics and check-ins. Assignment requires an active teacher-controlled plan belonging to the student. One live homework reference is allowed per plan. `operationId` replay returns original rows only for the same student/plan set, title and instructions; different payloads conflict. Deleting its homework row releases the reference but never ends or deletes the plan. Vocabulary tasks cannot receive normal submissions, grades, annotations or daily check-ins.
- Normal and periodic assignments can be deleted only before any submission. Vocabulary reference rows can be deleted independently of plan progress. Lifecycle writes and dependent rows are atomic.

## HTTP contract

Mount `createHomeworkRoutes(ctx)` from `apps/server/src/modules/homework/homework.routes.ts` at `/api/v1/homework`. `HomeworkService(ctx)` initializes its tables and shared upload schema. All routes use `learningRouter(ctx)` for authenticated sessions, private no-store responses and JSON/custom-header CSRF checks. All writes need `Content-Type: application/json` and `X-Requested-With: ai-tutor`, including DELETE (the shared web request helper supplies these headers).

| Method | Relative path | Request / response |
| --- | --- | --- |
| GET | `/` | `studentId` required; optional `subject`, `status`, `homeworkType`; returns `Homework[]` newest first, permission-filtered |
| POST | `/` | `CreateHomework` with `studentIds[]`, `subject`, optional type/title/instructions/grading/deadline/startDate/periodDays/uploadIds; returns created rows |
| GET | `/:id` | Complete homework including current annotations and immutable pictures |
| PUT | `/:id` | Optional title, instructions, subject, nullable deadline; returns updated row |
| DELETE | `/:id` | Deletes permitted assignment; 204 |
| POST | `/:id/submit` | `{uploadIds?: string[], comments?: string}`; returns current task |
| POST | `/:id/review` | `{gradeValue?: number|null, reviewComments?: string}`; returns current task |
| GET / POST | `/:id/annotations` | GET current documents; POST `{sourceImageId,documentJson,baseEditToken?}` returns document/token |
| GET | `/:id/process-history` | Ordered `HomeworkLog[]` |
| POST | `/:id/daily-submit` | `{uploadIds:string[],subDate:'YYYY-MM-DD',timezoneOffsetMinutes?:number}`; returns daily row |
| GET | `/:id/calendar` | Full task window, daily submission rows and aggregate completion |
| GET | `/:id/progress` | Assigned students' progress within the same periodic batch; requires teaching authority |
| POST | `/vocabulary-plan` | `{operationId,title?,assignmentInstructions?,items:[{studentId,planId}]}`; returns reference rows |
| GET | `/by-plan` | `planIds` comma-separated, one to one hundred; returns accessible references |

Shared DTOs live in `packages/shared/src/homework.ts`; timestamps are Unix milliseconds, statuses are Pending/Submitted/Reviewed and types Normal/PeriodicCheckIn/VocabularyPlan. Collections are arrays rather than the legacy service's BFF pagination wrappers. Errors use the repository's `{error:{code,message}}` envelope. The old arbitrary process-log write endpoint is intentionally not exposed: only actual domain transitions create audit records.

## Verification

`apps/server/test/homework.test.ts` covers reviewed submissions preserving grades and immutable images after source deletion, current-document concurrency, local-today check-ins and stable same-day overwrite, score precision, forbidden type transitions, plan replay conflict/uniqueness and deletion without deleting the vocabulary plan. Integration verification passed: `npm run typecheck` and `npm test` (206 server cases plus six client cases).

## Deliberate platform differences

This is an in-repository SQLite implementation, not a historical database migration. Legacy OSS promotion paths are replaced by same-student/subject upload snapshots; legacy revision tables and derived review images are not imported. The SVG editor uses coordinate/scale controls rather than the old canvas editor's pinch-to-zoom and drag handles. The public APIs use consolidated route names and shared DTOs rather than compatibility aliases for retired portals.
