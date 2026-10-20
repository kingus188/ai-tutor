# Learner and teaching staff

Student identity is separate from login accounts. Administrators create profiles, associate one or more existing accounts, and open subjects. Linked accounts may read their students and select their own default student. Each account has at most one default; creating a link does not silently choose a default. Removing the last linked account is rejected. Replacing a profile’s account list preserves defaults on retained links.

Deleting an account through `/api/v1/admin/users/:id` returns `409 USER_IN_USE` while it has student links or staff membership. Transfer student links (retaining at least one account) and remove staff membership first. Deleting a profile with homework, vocabulary, upload or mistake history returns `409 STUDENT_IN_USE`; history is not cascade-deleted. Mutation handlers refresh administrator authorization after request-body reads.

Teacher and assistant are mutually exclusive business memberships, not authentication role claims. Administrators grant a membership to an existing account, assign at least one subject, and assign students. A staff member can read their own membership and access assigned students. Teaching access requires actual staff membership and assignment; learning feature modules additionally enforce subject assignments and active student subjects. Removing membership or assignment immediately removes that teaching permission. Changing teacher to assistant requires removing the previous membership first.

## Browser workflows

- `/learning`: visible student list and name search; administrator create/edit/delete; account association and default selection; per-subject start/end dates. Account creation remains in the existing administrator account page.
- `/learning/staff`: administrator membership creation/removal, subject and student assignment; non-administrators see only their own membership and assigned students.

The pages use the shared learning shell, same-origin session-aware request helper, and base-path-compatible Next routes. Errors are shown instead of fabricated data or silent success.

## HTTP API

All paths below are relative to `/api/v1/learning`. Collections return arrays. All requests need a valid session cookie. Mutating requests additionally require JSON and `X-Requested-With: ai-tutor`; explicit cross-site requests are rejected. Responses are `Cache-Control: no-store`.

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/me` | Current account, accessible students and own staff membership |
| GET | `/subjects/available` | Canonical subject strings |
| GET | `/students?name=&grade=` | Accessible profiles, optional name/grade filter |
| POST | `/students` | Administrator: `{name,grade,subjects,accountIds}`; at least one existing account |
| GET | `/students/:id` | Accessible profile |
| PATCH | `/students/:id` | Administrator: partial profile fields; optional account list must remain nonempty |
| DELETE | `/students/:id` | Administrator: delete unused profile; learning-record foreign keys prevent deleting history |
| GET | `/students/:id/accounts` | Administrator: account mappings |
| POST / DELETE | `/students/:id/accounts/:userId` | Administrator: idempotent link / unlink with last-account protection |
| PUT | `/students/:id/default` | `{}` selects for self; administrator may specify `{userId}`; requires existing mapping |
| GET | `/accounts/:userId/students` | Own account or administrator, default first |
| GET / PUT | `/students/:id/subjects` | Read grants / administrator replace `{subjects:[{subject,startDate,endDate}]}` |
| GET / POST | `/staff` | Administrator list / create `{userId,kind,subjects,studentIds}` |
| GET | `/staff/:userId` | Own membership or administrator |
| PATCH | `/staff/:userId` | Administrator replace subjects and/or student IDs; kind is immutable |
| DELETE | `/staff/:userId` | Administrator remove membership and assignments, not login account |

Dates use `YYYY-MM-DD`; start/end are inclusive UTC dates, null end means indefinitely open. Duplicate subjects and inverted or invalid dates are rejected. Simple profile subject lists create grants beginning today. Explicit grant editing retains future and expired grants while only current grants appear as `student.subjects`.

## Integration

`createLearningContext({databasePath,auth,now?})` opens the learning SQLite database with foreign keys, WAL, busy timeout, restrictive directory/file modes and student/staff schema. `learningRouter(ctx)` provides the common authenticated middleware. `createLearningRoutes(ctx)` provides the learner/staff endpoints. Close `ctx.db` during shutdown. Auth IDs are resolved exclusively through the public `AuthService.listUsers` administrator API; no private auth repository or shared-auth-database queries are used.

`ctx.transaction(fn)` is synchronous and supports nested calls with generated savepoints. A caught child failure rolls back only that child; an outer failure rolls back released child changes too. Consumers can acquire and consume upload snapshots inside their domain transaction without splitting the handoff.

`learning_students.subjects` is a current-date projection of `learning_student_subjects`. Authentication refreshes the projection before feature handlers query it, keeping the shared module contract compatible with scheduled grants. Account links and staff assignments are deliberately separate tables: a linked family account cannot obtain teaching access without staff membership and assignment.

## Source migration choices

The source learner and Teaching Staff bounded contexts are preserved, including default transitions, last-account protection, dated open subjects and membership exclusivity. Canonical subject strings replace source numeric enums. Native account IDs replace external Identity account IDs, and profile grades use readable strings. Legacy phone-keyed staff provisioning and external Identity gateway role synchronization are replaced by selection of existing local accounts; no phone directory or compatibility API is maintained. Profile deletion with referenced learning history is intentionally rejected rather than cascading away learning records. The source profile `UpdatedAt` field is not part of the shared SQLite contract; creation time is retained.

`apps/server/test/learning.test.ts` covers account validation rollback, ownership, last-account/default transitions, staff exclusivity and assignment revocation, inclusive subject-date boundaries, authenticated CSRF/JSON boundaries, nested transaction rollback, history retention, linked-account deletion and session revocation during body reads.
