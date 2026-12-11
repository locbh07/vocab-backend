# Vocabulary review Quiz

The review tab on `/learning-today` uses the existing vocabulary Quiz UI with
due vocabulary from `GET /learning/reviews`. Each round contains at most 20
distinct due words. Distractors come from the due words and the vocabulary
collection; answering the same word again requires it to become due again.

Each vocabulary item in `/learning/reviews` now also includes:

- `reviewStage`: current legacy mastery stage (0–5).
- `correctReviewsRemaining`: `max(0, 5 - reviewStage)`, the minimum additional
  correct reviews needed if no subsequent answer is wrong.

These fields are additive in both the array response and `includeMeta=1` items.
No database migration is required.

Each answer uses the existing authenticated `POST /learning/review-result`:
`{ vocabId, rating: 3, mode: "quiz" }` for correct answers, or `rating: 1` for
wrong answers/timeouts. The UI waits for saving before advancing and offers a
retry if saving fails. Completed answers count even if the round is exited.

The existing server policy remains authoritative: correct answers add one stage,
wrong answers subtract one (floor 0), and stage 5 marks the word mastered. A word
at stage 1 after initial learning needs four more correct reviews with no errors.
FSRS determines the next review time from the word's history. The required count
is a product progress threshold, not a guarantee of permanent human memory.
