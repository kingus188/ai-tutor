# Vocabulary learning and textbook audio

Vocabulary learning lives in the Hono process with SQLite persistence. Lexarbor remains an external product: no dictionary entries, audio objects, catalog administration, or sample content are hosted here. Configure `LEXARBOR_BASE_URL` to a trusted fixed HTTP(S) Lexarbor origin. Missing configuration, timeouts, malformed responses, and unavailable upstreams fail explicitly; they never report successful study or substitute content.

## Entry points
Vocabulary records retain their student foreign keys without delete cascades. Deleting a student with learning history is rejected by the Learner boundary as `409 STUDENT_IN_USE`; cards, attempts, plans and numerical history must not be silently erased.


- `/vocabulary`: student selection, self/teacher-controlled plans, scope and daily quantity changes, release/end, new learning, due review, independent review without an active plan, extra learning, pronunciation, memory distribution, mastery count, plan progress, calendar, errors and change history.
- `/textbook-audio`: independent readonly book/unit/track directory, pagination and short-lived playback. Browsing and playback create no learning cards, plans, questions, attempts, days, check-ins or homework. Upstream object storage keys are stripped.

Both pages use the learning session, account/student linkage and English entitlement. Teacher writes require English teaching access to the student. Teacher changes to student-owned plans do not take control. A student may only increase the daily quantity of a teacher-owned plan; only the teacher can release it or end it. A partial unique SQLite index enforces one active plan per student, while optimistic versions protect changes.

## APIs

`createVocabularyRoutes(ctx, options)` mounts at `/api/v1/vocabulary` and `createTextbookAudioRoutes(ctx, options)` at `/api/v1/textbook-audio`. Options are `{ lexarborBaseUrl?: string; fetch?: typeof fetch }`; transport injection supports isolated tests, not alternate user-supplied origins.

Vocabulary routes include `GET /catalog/books`, `/catalog/books/:bookId/units`; `GET/POST /plans`, `GET/PATCH /plans/:id`, `POST /plans/:id/end`, `/release`; `GET /plans/:id/stats`, `/checkins`; `GET /today`, `/questions/next`; `POST /questions/:id/answer`; `GET /questions/:id/audio`, `/overview`, `/error-prone`, `/history`. Student-scoped queries require `studentId`. Calendar operations accept `timezoneOffset` in minutes east of UTC. `questions/next` accepts `kind=new|review|extra`; `free=true` is available only without an active plan and only for review.

Textbook routes are `GET /books`, `/books/:bookId/units`, `/books/:bookId/units/:unitId/tracks?page=1&size=20`, and `/books/:bookId/units/:unitId/tracks/:trackId/playback`, each with `studentId`. Playback checks scope, expiry, URL protocol and track identity. Responses use `Cache-Control: no-store`. Browser players cancel/stall-stop old playback when student, book, unit, page or track changes; expired links require obtaining a new link.

## State and scheduling

Cards are shared across books by normalized word plus normalized meaning key. Lexarbor owns content identity; changed meaning text represents a new card, while deleted meanings do not delete history. All unlearned meanings of a new word are issued as a batch; counts are by word, cards and attempts by meaning. New questions are English-to-Chinese. Eligible reviews randomize English-to-Chinese, Chinese-to-English and hidden-letter recall. Hidden letters preserve separators and initial letters. Question payloads omit provider IDs, correct answers and hidden letters until grading. Chinese-to-English and hidden-letter pronunciation is locked until grading, including wrong or unknown answers.

FSRS-6 uses the 21 fixed py-fsrs 6.3.2 default parameters, retention 0.9, learning steps 1/10 minutes, relearning 10 minutes, no fuzz, bankers-rounded intervals and maximum 36,500 days. Wrong/unknown grades Again; correct slow answers grade Hard (8 seconds choice, 15 seconds hidden letters); other correct answers grade Good. Stability thresholds are 7 days familiar and 21 days mastered, only in Review. Vocabulary size counts distinct mastered words, not meanings and not estimated real-world vocabulary.

First grading commits the card, immutable attempt, numerical before/after review log and plan-day progress in one transaction. Duplicate submissions replay the saved first answer without another FSRS step, and grading uses saved questions during catalog outages. Issued questions expire after 30 minutes. Review selects due cards across books, using their latest issued content location, including cards left by old plans. Independent review stores a null plan reference and never creates a plan day. Only in-scope daily reviews count toward that day's requirements. Extra study requires a completed day. Exhausted current scope completes the plan.

A teacher can create a teacher-controlled plan, then associate it with a vocabulary check-in homework through the vocabulary page. The homework boundary is `POST /api/v1/homework/vocabulary-plan` with an idempotent operation ID and `{ studentId, planId }` items. Homework stores only the reference; its owner queries vocabulary statistics. The two-step UI intentionally reports homework assignment errors without pretending the already-created plan was rolled back, and provides a repeatable assignment action.

Error-prone reporting distinguishes actual attempts and Review-to-Relearning transitions from absent history. It returns the state/attempt coverage start and marks incomplete 30-day histories rather than manufacturing zero forgetting counts.

## Network limits and tests

Each Lexarbor request is bounded to five seconds, refuses redirects, omits credentials, and caps response bodies at 2 MB. Catalog enumeration caps pagination at 200 calls. Question batch generation and due-card traversal also share a 20-second deadline. Textbook response shapes, pagination counts, scope and signed-link expiries are checked; upstream private error bodies are not exposed.

Tests are in `apps/server/test/vocabulary*.test.ts` and `fixtures/fsrs-vectors.json`: the 60 numerical source fixtures, scheduler immutability, state transitions, version conflicts, active uniqueness, duplicate scoring, offline grading, plan-free review, failed-start atomicity and readonly textbook projection. They are provided for the integration owner to execute; no builds, tests, linters or formatters were run by this slice.

Deliberate operational boundaries: directory/playback require a real deployed Lexarbor instance and playable URLs with appropriate browser CORS; deployment and external-product configuration/data are not replaced by this migration. Catalog reads are bounded and explicitly refuse scopes exceeding the transport cap. Historical datasets are not migrated from the source repository.
