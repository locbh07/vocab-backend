import { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { prisma } from '../lib/prisma';
import { dateOnly } from '../lib/http';
import { resolveRequestLanguage, overlayVocabularyTranslations, overlayVocabularyMeanings } from '../lib/contentTranslation';
import { toFsrsCard, gradeReview, buildPreviewResponse, type SrsRating } from '../lib/srs';
import { BADGE_CATALOG, type BadgeCategory } from '../lib/badges';
import { computeUnifiedStreak } from '../lib/streak';
import { awardXp, getXp } from '../lib/xp';
import { requireUser } from '../middleware/userGuard';

// Flat per-review XP, deliberately not scaled by rating (Again/Hard/Good/Easy) so
// mis-rating for points isn't incentivized. Sized against the arcade scale: XP_BY_MODE
// (learningGame.ts) is 12-18 per full session, with `correctCount * 2` as its
// per-question baseline before speed/accuracy/mode bonuses -- 2 XP/review mirrors that
// baseline component for the equivalent of one graded item.
const FLAT_REVIEW_XP = 2;

type ReviewRatingInput = {
  rating: unknown;
  remembered: unknown;
  correct?: unknown;
  score?: unknown;
  maxScore?: unknown;
};

function numberOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function resolveReviewRating(input: ReviewRatingInput): {
  rating: SrsRating;
  score: number | null;
  maxScore: number | null;
} {
  const remembered =
    typeof input.remembered === 'boolean'
      ? input.remembered
      : typeof input.correct === 'boolean'
        ? input.correct
        : null;
  const score = numberOrNull(input.score);
  const maxScore = numberOrNull(input.maxScore);

  if (score != null && maxScore != null && maxScore > 0) {
    if (remembered === false) {
      return { rating: 1, score, maxScore };
    }
    if (maxScore <= 1) {
      return { rating: remembered ? 3 : 1, score, maxScore };
    }

    const ratio = clamp01(score / maxScore);
    if (ratio < 0.35) return { rating: 1, score, maxScore };
    if (ratio < 0.7) return { rating: 2, score, maxScore };
    if (ratio < 0.95) return { rating: 3, score, maxScore };
    return { rating: 4, score, maxScore };
  }

  if (remembered === true) return { rating: 3, score: null, maxScore: null };
  if (remembered === false) return { rating: 1, score: null, maxScore: null };

  const rating = Number(input.rating) as SrsRating;
  return { rating, score: null, maxScore: null };
}

const JLPT_LEVELS = ['ALL', 'N5', 'N4', 'N3', 'N2', 'N1'] as const;
type JlptLevel = (typeof JLPT_LEVELS)[number];
type VocabTrack = 'core' | 'book';

type VocabScope = {
  track: VocabTrack;
  topicPrefix: string | null;
  sourceBook: string | null;
  sourceUnit: string | null;
};

function normalizeVocabTrack(value: unknown): VocabTrack {
  const track = String(value || 'core').trim().toLowerCase();
  return track === 'book' ? 'book' : 'core';
}

function normalizeOptionalText(value: unknown): string | null {
  const text = String(value || '').trim();
  return text.length ? text : null;
}

function buildScopeFromQuery(query: Request['query']): VocabScope {
  const track = normalizeVocabTrack(query.track);
  const topicPrefix = normalizeOptionalText(query.topicPrefix);
  const sourceBook = normalizeOptionalText(query.sourceBook);
  const sourceUnit = normalizeOptionalText(query.sourceUnit);

  if (track === 'book') {
    return {
      track: 'book',
      topicPrefix: null,
      sourceBook,
      sourceUnit,
    };
  }

  return {
    track: 'core',
    topicPrefix,
    sourceBook: null,
    sourceUnit: null,
  };
}

function buildScopeFromPlan(plan: any): VocabScope {
  const track = normalizeVocabTrack(plan?.track);
  const topicPrefix = normalizeOptionalText(plan?.topic_prefix);
  const sourceBook = normalizeOptionalText(plan?.source_book);
  const sourceUnit = normalizeOptionalText(plan?.source_unit);

  if (track === 'book') {
    return {
      track: 'book',
      topicPrefix: null,
      sourceBook,
      sourceUnit,
    };
  }

  return {
    track: 'core',
    topicPrefix,
    sourceBook: null,
    sourceUnit: null,
  };
}

function buildVocabularyScopeWhere(scope: VocabScope) {
  if (scope.track === 'book') {
    return {
      track: 'book',
      ...(scope.sourceBook ? { source_book: scope.sourceBook } : {}),
      ...(scope.sourceUnit ? { source_unit: scope.sourceUnit } : {}),
    };
  }
  if (scope.topicPrefix) {
    return {
      track: 'core',
      topic: { startsWith: scope.topicPrefix },
    };
  }
  return {
    track: 'core',
    core_order: { not: null },
  };
}

function formatLocalDateKey(dateValue: Date): string {
  const d = dateOnly(dateValue);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

type KanjiTodayCacheEntry = {
  ts: number;
  payload: {
    plan: KanjiLearningPlan | null;
    newKanji: ReturnType<typeof mapKanjiLearningItem>[];
    reviewKanji: ReturnType<typeof mapKanjiLearningItem>[];
  };
};

const KANJI_TODAY_CACHE_TTL_MS = 15_000;
const kanjiTodayCacheByUser = new Map<number, KanjiTodayCacheEntry>();

function readKanjiTodayCache(userId: number) {
  const entry = kanjiTodayCacheByUser.get(userId);
  if (!entry) return null;
  if (Date.now() - entry.ts > KANJI_TODAY_CACHE_TTL_MS) {
    kanjiTodayCacheByUser.delete(userId);
    return null;
  }
  return entry.payload;
}

function writeKanjiTodayCache(
  userId: number,
  payload: {
    plan: KanjiLearningPlan | null;
    newKanji: ReturnType<typeof mapKanjiLearningItem>[];
    reviewKanji: ReturnType<typeof mapKanjiLearningItem>[];
  },
) {
  kanjiTodayCacheByUser.set(userId, {
    ts: Date.now(),
    payload,
  });
}

function invalidateKanjiTodayCache(userId: number) {
  kanjiTodayCacheByUser.delete(userId);
}

export function createLearningRouter() {
  const router = Router();

  router.post('/plan', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const targetMonths = Number(req.query.targetMonths);
    const scope = buildScopeFromQuery(req.query);
    if (!Number.isFinite(targetMonths) || targetMonths <= 0) {
      return res.status(400).json({ message: 'Invalid targetMonths' });
    }

    if (scope.track === 'book' && !scope.sourceBook) {
      return res.status(400).json({ message: 'sourceBook is required when track=book' });
    }

    const totalWords = await prisma.vocabulary.count({ where: buildVocabularyScopeWhere(scope) });

    await prisma.userLearningPlan.updateMany({
      where: { user_id: BigInt(userId), is_active: 1 },
      data: { is_active: 0 },
    });

    const start = new Date();
    const target = new Date(start);
    target.setMonth(target.getMonth() + targetMonths);
    const daily = Math.ceil(totalWords / (targetMonths * 30));

    await prisma.userLearningPlan.create({
      data: {
        user_id: BigInt(userId),
        total_words: totalWords,
        target_months: targetMonths,
        topic_prefix: scope.topicPrefix,
        track: scope.track,
        source_book: scope.sourceBook,
        source_unit: scope.sourceUnit,
        start_date: start,
        target_date: target,
        daily_new_words: daily,
        is_active: 1,
      },
    });

    const active = await getActivePlan(userId);
    return res.json(active);
  });

  router.get('/activePlan', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    return res.json(await getActivePlan(userId));
  });

  router.put('/plan/daily-limit', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const dailyLimit = Number(req.body?.dailyLimit);
    if (!Number.isFinite(dailyLimit) || dailyLimit <= 0) {
      return res.status(400).json({ message: 'Invalid dailyLimit' });
    }

    const plan = await getActivePlan(userId);
    if (!plan) return res.status(404).json({ message: 'No active plan found' });

    await prisma.userLearningPlan.update({
      where: { id: plan.id },
      data: { daily_new_words: dailyLimit },
    });

    return res.json(await getActivePlan(userId));
  });

  router.get('/new-words', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const language = resolveRequestLanguage(req);
    const plan = await getActivePlan(userId);
    if (!plan?.daily_new_words || plan.daily_new_words <= 0) return res.json([]);

    const [usedRow] = await prisma.$queryRaw<Array<{ total: bigint }>>`
      SELECT COUNT(DISTINCT vocab_id) AS total
      FROM user_review_log
      WHERE user_id = ${BigInt(userId)}
        AND mode = 'new'
        AND DATE(review_time) = CURRENT_DATE
    `;
    const used = Number(usedRow?.total || 0n);
    const remaining = plan.daily_new_words - used;
    if (remaining <= 0) return res.json([]);

    const scope = buildScopeFromPlan(plan);
    const orderBy =
      scope.track === 'core'
        ? ([{ core_order: 'asc' }, { id: 'asc' }] as const)
        : ([{ source_book: 'asc' }, { source_unit: 'asc' }, { id: 'asc' }] as const);

    let rows = await prisma.vocabulary.findMany({
      where: {
        ...buildVocabularyScopeWhere(scope),
        vocabProgress: { none: { user_id: BigInt(userId) } },
      },
      orderBy: orderBy as any,
      take: remaining,
    });

    if (rows.length < remaining) {
      const shortfall = remaining - rows.length;
      
      let fallbackOrderSql = "ORDER BY p.last_reviewed_at ASC NULLS FIRST, v.id ASC";
      if (scope.track === 'core') {
        fallbackOrderSql = "ORDER BY p.last_reviewed_at ASC NULLS FIRST, v.core_order ASC, v.id ASC";
      } else if (scope.track === 'book') {
        fallbackOrderSql = "ORDER BY p.last_reviewed_at ASC NULLS FIRST, v.source_book ASC, v.source_unit ASC, v.id ASC";
      }

      const conditions: string[] = ["v.track = '" + scope.track + "'"];
      if (scope.track === 'core' && scope.topicPrefix) {
        conditions.push("v.topic LIKE '" + scope.topicPrefix + "''");
      } else if (scope.track === 'core') {
        conditions.push("v.core_order IS NOT NULL");
      } else if (scope.track === 'book') {
        if (scope.sourceBook) conditions.push("v.source_book = '" + scope.sourceBook + "'");
        if (scope.sourceUnit) conditions.push("v.source_unit = '" + scope.sourceUnit + "'");
      }
      const whereSql = conditions.length > 0 ? 'AND ' + conditions.join(' AND ') : '';

      const extraRows = await prisma.$queryRawUnsafe<Array<{ id: bigint }>>(
        "SELECT v.id \r\n" +
        "FROM vocabulary v \r\n" +
        "JOIN user_vocab_progress p ON p.vocab_id = v.id AND p.user_id = $1 \r\n" +
        "WHERE v.id NOT IN ( \r\n" +
        "  SELECT vocab_id FROM user_review_log \r\n" +
        "  WHERE user_id = $1 AND mode = 'new' AND DATE(review_time) = CURRENT_DATE \r\n" +
        ") \r\n" + whereSql + "\r\n" + fallbackOrderSql + "\r\n" + "LIMIT $2",
        BigInt(userId), shortfall
      );

      if (extraRows.length > 0) {
        const extraIds = extraRows.map((r) => r.id);
        const extraWords = await prisma.vocabulary.findMany({
          where: { id: { in: extraIds } }
        });
        const orderMap = new Map(extraIds.map((id, idx) => [String(id), idx]));
        extraWords.sort((a, b) => (orderMap.get(String(a.id)) ?? 0) - (orderMap.get(String(b.id)) ?? 0));
        rows = rows.concat(extraWords as any);
      }
    }

    const translatedRows = await overlayVocabularyTranslations(rows, language);
    return res.json(translatedRows);
  });

  router.get('/reviews', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const language = resolveRequestLanguage(req);
    const includeMeta = ['1', 'true'].includes(String(req.query.includeMeta || '').toLowerCase());
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(500, Math.floor(requestedLimit)))
      : null;
    // Compare precise instants in SQL so sub-day FSRS intervals are not returned early.
    // The optional limit lets interactive clients fetch a bounded working set while
    // preserving the legacy unbounded response for existing API consumers.
    const dueRowsPromise = limit
      ? prisma.$queryRaw<Array<{ vocab_id: bigint; stage: number }>>`
          SELECT vocab_id, stage
          FROM user_vocab_progress
          WHERE user_id = ${BigInt(userId)}
            AND is_mastered = 0
            AND next_review_date <= NOW()
          ORDER BY next_review_date ASC
          LIMIT ${limit}
        `
      : prisma.$queryRaw<Array<{ vocab_id: bigint; stage: number }>>`
          SELECT vocab_id, stage
          FROM user_vocab_progress
          WHERE user_id = ${BigInt(userId)}
            AND is_mastered = 0
            AND next_review_date <= NOW()
          ORDER BY next_review_date ASC
        `;
    const totalDuePromise = includeMeta
      ? prisma.$queryRaw<Array<{ total: bigint }>>`
          SELECT COUNT(*)::bigint AS total
          FROM user_vocab_progress
          WHERE user_id = ${BigInt(userId)}
            AND is_mastered = 0
            AND next_review_date <= NOW()
        `
      : Promise.resolve(null);
    const [dueRows, totalDueRows] = await Promise.all([dueRowsPromise, totalDuePromise]);
    const ids = dueRows.map((p) => p.vocab_id);
    const totalDue = includeMeta ? Number(totalDueRows?.[0]?.total || 0n) : 0;
    if (!ids.length) {
      return res.json(includeMeta
        ? { items: [], totalDue, batchSize: limit || 0, hasMore: false }
        : []);
    }
    const words = await prisma.vocabulary.findMany({ where: { id: { in: ids } } });
    const stages = new Map(dueRows.map((row) => [String(row.vocab_id), Number(row.stage) || 0]));
    const translatedWords = (await overlayVocabularyTranslations(words, language)).map((word) => ({
      ...word,
      reviewStage: stages.get(String(word.id)) || 0,
      correctReviewsRemaining: Math.max(0, 5 - (stages.get(String(word.id)) || 0)),
    }));
    return res.json(includeMeta
      ? {
          items: translatedWords,
          totalDue,
          batchSize: limit || translatedWords.length,
          hasMore: totalDue > translatedWords.length,
        }
      : translatedWords);
  });

  router.get('/today', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const language = resolveRequestLanguage(req);
    const endDate = req.query.endDate ? new Date(String(req.query.endDate)) : dateOnly(new Date());
    const startDate = req.query.startDate
      ? new Date(String(req.query.startDate))
      : new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() - 6);

    const rows = await prisma.$queryRaw<
      Array<{
        word_id: bigint;
        surface: string | null;
        reading: string | null;
        meaning: string | null;
        learned_at: Date | null;
        status: string;
        stage: number | null;
      }>
    >`
      SELECT
        p.vocab_id AS word_id,
        v.word_ja AS surface,
        v.word_hira_kana AS reading,
        v.word_vi AS meaning,
        p.first_seen_date AS learned_at,
        CASE WHEN p.is_mastered = 1 THEN 'mastered' ELSE 'in_progress' END AS status,
        p.stage AS stage
      FROM user_vocab_progress p
      JOIN vocabulary v ON v.id = p.vocab_id
      WHERE p.user_id = ${BigInt(userId)}
        AND p.first_seen_date >= ${dateOnly(startDate)}
        AND p.first_seen_date <= ${dateOnly(endDate)}
      ORDER BY COALESCE(p.last_reviewed_at, p.first_seen_date) DESC NULLS LAST, p.first_seen_date DESC, p.vocab_id ASC
    `;

    const meaningMap = await overlayVocabularyMeanings(
      rows.map((row) => ({ id: row.word_id, meaning: row.meaning })),
      language,
    );
    const items = rows.map((row: any) => ({
      wordId: Number(row.word_id),
      surface: row.surface,
      reading: row.reading,
      meaning: meaningMap.get(String(row.word_id)) ?? row.meaning,
      learnedAt: row.learned_at,
      status: row.status,
      stage: row.stage,
    }));
    return res.json({
      date: formatLocalDateKey(endDate),
      items,
      total: items.length,
    });
  });

  router.get('/quiz/plan', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const language = resolveRequestLanguage(req);
    const batchSize = 5;
    const learned = await prisma.userVocabProgress.count({ where: { user_id: BigInt(userId) } });
    const plannedSessions = Math.min(Math.max(1 + Math.floor(learned / 50), 1), 10);
    const today = dateOnly(new Date());
    const completed = await prisma.quizSession.count({
      where: { user_id: BigInt(userId), session_date: today },
    });
    const remaining = Math.max(plannedSessions - completed, 0);

    let nextSession: {
      sessionIndex: number;
      items: Array<{ wordId: number; surface: string | null; reading: string | null; meaning: string | null }>;
    } | null = null;
    if (remaining > 0) {
      const rows = await prisma.$queryRaw<
        Array<{ word_id: bigint; surface: string | null; reading: string | null; meaning: string | null }>
      >`
        SELECT p.vocab_id AS word_id, v.word_ja AS surface, v.word_hira_kana AS reading, v.word_vi AS meaning
        FROM user_vocab_progress p
        JOIN vocabulary v ON v.id = p.vocab_id
        WHERE p.user_id = ${BigInt(userId)}
          AND p.vocab_id NOT IN (
            SELECT qsi.vocab_id
            FROM quiz_session_item qsi
            JOIN quiz_session qs ON qs.id = qsi.session_id
            WHERE qs.user_id = ${BigInt(userId)}
              AND qs.session_date = ${today}
          )
        ORDER BY p.last_reviewed_at DESC NULLS LAST, p.vocab_id ASC
        LIMIT ${batchSize}
      `;
      const meaningMap = await overlayVocabularyMeanings(
        rows.map((r) => ({ id: r.word_id, meaning: r.meaning })),
        language,
      );
      nextSession = {
        sessionIndex: completed + 1,
        items: rows.map((r: any) => ({
          wordId: Number(r.word_id),
          surface: r.surface,
          reading: r.reading,
          meaning: meaningMap.get(String(r.word_id)) ?? r.meaning,
        })),
      };
    }

    return res.json({
      batchSize,
      plannedSessions,
      completedSessionsToday: completed,
      remainingSessionsToday: remaining,
      nextSession,
    });
  });

  router.post('/quiz/session/start', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const sessionIndex = Number(req.body?.sessionIndex);
    if (!Number.isFinite(sessionIndex)) {
      return res.status(400).json({ message: 'Invalid sessionIndex' });
    }
    const language = resolveRequestLanguage(req);
    const batchSize = 5;
    const today = dateOnly(new Date());

    let session = await prisma.quizSession.findFirst({
      where: { user_id: BigInt(userId), session_date: today, session_index: sessionIndex },
    });

    if (!session) {
      session = await prisma.quizSession.create({
        data: {
          user_id: BigInt(userId),
          session_date: today,
          session_index: sessionIndex,
          batch_size: batchSize,
          created_at: new Date(),
        },
      });

      const rows = await prisma.$queryRaw<Array<{ word_id: bigint }>>`
        SELECT p.vocab_id AS word_id
        FROM user_vocab_progress p
        WHERE p.user_id = ${BigInt(userId)}
          AND p.vocab_id NOT IN (
            SELECT qsi.vocab_id
            FROM quiz_session_item qsi
            JOIN quiz_session qs ON qs.id = qsi.session_id
            WHERE qs.user_id = ${BigInt(userId)}
              AND qs.session_date = ${today}
          )
        ORDER BY p.last_reviewed_at DESC NULLS LAST, p.vocab_id ASC
        LIMIT ${batchSize}
      `;
      for (let i = 0; i < rows.length; i += 1) {
        await prisma.quizSessionItem.create({
          data: {
            session_id: session.id,
            vocab_id: rows[i].word_id,
            item_order: i + 1,
            created_at: new Date(),
          },
        });
      }
    }

    const words = await prisma.$queryRaw<
      Array<{ word_id: bigint; surface: string | null; reading: string | null; meaning: string | null }>
    >`
      SELECT qsi.vocab_id AS word_id, v.word_ja AS surface, v.word_hira_kana AS reading, v.word_vi AS meaning
      FROM quiz_session_item qsi
      JOIN vocabulary v ON v.id = qsi.vocab_id
      WHERE qsi.session_id = ${session.id}
      ORDER BY qsi.item_order ASC
    `;

    const meaningMap = await overlayVocabularyMeanings(
      words.map((w) => ({ id: w.word_id, meaning: w.meaning })),
      language,
    );

    return res.json({
      sessionId: Number(session.id),
      batchSize,
      items: words.map((w: any) => ({
        wordId: Number(w.word_id),
        surface: w.surface,
        reading: w.reading,
        meaning: meaningMap.get(String(w.word_id)) ?? w.meaning,
      })),
    });
  });

  router.post('/review-result', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const vocabId = Number(req.body?.vocabId);
    const resolvedReview = resolveReviewRating(req.body || {});
    const rating = resolvedReview.rating;
    const mode = String(req.body?.mode || 'review');
    if (!Number.isFinite(vocabId) || ![1, 2, 3, 4].includes(rating)) {
      return res.status(400).json({ message: 'Invalid vocabId or rating' });
    }

    const current = await prisma.userVocabProgress.findUnique({
      where: { user_id_vocab_id: { user_id: BigInt(userId), vocab_id: BigInt(vocabId) } },
    });
    const plan = current?.plan_id ? null : await getActivePlan(userId);

    const now = new Date();
    const firstSeen = current?.first_seen_date || dateOnly(now);
    const card = toFsrsCard(
      {
        stability: current?.stability,
        difficulty: current?.difficulty,
        reps: current?.reps,
        lapses: current?.lapses,
        state: current?.state,
        learningSteps: current?.learning_steps,
        dueAt: current?.next_review_date,
        lastReviewedAt: current?.last_reviewed_at,
      },
      now,
    );
    const graded = gradeReview({ card, rating, now, previousStage: current?.stage ?? 0 });

    await prisma.$transaction([
      prisma.userVocabProgress.upsert({
        where: { user_id_vocab_id: { user_id: BigInt(userId), vocab_id: BigInt(vocabId) } },
        create: {
          user_id: BigInt(userId),
          vocab_id: BigInt(vocabId),
          plan_id: plan?.id || null,
          stage: graded.legacyStage,
          next_review_date: graded.fsrs.dueAt,
          last_reviewed_at: graded.fsrs.lastReviewedAt,
          times_reviewed: 1,
          last_result: graded.legacyResult,
          is_mastered: graded.legacyIsMastered ? 1 : 0,
          first_seen_date: firstSeen,
          stability: graded.fsrs.stability,
          difficulty: graded.fsrs.difficulty,
          reps: graded.fsrs.reps,
          lapses: graded.fsrs.lapses,
          state: graded.fsrs.state,
          learning_steps: graded.fsrs.learningSteps,
          last_rating: graded.lastRating,
        },
        update: {
          plan_id: current?.plan_id || plan?.id || null,
          stage: graded.legacyStage,
          next_review_date: graded.fsrs.dueAt,
          last_reviewed_at: graded.fsrs.lastReviewedAt,
          times_reviewed: (current?.times_reviewed || 0) + 1,
          last_result: graded.legacyResult,
          is_mastered: graded.legacyIsMastered ? 1 : 0,
          first_seen_date: firstSeen,
          stability: graded.fsrs.stability,
          difficulty: graded.fsrs.difficulty,
          reps: graded.fsrs.reps,
          lapses: graded.fsrs.lapses,
          state: graded.fsrs.state,
          learning_steps: graded.fsrs.learningSteps,
          last_rating: graded.lastRating,
        },
      }),
      prisma.$executeRaw`
        INSERT INTO user_review_log (user_id, vocab_id, review_time, result, rating, mode, review_score, review_max_score)
        VALUES (
          ${BigInt(userId)},
          ${BigInt(vocabId)},
          ${now},
          ${graded.legacyResult},
          ${graded.lastRating},
          ${mode},
          ${resolvedReview.score},
          ${resolvedReview.maxScore}
        )
      `,
    ]);

    res.json('OK');

    // XP is additive and non-critical. Keep the review endpoint responsive by
    // completing the grade write before responding, then updating the shared ledger
    // in the background.
    void awardXp(userId, FLAT_REVIEW_XP).catch((error) => {
      console.error('awardXp failed for review-result', { userId, error });
    });
    return;
  });

  router.get('/review-preview', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const vocabId = Number(req.query.vocabId);
    if (!Number.isFinite(vocabId)) {
      return res.status(400).json({ message: 'Invalid vocabId' });
    }
    const current = await prisma.userVocabProgress.findUnique({
      where: { user_id_vocab_id: { user_id: BigInt(userId), vocab_id: BigInt(vocabId) } },
    });
    const now = new Date();
    const card = toFsrsCard(
      {
        stability: current?.stability,
        difficulty: current?.difficulty,
        reps: current?.reps,
        lapses: current?.lapses,
        state: current?.state,
        learningSteps: current?.learning_steps,
        dueAt: current?.next_review_date,
        lastReviewedAt: current?.last_reviewed_at,
      },
      now,
    );
    return res.json(buildPreviewResponse(card, now));
  });

  router.post('/kanji/plan', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const targetMonths = Number(req.query.targetMonths ?? req.body?.targetMonths ?? 6);
    const jlptLevel = normalizeJlptLevel(req.query.jlptLevel ?? req.body?.jlptLevel ?? 'ALL');
    if (!Number.isFinite(targetMonths) || targetMonths <= 0) {
      return res.status(400).json({ message: 'Invalid targetMonths' });
    }
    await ensureKanjiLearningTables();

    const totalKanji = await countKanjiByJlptLevel(jlptLevel);
    if (totalKanji <= 0) {
      return res.status(400).json({ message: 'No kanji found for this level. Build kanji dataset first.' });
    }

    const userBigId = BigInt(userId);
    const start = dateOnly(new Date());
    const target = dateOnly(new Date(start));
    target.setMonth(target.getMonth() + targetMonths);
    const daily = Math.max(1, Math.ceil(totalKanji / (targetMonths * 30)));

    await prisma.$executeRawUnsafe(
      `
        UPDATE user_kanji_learning_plan
        SET is_active = 0, updated_at = NOW()
        WHERE user_id = $1
          AND is_active = 1
      `,
      userBigId,
    );

    await prisma.$queryRawUnsafe(
      `
        INSERT INTO user_kanji_learning_plan (
          user_id, total_kanji, target_months, jlpt_level, start_date, target_date, daily_new_kanji, is_active, created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, 1, NOW(), NOW())
      `,
      userBigId,
      totalKanji,
      Math.floor(targetMonths),
      jlptLevel,
      start,
      target,
      daily,
    );

    const activePlan = await getActiveKanjiPlan(userId);
    if (activePlan?.id) {
      await rebuildKanjiPlanItemsForPlan(userId, activePlan);
    }
    invalidateKanjiTodayCache(userId);
    return res.json(activePlan);
  });

  router.get('/kanji/activePlan', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    await ensureKanjiLearningTables();
    return res.json(await getActiveKanjiPlan(userId));
  });

  router.put('/kanji/plan/daily-limit', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const dailyLimit = Number(req.body?.dailyLimit);
    if (!Number.isFinite(dailyLimit) || dailyLimit <= 0) {
      return res.status(400).json({ message: 'Invalid dailyLimit' });
    }

    await ensureKanjiLearningTables();
    const plan = await getActiveKanjiPlan(userId);
    if (!plan) return res.status(404).json({ message: 'No active plan found' });

    const start = dateOnly(new Date());

    await prisma.$executeRawUnsafe(
      `
        UPDATE user_kanji_learning_plan
        SET daily_new_kanji = $1, start_date = $2, updated_at = NOW()
        WHERE id = $3
      `,
      dailyLimit,
      start,
      BigInt(plan.id),
    );

    const updatedPlan = await getActiveKanjiPlan(userId);
    if (updatedPlan?.id) {
      await rebuildKanjiPlanItemsForPlan(userId, updatedPlan);
    }
    invalidateKanjiTodayCache(userId);

    return res.json(updatedPlan);
  });

  router.get('/kanji/count', async (req: Request, res: Response) => {
    const jlptLevel = normalizeJlptLevel(req.query.jlptLevel ?? 'ALL');
    await ensureKanjiLearningTables();
    const total = await countKanjiByJlptLevel(jlptLevel);
    return res.json({ jlptLevel, total });
  });

  router.get('/kanji/new', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    await ensureKanjiLearningTables();
    const plan = await getActiveKanjiPlan(userId);
    if (!plan?.dailyNewKanji || plan.dailyNewKanji <= 0) return res.json([]);
    await ensureKanjiPlanItemsForPlan(userId, plan);
    const rows = await listScheduledNewKanjiRows(userId, plan);
    return res.json(rows.map(mapKanjiLearningItem));
  });

  router.get('/kanji/reviews', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    await ensureKanjiLearningTables();

    const rows = await listDueKanjiRows(userId);
    return res.json(rows.map(mapKanjiLearningItem));
  });

  router.get('/kanji/progress-map', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const chars = String(req.query.chars || '')
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    if (chars.length === 0) return res.json({});
    await ensureKanjiLearningTables();

    const rows = await prisma.$queryRawUnsafe<
      Array<{ kanji_char: string; stage: number; is_mastered: number; next_review_date: Date | null }>
    >(
      `
        SELECT kanji_char, stage, is_mastered, next_review_date
        FROM user_kanji_progress
        WHERE user_id = $1 AND kanji_char = ANY($2::text[])
      `,
      BigInt(userId),
      chars,
    );

    const map: Record<string, { stage: number; isMastered: boolean; nextReviewDate: string | null }> = {};
    for (const row of rows) {
      map[row.kanji_char] = {
        stage: Number(row.stage) || 0,
        isMastered: Number(row.is_mastered) === 1,
        nextReviewDate: row.next_review_date ? new Date(row.next_review_date).toISOString() : null,
      };
    }
    return res.json(map);
  });

  router.get('/kanji/today', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    await ensureKanjiLearningTables();

    const cached = readKanjiTodayCache(userId);
    if (cached) {
      return res.json(cached);
    }

    const plan = await getActiveKanjiPlan(userId);
    const reviewPromise = listDueKanjiRows(userId);
    if (!plan?.dailyNewKanji || plan.dailyNewKanji <= 0) {
      const reviewRows = await reviewPromise;
      const payload = {
        plan: plan || null,
        newKanji: [],
        reviewKanji: reviewRows.map(mapKanjiLearningItem),
      };
      writeKanjiTodayCache(userId, payload);
      return res.json(payload);
    }

    await ensureKanjiPlanItemsForPlan(userId, plan);
    const [newRows, reviewRows] = await Promise.all([
      listScheduledNewKanjiRows(userId, plan),
      reviewPromise,
    ]);

    const payload = {
      plan,
      newKanji: newRows.map(mapKanjiLearningItem),
      reviewKanji: reviewRows.map(mapKanjiLearningItem),
    };
    writeKanjiTodayCache(userId, payload);
    return res.json(payload);
  });

  router.post('/kanji/review-result', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const kanji = String(req.body?.kanji || '').trim();
    const resolvedReview = resolveReviewRating(req.body || {});
    const rating = resolvedReview.rating;
    const mode = String(req.body?.mode || 'review').trim() || 'review';
    if (!kanji || ![1, 2, 3, 4].includes(rating)) {
      return res.status(400).json({ message: 'Invalid kanji or rating' });
    }
    await ensureKanjiLearningTables();
    const plan = await getActiveKanjiPlan(userId);

    const now = new Date();
    const firstSeen = dateOnly(now);

    await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<
        Array<{
          id: bigint;
          stage: number | null;
          times_reviewed: number | null;
          is_mastered: number | null;
          plan_id: bigint | null;
          first_seen_date: Date | null;
          next_review_date: Date | null;
          last_reviewed_at: Date | null;
          stability: number | null;
          difficulty: number | null;
          reps: number | null;
          lapses: number | null;
          state: number | null;
          learning_steps: number | null;
        }>
      >(
        `
          SELECT id, stage, times_reviewed, is_mastered, plan_id, first_seen_date,
                 next_review_date, last_reviewed_at, stability, difficulty, reps, lapses, state, learning_steps
          FROM user_kanji_progress
          WHERE user_id = $1
            AND kanji_char = $2
          LIMIT 1
        `,
        BigInt(userId),
        kanji,
      );
      const current = rows[0] || null;
      const card = toFsrsCard(
        {
          stability: current?.stability,
          difficulty: current?.difficulty,
          reps: current?.reps,
          lapses: current?.lapses,
          state: current?.state,
          learningSteps: current?.learning_steps,
          dueAt: current?.next_review_date,
          lastReviewedAt: current?.last_reviewed_at,
        },
        now,
      );
      const graded = gradeReview({ card, rating, now, previousStage: Number(current?.stage ?? 0) });

      if (!current) {
        await tx.$executeRawUnsafe(
          `
            INSERT INTO user_kanji_progress (
              user_id, kanji_char, plan_id, stage, next_review_date, last_reviewed_at,
              times_reviewed, last_result, is_mastered, first_seen_date,
              stability, difficulty, reps, lapses, state, learning_steps, last_rating, created_at, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NOW(), NOW())
          `,
          BigInt(userId),
          kanji,
          plan?.id ? BigInt(plan.id) : null,
          graded.legacyStage,
          graded.fsrs.dueAt,
          graded.fsrs.lastReviewedAt,
          graded.legacyResult,
          graded.legacyIsMastered ? 1 : 0,
          firstSeen,
          graded.fsrs.stability,
          graded.fsrs.difficulty,
          graded.fsrs.reps,
          graded.fsrs.lapses,
          graded.fsrs.state,
          graded.fsrs.learningSteps,
          graded.lastRating,
        );
      } else {
        await tx.$executeRawUnsafe(
          `
            UPDATE user_kanji_progress
            SET
              plan_id = COALESCE(plan_id, $1),
              stage = $2,
              next_review_date = $3,
              last_reviewed_at = $4,
              times_reviewed = COALESCE(times_reviewed, 0) + 1,
              last_result = $5,
              is_mastered = CASE WHEN $6 = 1 THEN 1 ELSE 0 END,
              first_seen_date = COALESCE(first_seen_date, $7),
              stability = $8,
              difficulty = $9,
              reps = $10,
              lapses = $11,
              state = $12,
              learning_steps = $13,
              last_rating = $14,
              updated_at = NOW()
            WHERE id = $15
          `,
          plan?.id ? BigInt(plan.id) : null,
          graded.legacyStage,
          graded.fsrs.dueAt,
          graded.fsrs.lastReviewedAt,
          graded.legacyResult,
          graded.legacyIsMastered ? 1 : 0,
          firstSeen,
          graded.fsrs.stability,
          graded.fsrs.difficulty,
          graded.fsrs.reps,
          graded.fsrs.lapses,
          graded.fsrs.state,
          graded.fsrs.learningSteps,
          graded.lastRating,
          current.id,
        );
      }

      await tx.$executeRawUnsafe(
        `
          INSERT INTO user_kanji_review_log (
            user_id, kanji_char, review_time, result, rating, mode, review_score, review_max_score
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `,
        BigInt(userId),
        kanji,
        now,
        graded.legacyResult,
        graded.lastRating,
        mode,
        resolvedReview.score,
        resolvedReview.maxScore,
      );

      if (mode === 'new' && plan?.id) {
        await tx.$executeRawUnsafe(
          `
            UPDATE user_kanji_plan_item
            SET
              status = 'done',
              first_result = COALESCE(first_result, $1),
              reviewed_at = COALESCE(reviewed_at, $2),
              updated_at = NOW()
            WHERE user_id = $3
              AND plan_id = $4
              AND kanji_char = $5
          `,
          graded.legacyResult,
          now,
          BigInt(userId),
          BigInt(plan.id),
          kanji,
        );
      }
    });

    invalidateKanjiTodayCache(userId);

    res.json('OK');

    void awardXp(userId, FLAT_REVIEW_XP).catch((error) => {
      console.error('awardXp failed for kanji/review-result', { userId, error });
    });
    return;
  });

  router.get('/kanji/review-preview', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const kanji = String(req.query.kanji || '').trim();
    if (!kanji) {
      return res.status(400).json({ message: 'Invalid kanji' });
    }
    await ensureKanjiLearningTables();
    const rows = await prisma.$queryRawUnsafe<
      Array<{
        stability: number | null;
        difficulty: number | null;
        reps: number | null;
        lapses: number | null;
        state: number | null;
        learning_steps: number | null;
        next_review_date: Date | null;
        last_reviewed_at: Date | null;
      }>
    >(
      `SELECT stability, difficulty, reps, lapses, state, learning_steps, next_review_date, last_reviewed_at
       FROM user_kanji_progress WHERE user_id = $1 AND kanji_char = $2 LIMIT 1`,
      BigInt(userId),
      kanji,
    );
    const current = rows[0] || null;
    const now = new Date();
    const card = toFsrsCard(
      {
        stability: current?.stability,
        difficulty: current?.difficulty,
        reps: current?.reps,
        lapses: current?.lapses,
        state: current?.state,
        learningSteps: current?.learning_steps,
        dueAt: current?.next_review_date,
        lastReviewedAt: current?.last_reviewed_at,
      },
      now,
    );
    return res.json(buildPreviewResponse(card, now));
  });

  router.get('/kanji/dashboard', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    await ensureKanjiLearningTables();
    const userBigId = BigInt(userId);

    const [learnedKanji, masteredKanji] = await Promise.all([
      prisma.$queryRaw<Array<{ total: bigint }>>`
        SELECT COUNT(*)::bigint AS total
        FROM user_kanji_progress
        WHERE user_id = ${userBigId}
      `,
      prisma.$queryRaw<Array<{ total: bigint }>>`
        SELECT COUNT(*)::bigint AS total
        FROM user_kanji_progress
        WHERE user_id = ${userBigId}
          AND is_mastered = 1
      `,
    ]);

    const today = dateOnly(new Date());
    const rows = await prisma.$queryRaw<Array<{ study_date: Date; items: bigint }>>`
      SELECT DATE(review_time) AS study_date, COUNT(DISTINCT kanji_char) AS items
      FROM user_kanji_review_log
      WHERE user_id = ${userBigId}
      GROUP BY DATE(review_time)
      ORDER BY study_date DESC
      LIMIT 90
    `;
    const streakRows = await prisma.$queryRaw<Array<{ study_date: Date }>>`
      SELECT DATE(review_time) AS study_date
      FROM user_kanji_review_log
      WHERE user_id = ${userBigId}
      GROUP BY DATE(review_time)
      ORDER BY study_date ASC
    `;

    const recentStudyDays: Record<string, number> = {};
    let todayReviews = 0;
    for (const row of rows) {
      const key = formatLocalDateKey(row.study_date);
      const items = Number(row.items);
      recentStudyDays[key] = items;
      if (key === formatLocalDateKey(today)) todayReviews = items;
    }
    const longestStreak = calculateLongestStreakFromKeys(
      streakRows.map((row) => formatLocalDateKey(row.study_date)),
    );
    const streak = calculateCurrentStreakFromDayCounts(recentStudyDays);

    // Dùng CURRENT_DATE thay vì Date tính theo giờ local server — tránh lệch múi giờ
    // giữa server và DB khiến todayNewKanji đếm sai (xem ghi chú tương tự ở /dashboard).
    const [todayNewRow] = await prisma.$queryRaw<Array<{ total: bigint }>>`
      SELECT COUNT(DISTINCT kanji_char) AS total
      FROM user_kanji_review_log
      WHERE user_id = ${userBigId}
        AND mode = 'new'
        AND DATE(review_time) = CURRENT_DATE
    `;

    const [dueKanjiReviewsRow] = await prisma.$queryRaw<Array<{ total: bigint }>>`
      SELECT COUNT(*)::bigint AS total
      FROM user_kanji_progress
      WHERE user_id = ${userBigId}
        AND is_mastered = 0
        AND next_review_date <= NOW()
    `;

    const activePlan = await getActiveKanjiPlan(userId);

    return res.json({
      totalPlanKanji: activePlan?.totalKanji || 0,
      dailyNewKanji: activePlan?.dailyNewKanji || 0,
      learnedKanji: Number(learnedKanji?.[0]?.total || 0n),
      masteredKanji: Number(masteredKanji?.[0]?.total || 0n),
      inProgressKanji: Math.max(Number(learnedKanji?.[0]?.total || 0n) - Number(masteredKanji?.[0]?.total || 0n), 0),
      todayNewKanji: Number(todayNewRow?.total || 0n),
      todayReviews,
      dueKanjiReviews: Number(dueKanjiReviewsRow?.total || 0n),
      currentStreak: streak,
      longestStreak,
      recentStudyDays,
    });
  });

  router.get('/dashboard', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const scope = buildScopeFromQuery(req.query);
    const userBigId = BigInt(userId);

    const vocabWhere = buildVocabularyScopeWhere(scope);
    const [total, learned, mastered, activityRows, dueReviewsRows] = await Promise.all([
      prisma.vocabulary.count({ where: vocabWhere as any }),
      prisma.userVocabProgress.count({
        where: { user_id: userBigId, vocabulary: vocabWhere as any },
      }),
      prisma.userVocabProgress.count({
        where: { user_id: userBigId, is_mastered: 1, vocabulary: vocabWhere as any },
      }),
      // One history scan supplies the calendar, today's counts and all-time streak days.
      // Previously dashboard scanned user_review_log three separate times.
      prisma.$queryRaw<Array<{ study_date: Date; words: bigint; new_words: bigint; is_today: boolean }>>`
        SELECT
          DATE(review_time) AS study_date,
          COUNT(DISTINCT vocab_id) AS words,
          COUNT(DISTINCT vocab_id) FILTER (WHERE mode = 'new') AS new_words,
          DATE(review_time) = CURRENT_DATE AS is_today
        FROM user_review_log
        WHERE user_id = ${userBigId}
        GROUP BY DATE(review_time)
        ORDER BY study_date DESC
      `,
      prisma.$queryRaw<Array<{ total: bigint }>>`
        SELECT COUNT(*)::bigint AS total
        FROM user_vocab_progress
        WHERE user_id = ${userBigId}
          AND is_mastered = 0
          AND next_review_date <= NOW()
      `,
    ]);

    const recentStudyDays: Record<string, number> = {};
    let todayReviews = 0;
    let todayNewWords = 0;
    for (const [index, row] of activityRows.entries()) {
      const key = formatLocalDateKey(row.study_date);
      const words = Number(row.words);
      if (index < 60) recentStudyDays[key] = words;
      if (row.is_today) {
        todayReviews = words;
        todayNewWords = Number(row.new_words);
      }
    }
    const longestStreak = calculateLongestStreakFromKeys(
      activityRows.map((row) => formatLocalDateKey(row.study_date)),
    );
    const streak = calculateCurrentStreakFromDayCounts(recentStudyDays);

    return res.json({
      totalCoreWords: total,
      learnedWords: learned,
      masteredWords: mastered,
      inProgressWords: Math.max(learned - mastered, 0),
      progressPercent: total === 0 ? 0 : (learned * 100) / total,
      todayNewWords,
      todayReviews,
      dueReviews: Number(dueReviewsRows[0]?.total || 0n),
      currentStreak: streak,
      longestStreak,
      recentStudyDays,
    });
  });

  router.get('/activity-leaderboard', async (req: Request, res: Response) => {
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(20, Math.floor(requestedLimit)))
      : 5;

    await ensureKanjiLearningTables();

    // Rolling trailing-7-day activity count (not calendar week) so the board never
    // resets to empty and stays achievable for new users, unlike an all-time streak.
    const vocabRows = await prisma.$queryRaw<
      Array<{ user_id: bigint; full_name: string | null; weekly_reviews: bigint }>
    >`
      SELECT r.user_id, u.fullname AS full_name, COUNT(*)::bigint AS weekly_reviews
      FROM user_review_log r
      JOIN useraccount u ON u.id = r.user_id
      WHERE r.review_time >= NOW() - INTERVAL '7 days'
      GROUP BY r.user_id, u.fullname
      ORDER BY weekly_reviews DESC, u.fullname ASC
      LIMIT ${limit}
    `;

    const kanjiRows = await prisma.$queryRaw<
      Array<{ user_id: bigint; full_name: string | null; weekly_reviews: bigint }>
    >`
      SELECT r.user_id, u.fullname AS full_name, COUNT(*)::bigint AS weekly_reviews
      FROM user_kanji_review_log r
      JOIN useraccount u ON u.id = r.user_id
      WHERE r.review_time >= NOW() - INTERVAL '7 days'
      GROUP BY r.user_id, u.fullname
      ORDER BY weekly_reviews DESC, u.fullname ASC
      LIMIT ${limit}
    `;

    return res.json({
      limit,
      vocab: vocabRows.map((row, index) => ({
        rank: index + 1,
        userId: Number(row.user_id),
        fullName: String(row.full_name || `User ${row.user_id.toString()}`),
        weeklyReviews: Number(row.weekly_reviews || 0n),
      })),
      kanji: kanjiRows.map((row, index) => ({
        rank: index + 1,
        userId: Number(row.user_id),
        fullName: String(row.full_name || `User ${row.user_id.toString()}`),
        weeklyReviews: Number(row.weekly_reviews || 0n),
      })),
    });
  });

  router.get('/badges', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    await ensureKanjiLearningTables();
    const userBigId = BigInt(userId);

    const [
      vocabMastered,
      kanjiMasteredRows,
      vocabReviews,
      kanjiReviewsRows,
      streakSummary,
      existingUnlocks,
    ] = await Promise.all([
      prisma.userVocabProgress.count({ where: { user_id: userBigId, is_mastered: 1 } }),
      prisma.$queryRaw<Array<{ total: bigint }>>`
        SELECT COUNT(*)::bigint AS total FROM user_kanji_progress
        WHERE user_id = ${userBigId} AND is_mastered = 1
      `,
      prisma.userReviewLog.count({ where: { user_id: userBigId } }),
      prisma.$queryRaw<Array<{ total: bigint }>>`
        SELECT COUNT(*)::bigint AS total FROM user_kanji_review_log WHERE user_id = ${userBigId}
      `,
      computeUnifiedStreak(userId),
      prisma.userBadgeUnlock.findMany({ where: { user_id: userBigId } }),
    ]);

    const currentStreak = streakSummary.currentStreak;
    const kanjiMastered = Number(kanjiMasteredRows[0]?.total || 0n);
    const totalReviews = vocabReviews + Number(kanjiReviewsRows[0]?.total || 0n);

    const currentValueByCategory: Record<BadgeCategory, number> = {
      streak: currentStreak,
      vocab_mastery: vocabMastered,
      kanji_mastery: kanjiMastered,
      volume: totalReviews,
    };

    const unlockedKeys = new Set(existingUnlocks.map((u) => u.badge_key));
    const newlyMet = BADGE_CATALOG.filter(
      (b) => !unlockedKeys.has(b.key) && currentValueByCategory[b.category] >= b.threshold,
    );

    if (newlyMet.length > 0) {
      await prisma.userBadgeUnlock.createMany({
        data: newlyMet.map((b) => ({ user_id: userBigId, badge_key: b.key })),
        skipDuplicates: true,
      });
    }

    const finalUnlocks =
      newlyMet.length > 0
        ? await prisma.userBadgeUnlock.findMany({ where: { user_id: userBigId } })
        : existingUnlocks;
    const unlockedMap = new Map(finalUnlocks.map((u) => [u.badge_key, u.unlocked_at]));

    return res.json({
      badges: BADGE_CATALOG.map((b) => ({
        key: b.key,
        category: b.category,
        threshold: b.threshold,
        progress: currentValueByCategory[b.category],
        unlocked: unlockedMap.has(b.key),
        unlockedAt: unlockedMap.get(b.key) ?? null,
      })),
    });
  });

  router.get('/progress-summary', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    await ensureKanjiLearningTables();

    const [streakSummary, xp] = await Promise.all([
      computeUnifiedStreak(userId),
      getXp(userId),
    ]);

    return res.json({
      currentStreak: streakSummary.currentStreak,
      longestStreak: streakSummary.longestStreak,
      freezesAvailable: streakSummary.freezesAvailable,
      xp,
    });
  });

  router.get('/stats-summary', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    await ensureKanjiLearningTables();
    const userBigId = BigInt(userId);

    const requestedDays = Number(req.query.days);
    const days = Number.isFinite(requestedDays)
      ? Math.max(1, Math.min(90, Math.floor(requestedDays)))
      : 30;

    // Both queries build their own continuous date series for the same window --
    // vocabTrendRows is used as the canonical, already-ordered x-axis, and kanji counts
    // are looked up by date key. A day with zero reviews yields total=0/correct=0 here;
    // the response mapping below turns that into accuracy:null (not 0%) so a line chart
    // shows a gap instead of a misleading "0% correct" on days nothing happened.
    const [vocabTrendRows, kanjiTrendRows] = await Promise.all([
      prisma.$queryRaw<Array<{ study_date: Date; correct: bigint; total: bigint }>>`
        WITH days AS (
          SELECT generate_series(
            CURRENT_DATE - (INTERVAL '1 day' * ${days - 1}),
            CURRENT_DATE,
            INTERVAL '1 day'
          )::date AS day
        )
        SELECT
          days.day AS study_date,
          COALESCE(SUM(r.result), 0)::bigint AS correct,
          COUNT(r.id)::bigint AS total
        FROM days
        LEFT JOIN user_review_log r
          ON r.user_id = ${userBigId} AND DATE(r.review_time) = days.day
        GROUP BY days.day
        ORDER BY days.day ASC
      `,
      prisma.$queryRaw<Array<{ study_date: Date; correct: bigint; total: bigint }>>`
        WITH days AS (
          SELECT generate_series(
            CURRENT_DATE - (INTERVAL '1 day' * ${days - 1}),
            CURRENT_DATE,
            INTERVAL '1 day'
          )::date AS day
        )
        SELECT
          days.day AS study_date,
          COALESCE(SUM(r.result), 0)::bigint AS correct,
          COUNT(r.id)::bigint AS total
        FROM days
        LEFT JOIN user_kanji_review_log r
          ON r.user_id = ${userBigId} AND DATE(r.review_time) = days.day
        GROUP BY days.day
        ORDER BY days.day ASC
      `,
    ]);

    const kanjiByDate = new Map(kanjiTrendRows.map((row) => [formatLocalDateKey(row.study_date), row]));

    const accuracyTrend = vocabTrendRows.map((vocabRow) => {
      const date = formatLocalDateKey(vocabRow.study_date);
      const kanjiRow = kanjiByDate.get(date);
      const vocabTotal = Number(vocabRow.total || 0n);
      const vocabCorrect = Number(vocabRow.correct || 0n);
      const kanjiTotal = Number(kanjiRow?.total || 0n);
      const kanjiCorrect = Number(kanjiRow?.correct || 0n);
      return {
        date,
        vocabTotal,
        vocabCorrect,
        vocabAccuracy: vocabTotal > 0 ? Math.round((vocabCorrect * 100) / vocabTotal) : null,
        kanjiTotal,
        kanjiCorrect,
        kanjiAccuracy: kanjiTotal > 0 ? Math.round((kanjiCorrect * 100) / kanjiTotal) : null,
      };
    });

    // Default/core scope only -- v1 exposes no scope query params, matching /dashboard's
    // behavior when called with no params.
    const vocabWhere = buildVocabularyScopeWhere(buildScopeFromQuery({} as Request['query']));

    const [vocabCatalogTotal, vocabStageRows, kanjiCatalogTotal, kanjiStageRows] = await Promise.all([
      prisma.vocabulary.count({ where: vocabWhere as any }),
      prisma.$queryRaw<Array<{ learned: bigint; mastered: bigint; learning: bigint; familiar: bigint }>>`
        SELECT
          COUNT(*)::bigint AS learned,
          COUNT(*) FILTER (WHERE is_mastered = 1)::bigint AS mastered,
          COUNT(*) FILTER (WHERE is_mastered = 0 AND stage <= 1)::bigint AS learning,
          COUNT(*) FILTER (WHERE is_mastered = 0 AND stage BETWEEN 2 AND 4)::bigint AS familiar
        FROM user_vocab_progress
        WHERE user_id = ${userBigId}
      `,
      countKanjiByJlptLevel('ALL'),
      prisma.$queryRaw<Array<{ learned: bigint; mastered: bigint; learning: bigint; familiar: bigint }>>`
        SELECT
          COUNT(*)::bigint AS learned,
          COUNT(*) FILTER (WHERE is_mastered = 1)::bigint AS mastered,
          COUNT(*) FILTER (WHERE is_mastered = 0 AND stage <= 1)::bigint AS learning,
          COUNT(*) FILTER (WHERE is_mastered = 0 AND stage BETWEEN 2 AND 4)::bigint AS familiar
        FROM user_kanji_progress
        WHERE user_id = ${userBigId}
      `,
    ]);

    const vocabLearned = Number(vocabStageRows[0]?.learned || 0n);
    const kanjiLearned = Number(kanjiStageRows[0]?.learned || 0n);

    return res.json({
      days,
      accuracyTrend,
      stageDistribution: {
        vocab: {
          new: Math.max(vocabCatalogTotal - vocabLearned, 0),
          learning: Number(vocabStageRows[0]?.learning || 0n),
          familiar: Number(vocabStageRows[0]?.familiar || 0n),
          mastered: Number(vocabStageRows[0]?.mastered || 0n),
        },
        kanji: {
          new: Math.max(kanjiCatalogTotal - kanjiLearned, 0),
          learning: Number(kanjiStageRows[0]?.learning || 0n),
          familiar: Number(kanjiStageRows[0]?.familiar || 0n),
          mastered: Number(kanjiStageRows[0]?.mastered || 0n),
        },
      },
    });
  });

  router.post('/vocab/mark-known', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const vocabId = Number(req.body?.vocabId);
    const known = req.body?.known !== false;
    if (!Number.isInteger(vocabId) || vocabId <= 0) {
      return res.status(400).json({ message: 'Invalid vocabId' });
    }

    if (known) {
      const vocabExists = await prisma.vocabulary.findUnique({ where: { id: BigInt(vocabId) }, select: { id: true } });
      if (!vocabExists) {
        return res.status(404).json({ message: 'Vocabulary not found' });
      }
      await prisma.userVocabProgress.upsert({
        where: { user_id_vocab_id: { user_id: BigInt(userId), vocab_id: BigInt(vocabId) } },
        create: {
          user_id: BigInt(userId),
          vocab_id: BigInt(vocabId),
          stage: 5,
          is_mastered: 1,
          self_marked_known: true,
          first_seen_date: new Date(),
        },
        update: {
          is_mastered: 1,
          self_marked_known: true,
          next_review_date: null,
        },
      });
    } else {
      await prisma.userVocabProgress.updateMany({
        where: { user_id: BigInt(userId), vocab_id: BigInt(vocabId), self_marked_known: true },
        data: { is_mastered: 0, self_marked_known: false, next_review_date: new Date() },
      });
    }

    return res.json({ vocabId, known });
  });

  router.post('/kanji/mark-known', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    const kanji = String(req.body?.kanji || '').trim();
    const known = req.body?.known !== false;
    const isSingleCjkChar = [...kanji].length === 1 && /^[㐀-鿿\u{20000}-\u{2FFFF}]$/u.test(kanji);
    if (!isSingleCjkChar) {
      return res.status(400).json({ message: 'Invalid kanji' });
    }
    await ensureKanjiLearningTables();

    if (known) {
      await prisma.$executeRawUnsafe(
        `
          INSERT INTO user_kanji_progress (user_id, kanji_char, stage, is_mastered, self_marked_known, first_seen_date)
          VALUES ($1, $2, 5, 1, TRUE, NOW())
          ON CONFLICT (user_id, kanji_char) DO UPDATE
          SET is_mastered = 1, self_marked_known = TRUE, next_review_date = NULL, updated_at = NOW()
        `,
        BigInt(userId),
        kanji,
      );
    } else {
      await prisma.$executeRawUnsafe(
        `
          UPDATE user_kanji_progress
          SET is_mastered = 0, self_marked_known = FALSE, next_review_date = NOW(), updated_at = NOW()
          WHERE user_id = $1 AND kanji_char = $2 AND self_marked_known = TRUE
        `,
        BigInt(userId),
        kanji,
      );
    }

    return res.json({ kanji, known });
  });

  router.get('/word-bank', async (req: Request, res: Response) => {
    const identity = await requireUser(req);
    const userId = identity.id;
    await ensureKanjiLearningTables();
    const language = resolveRequestLanguage(req);
    const userBigId = BigInt(userId);

    const [vocabRows, kanjiRows] = await Promise.all([
      prisma.userVocabProgress.findMany({
        where: { user_id: userBigId, self_marked_known: true },
        include: { vocabulary: true },
        orderBy: { updated_at: 'desc' },
      }),
      prisma.$queryRaw<Array<{ kanji_char: string; updated_at: Date }>>`
        SELECT kanji_char, updated_at
        FROM user_kanji_progress
        WHERE user_id = ${userBigId} AND self_marked_known = TRUE
        ORDER BY updated_at DESC
      `,
    ]);

    const translatedVocab = await overlayVocabularyTranslations(
      vocabRows.map((row) => row.vocabulary),
      language,
    );

    return res.json({
      vocab: translatedVocab.map((word: any, idx) => ({
        ...word,
        markedAt: vocabRows[idx]?.updated_at ?? null,
      })),
      kanji: kanjiRows.map((row) => ({
        kanji: row.kanji_char,
        markedAt: row.updated_at,
      })),
    });
  });

  return router;
}

function calculateCurrentStreakFromDayCounts(
  dayCounts: Record<string, number>,
  today: Date = new Date(),
): number {
  let streak = 0;
  let cursor = dateOnly(today);
  while (true) {
    const key = formatLocalDateKey(cursor);
    if (dayCounts[key] && dayCounts[key] > 0) {
      streak += 1;
      cursor = dateOnly(new Date(cursor.getTime() - 24 * 60 * 60 * 1000));
    } else {
      break;
    }
  }
  return streak;
}

function calculateLongestStreakFromKeys(keys: string[]): number {
  if (!keys.length) return 0;
  const uniqueSortedKeys = [...new Set(keys)].sort();
  let best = 1;
  let run = 1;

  for (let i = 1; i < uniqueSortedKeys.length; i += 1) {
    const prev = parseDateKey(uniqueSortedKeys[i - 1]);
    const current = parseDateKey(uniqueSortedKeys[i]);
    if (!prev || !current) continue;
    const diff = current.getTime() - prev.getTime();
    if (diff === 24 * 60 * 60 * 1000) {
      run += 1;
      if (run > best) best = run;
    } else {
      run = 1;
    }
  }

  return best;
}

function parseDateKey(key: string): Date | null {
  if (!key) return null;
  const [yearRaw, monthRaw, dayRaw] = key.split('-');
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
    return null;
  }
  return new Date(year, month - 1, day);
}

async function getActivePlan(userId: number) {
  return prisma.userLearningPlan.findFirst({
    where: { user_id: BigInt(userId), is_active: 1 },
    orderBy: { id: 'desc' },
  });
}

type KanjiLearningPlanRow = {
  id: bigint;
  user_id: bigint;
  total_kanji: number | null;
  target_months: number | null;
  jlpt_level: string | null;
  start_date: Date | null;
  target_date: Date | null;
  daily_new_kanji: number | null;
  is_active: number | null;
  created_at: Date;
  updated_at: Date;
};

type KanjiLearningPlan = {
  id: number;
  userId: number;
  totalKanji: number;
  targetMonths: number;
  jlptLevel: JlptLevel;
  startDate: Date | null;
  targetDate: Date | null;
  dailyNewKanji: number;
  isActive: number;
  createdAt: Date;
  updatedAt: Date;
};

type KanjiLearningItemRow = {
  kanji_char: string;
  stage?: number | null;
  next_review_date?: Date | null;
  min_priority?: number | null;
  example_word_ja?: string | null;
  example_reading_kana?: string | null;
  example_meaning_vi?: string | null;
  example_meaning_en?: string | null;
  example_meaning_zh?: string | null;
};

let ensureKanjiLearningTablesPromise: Promise<void> | null = null;

export async function ensureKanjiLearningTables() {
  if (!ensureKanjiLearningTablesPromise) {
    ensureKanjiLearningTablesPromise = (async () => {
      // These tables predate the Prisma migration history and are retained here as a
      // self-healing fallback. On a normal deployed database, avoid replaying 25 DDL
      // statements on every serverless cold start: one catalog probe is sufficient.
      const [schemaState] = await prisma.$queryRawUnsafe<Array<{ ready: boolean }>>(`
        SELECT (
          to_regclass('public.user_kanji_learning_plan') IS NOT NULL
          AND to_regclass('public.user_kanji_progress') IS NOT NULL
          AND to_regclass('public.user_kanji_review_log') IS NOT NULL
          AND to_regclass('public.user_kanji_plan_item') IS NOT NULL
          AND to_regclass('public.idx_user_kanji_learning_plan_user_active') IS NOT NULL
          AND to_regclass('public.idx_user_kanji_progress_due') IS NOT NULL
          AND to_regclass('public.idx_user_kanji_progress_first_seen') IS NOT NULL
          AND to_regclass('public.idx_user_kanji_review_log_user_time') IS NOT NULL
          AND to_regclass('public.idx_user_kanji_review_log_user_char') IS NOT NULL
          AND to_regclass('public.idx_user_kanji_review_log_user_mode_time') IS NOT NULL
          AND to_regclass('public.idx_user_kanji_plan_item_user_plan_day') IS NOT NULL
          AND to_regclass('public.idx_user_kanji_plan_item_user_status_day') IS NOT NULL
          AND to_regclass('public.idx_user_kanji_plan_item_user_char') IS NOT NULL
          AND (
            SELECT COUNT(*) = 8
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'user_kanji_progress'
              AND column_name IN ('stability', 'difficulty', 'reps', 'lapses', 'state', 'learning_steps', 'last_rating', 'self_marked_known')
          )
          AND EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'user_kanji_learning_plan' AND column_name = 'jlpt_level'
          )
          AND EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'user_kanji_review_log' AND column_name = 'rating'
          )
          AND (
            SELECT COUNT(*) = 2
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'user_kanji_review_log'
              AND column_name IN ('review_score', 'review_max_score')
          )
          AND (
            SELECT COUNT(*) = 3
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'user_kanji_plan_item'
              AND column_name IN ('status', 'first_result', 'reviewed_at')
          )
        ) AS ready
      `);
      if (schemaState?.ready) return;

      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS user_kanji_learning_plan (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL,
          total_kanji INT,
          target_months INT,
          jlpt_level VARCHAR(5) NOT NULL DEFAULT 'ALL',
          start_date TIMESTAMPTZ,
          target_date TIMESTAMPTZ,
          daily_new_kanji INT,
          is_active INT NOT NULL DEFAULT 1,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_learning_plan
        ADD COLUMN IF NOT EXISTS jlpt_level VARCHAR(5) NOT NULL DEFAULT 'ALL';
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_user_kanji_learning_plan_user_active
        ON user_kanji_learning_plan(user_id, is_active, id DESC);
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS user_kanji_progress (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL,
          kanji_char VARCHAR(8) NOT NULL,
          plan_id BIGINT,
          stage INT NOT NULL DEFAULT 0,
          next_review_date TIMESTAMPTZ,
          last_reviewed_at TIMESTAMPTZ,
          times_reviewed INT NOT NULL DEFAULT 0,
          last_result INT,
          is_mastered INT NOT NULL DEFAULT 0,
          first_seen_date TIMESTAMPTZ,
          learning_steps INT NOT NULL DEFAULT 0,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          CONSTRAINT uq_user_kanji_progress_user_char UNIQUE (user_id, kanji_char)
        );
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_user_kanji_progress_due
        ON user_kanji_progress(user_id, is_mastered, next_review_date, kanji_char);
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_user_kanji_progress_first_seen
        ON user_kanji_progress(user_id, first_seen_date);
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_progress
        ADD COLUMN IF NOT EXISTS stability DOUBLE PRECISION;
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_progress
        ADD COLUMN IF NOT EXISTS difficulty DOUBLE PRECISION;
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_progress
        ADD COLUMN IF NOT EXISTS reps INT NOT NULL DEFAULT 0;
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_progress
        ADD COLUMN IF NOT EXISTS lapses INT NOT NULL DEFAULT 0;
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_progress
        ADD COLUMN IF NOT EXISTS state INT NOT NULL DEFAULT 0;
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_progress
        ADD COLUMN IF NOT EXISTS learning_steps INT NOT NULL DEFAULT 0;
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_progress
        ADD COLUMN IF NOT EXISTS last_rating INT;
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_progress
        ADD COLUMN IF NOT EXISTS self_marked_known BOOLEAN NOT NULL DEFAULT FALSE;
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS user_kanji_review_log (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL,
          kanji_char VARCHAR(8) NOT NULL,
          review_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          result INT NOT NULL,
          mode VARCHAR(20) NOT NULL,
          review_score DOUBLE PRECISION,
          review_max_score DOUBLE PRECISION
        );
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_review_log
        ADD COLUMN IF NOT EXISTS rating INT;
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_review_log
        ADD COLUMN IF NOT EXISTS review_score DOUBLE PRECISION;
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_review_log
        ADD COLUMN IF NOT EXISTS review_max_score DOUBLE PRECISION;
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_user_kanji_review_log_user_time
        ON user_kanji_review_log(user_id, review_time DESC);
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_user_kanji_review_log_user_char
        ON user_kanji_review_log(user_id, kanji_char);
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_user_kanji_review_log_user_mode_time
        ON user_kanji_review_log(user_id, mode, review_time DESC);
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS user_kanji_plan_item (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL,
          plan_id BIGINT NOT NULL,
          day_index INT NOT NULL,
          order_in_day INT NOT NULL,
          kanji_char VARCHAR(8) NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'pending',
          first_result INT,
          reviewed_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          CONSTRAINT uq_user_kanji_plan_item_plan_char UNIQUE (plan_id, kanji_char)
        );
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_plan_item
        ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'pending';
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_plan_item
        ADD COLUMN IF NOT EXISTS first_result INT;
      `);
      await prisma.$executeRawUnsafe(`
        ALTER TABLE user_kanji_plan_item
        ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_user_kanji_plan_item_user_plan_day
        ON user_kanji_plan_item(user_id, plan_id, day_index, order_in_day);
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_user_kanji_plan_item_user_status_day
        ON user_kanji_plan_item(user_id, status, day_index, order_in_day);
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_user_kanji_plan_item_user_char
        ON user_kanji_plan_item(user_id, kanji_char);
      `);
    })().catch((error) => {
      ensureKanjiLearningTablesPromise = null;
      throw error;
    });
  }
  return ensureKanjiLearningTablesPromise;
}

async function getActiveKanjiPlan(userId: number): Promise<KanjiLearningPlan | null> {
  await ensureKanjiLearningTables();
  const rows = await prisma.$queryRawUnsafe<Array<KanjiLearningPlanRow>>(
    `
      SELECT
        id, user_id, total_kanji, target_months, jlpt_level, start_date, target_date, daily_new_kanji, is_active, created_at, updated_at
      FROM user_kanji_learning_plan
      WHERE user_id = $1
        AND is_active = 1
      ORDER BY id DESC
      LIMIT 1
    `,
    BigInt(userId),
  );
  if (!rows.length) return null;
  const row = rows[0];
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    totalKanji: Number(row.total_kanji || 0),
    targetMonths: Number(row.target_months || 0),
    jlptLevel: normalizeJlptLevel(row.jlpt_level || 'ALL'),
    startDate: row.start_date,
    targetDate: row.target_date,
    dailyNewKanji: Number(row.daily_new_kanji || 0),
    isActive: Number(row.is_active || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getKanjiPlanDayIndex(startDate: Date | null | undefined): number {
  if (!startDate) return 0;
  const start = dateOnly(new Date(startDate));
  const today = dateOnly(new Date());
  const diffMs = today.getTime() - start.getTime();
  const day = Math.floor(diffMs / (24 * 60 * 60 * 1000));
  return Math.max(0, day);
}

async function ensureKanjiPlanItemsForPlan(userId: number, plan: KanjiLearningPlan): Promise<void> {
  if (!plan?.id || !plan.dailyNewKanji || plan.dailyNewKanji <= 0) return;
  const [row] = await prisma.$queryRawUnsafe<Array<{ total: bigint }>>(
    `
      SELECT COUNT(*)::bigint AS total
      FROM user_kanji_plan_item
      WHERE user_id = $1
        AND plan_id = $2
    `,
    BigInt(userId),
    BigInt(plan.id),
  );
  const total = Number(row?.total || 0n);
  if (total > 0) return;
  await rebuildKanjiPlanItemsForPlan(userId, plan);
}

async function rebuildKanjiPlanItemsForPlan(userId: number, plan: KanjiLearningPlan): Promise<void> {
  if (!plan?.id || !plan.dailyNewKanji || plan.dailyNewKanji <= 0) return;
  const daily = Math.max(1, Math.floor(plan.dailyNewKanji));
  const level = normalizeJlptLevel(plan.jlptLevel || 'ALL');
  const allowedChars = await getAllowedKanjiChars(level);
  if (!allowedChars.length) return;

  const rows = await pickNewKanjiRowsForUser({
    userId,
    jlptLevel: level,
    limit: allowedChars.length,
  });

  await prisma.$executeRawUnsafe(
    `
      DELETE FROM user_kanji_plan_item
      WHERE user_id = $1
        AND plan_id = $2
    `,
    BigInt(userId),
    BigInt(plan.id),
  );

  if (!rows.length) return;

  const dayIndexes: number[] = [];
  const orderInDays: number[] = [];
  const chars: string[] = [];

  rows.forEach((row, index) => {
    dayIndexes.push(Math.floor(index / daily));
    orderInDays.push((index % daily) + 1);
    chars.push(String(row.kanji_char || '').trim());
  });

  await prisma.$executeRawUnsafe(
    `
      INSERT INTO user_kanji_plan_item (
        user_id, plan_id, day_index, order_in_day, kanji_char, status, created_at, updated_at
      )
      SELECT
        $1,
        $2,
        x.day_index,
        x.order_in_day,
        x.kanji_char,
        'pending',
        NOW(),
        NOW()
      FROM UNNEST($3::int[], $4::int[], $5::text[]) AS x(day_index, order_in_day, kanji_char)
      ON CONFLICT (plan_id, kanji_char)
      DO UPDATE SET
        user_id = EXCLUDED.user_id,
        day_index = EXCLUDED.day_index,
        order_in_day = EXCLUDED.order_in_day,
        updated_at = NOW()
    `,
    BigInt(userId),
    BigInt(plan.id),
    dayIndexes,
    orderInDays,
    chars,
  );
}

async function listScheduledNewKanjiRows(userId: number, plan: KanjiLearningPlan): Promise<KanjiLearningItemRow[]> {
  if (!plan?.id || !plan.dailyNewKanji || plan.dailyNewKanji <= 0) return [];
  const dayIndex = getKanjiPlanDayIndex(plan.startDate);
  
  const used = await countTodayLearnedKanji(userId);
  const remaining = plan.dailyNewKanji - used;
  if (remaining <= 0) return [];
  const limit = Math.max(1, Math.floor(remaining));

  return prisma.$queryRawUnsafe<Array<KanjiLearningItemRow>>(
    `
      WITH scheduled AS (
        SELECT
          pi.kanji_char,
          pi.day_index,
          pi.order_in_day
        FROM user_kanji_plan_item pi
        WHERE pi.user_id = $1
          AND pi.plan_id = $2
          AND pi.day_index <= $3
          AND pi.status = 'pending'
          AND NOT EXISTS (
            SELECT 1
            FROM user_kanji_progress p
            WHERE p.user_id = pi.user_id
              AND p.kanji_char = pi.kanji_char
          )
        ORDER BY pi.day_index ASC, pi.order_in_day ASC, pi.kanji_char ASC
        LIMIT $4
      )
      SELECT
        s.kanji_char,
        ex.word_ja AS example_word_ja,
        ex.reading_kana AS example_reading_kana,
        ex.meaning_vi AS example_meaning_vi,
        ex.meaning_en AS example_meaning_en,
        ex.meaning_zh AS example_meaning_zh
      FROM scheduled s
      LEFT JOIN LATERAL (
        SELECT word_ja, reading_kana, meaning_vi, meaning_en, meaning_zh
        FROM kanji_compound k2
        WHERE k2.kanji_char = s.kanji_char
        ORDER BY
          k2.priority ASC,
          k2.word_ja ASC
        LIMIT 1
      ) ex ON TRUE
      ORDER BY s.day_index ASC, s.order_in_day ASC, s.kanji_char ASC
    `,
    BigInt(userId),
    BigInt(plan.id),
    dayIndex,
    limit,
  );
}

function mapKanjiLearningItem(row: KanjiLearningItemRow) {
  return {
    kanji: String(row.kanji_char || '').trim(),
    stage: Number.isFinite(Number(row.stage)) ? Number(row.stage) : 0,
    nextReviewDate: row.next_review_date || null,
    priority: Number.isFinite(Number(row.min_priority)) ? Number(row.min_priority) : null,
    exampleWordJa: String(row.example_word_ja || '').trim(),
    exampleReadingKana: String(row.example_reading_kana || '').trim(),
    exampleMeaningVi: String(row.example_meaning_vi || '').trim(),
    exampleMeaningEn: String(row.example_meaning_en || '').trim(),
    exampleMeaningZh: String(row.example_meaning_zh || '').trim(),
  };
}

type KanjiReviewCountRow = {
  total: bigint;
};

type PickNewKanjiRowsArgs = {
  userId: number;
  jlptLevel: JlptLevel;
  limit: number;
};

async function countTodayLearnedKanji(userId: number): Promise<number> {
  const [usedRow] = await prisma.$queryRawUnsafe<Array<KanjiReviewCountRow>>(
    `
      SELECT COUNT(DISTINCT kanji_char) AS total
      FROM user_kanji_review_log
      WHERE user_id = $1
        AND mode = 'new'
        AND review_time >= CURRENT_DATE
        AND review_time < (CURRENT_DATE + INTERVAL '1 day')
    `,
    BigInt(userId),
  );
  return Number(usedRow?.total || 0n);
}

async function listDueKanjiRows(userId: number): Promise<KanjiLearningItemRow[]> {
  return prisma.$queryRawUnsafe<Array<KanjiLearningItemRow>>(
    `
      WITH due AS (
        SELECT kanji_char, stage, next_review_date
        FROM user_kanji_progress
        WHERE user_id = $1
          AND is_mastered = 0
          AND next_review_date <= NOW()
        ORDER BY next_review_date ASC, kanji_char ASC
        LIMIT 200
      )
      SELECT
        d.kanji_char,
        d.stage AS stage,
        d.next_review_date AS next_review_date,
        ex.word_ja AS example_word_ja,
        ex.reading_kana AS example_reading_kana,
        ex.meaning_vi AS example_meaning_vi,
        ex.meaning_en AS example_meaning_en,
        ex.meaning_zh AS example_meaning_zh
      FROM due d
      LEFT JOIN LATERAL (
        SELECT word_ja, reading_kana, meaning_vi, meaning_en, meaning_zh
        FROM kanji_compound k2
        WHERE k2.kanji_char = d.kanji_char
        ORDER BY
          k2.priority ASC,
          k2.word_ja ASC
        LIMIT 1
      ) ex ON TRUE
      ORDER BY d.next_review_date ASC, d.kanji_char ASC
    `,
    BigInt(userId),
  );
}

async function pickNewKanjiRowsForUser(args: PickNewKanjiRowsArgs): Promise<KanjiLearningItemRow[]> {
  const limit = Math.max(0, Math.floor(args.limit));
  if (limit <= 0) return [];
  const allowedChars = await getAllowedKanjiChars(args.jlptLevel);
  if (allowedChars.length === 0) return [];

  return prisma.$queryRawUnsafe<Array<KanjiLearningItemRow>>(
    `
      WITH allowed AS (
        SELECT UNNEST($2::text[]) AS kanji_char
      ),
      unseen AS (
        SELECT a.kanji_char
        FROM allowed a
        WHERE NOT EXISTS (
          SELECT 1
          FROM user_kanji_progress p
          WHERE p.user_id = $1
            AND p.kanji_char = a.kanji_char
        )
      ),
      ranked AS (
        SELECT DISTINCT ON (kc.kanji_char)
          kc.kanji_char,
          kc.priority AS min_priority
        FROM kanji_compound kc
        INNER JOIN unseen u ON u.kanji_char = kc.kanji_char
        ORDER BY kc.kanji_char ASC, kc.priority ASC
      ),
      limited AS (
        SELECT
          r.kanji_char,
          r.min_priority
        FROM ranked r
        ORDER BY r.min_priority ASC, r.kanji_char ASC
        LIMIT $3
      )
      SELECT
        l.kanji_char,
        l.min_priority,
        ex.word_ja AS example_word_ja,
        ex.reading_kana AS example_reading_kana,
        ex.meaning_vi AS example_meaning_vi,
        ex.meaning_en AS example_meaning_en,
        ex.meaning_zh AS example_meaning_zh
      FROM limited l
      LEFT JOIN LATERAL (
        SELECT word_ja, reading_kana, meaning_vi, meaning_en, meaning_zh
        FROM kanji_compound k2
        WHERE k2.kanji_char = l.kanji_char
        ORDER BY
          k2.priority ASC,
          k2.word_ja ASC
        LIMIT 1
      ) ex ON TRUE
      ORDER BY l.min_priority ASC, l.kanji_char ASC
    `,
    BigInt(args.userId),
    allowedChars,
    limit,
  );
}

type KanjiCatalog = {
  all: string[];
  byLevel: Record<JlptLevel, string[]>;
};

let kanjiCatalogPromise: Promise<KanjiCatalog> | null = null;

function normalizeJlptLevel(raw: unknown): JlptLevel {
  const value = String(raw || '').trim().toUpperCase();
  if (value === 'N1' || value === 'N2' || value === 'N3' || value === 'N4' || value === 'N5') {
    return value;
  }
  return 'ALL';
}

async function getAllowedKanjiChars(level: JlptLevel): Promise<string[]> {
  const catalog = await loadKanjiCatalog();
  return catalog.byLevel[level] || [];
}

async function countKanjiByJlptLevel(level: JlptLevel): Promise<number> {
  const allowedChars = await getAllowedKanjiChars(level);
  if (allowedChars.length === 0) return 0;
  const [row] = await prisma.$queryRawUnsafe<Array<{ total: bigint }>>(
    `
      SELECT COUNT(DISTINCT kanji_char) AS total
      FROM kanji_compound
      WHERE kanji_char = ANY($1::text[])
    `,
    allowedChars,
  );
  return Number(row?.total || 0n);
}

async function loadKanjiCatalog(): Promise<KanjiCatalog> {
  if (!kanjiCatalogPromise) {
    kanjiCatalogPromise = (async () => {
      const sourcePath = resolveKanjiCatalogPath();
      if (!sourcePath) {
        return {
          all: [],
          byLevel: {
            ALL: [],
            N5: [],
            N4: [],
            N3: [],
            N2: [],
            N1: [],
          },
        };
      }
      const raw = fs.readFileSync(sourcePath, 'utf8');
      const data = JSON.parse(raw) as Record<string, { jlpt_new?: number }>;
      const allSet = new Set<string>();
      const levelSets: Record<JlptLevel, Set<string>> = {
        ALL: new Set<string>(),
        N5: new Set<string>(),
        N4: new Set<string>(),
        N3: new Set<string>(),
        N2: new Set<string>(),
        N1: new Set<string>(),
      };

      Object.entries(data || {}).forEach(([char, info]) => {
        const ch = String(char || '').trim();
        if (!ch) return;
        allSet.add(ch);
        const jlptNum = Number(info?.jlpt_new);
        if (jlptNum >= 1 && jlptNum <= 5) {
          const level = `N${jlptNum}` as JlptLevel;
          levelSets[level].add(ch);
        }
      });

      const jlptAllSet = new Set<string>();
      ['N5', 'N4', 'N3', 'N2', 'N1'].forEach((level) => {
        levelSets[level as JlptLevel].forEach((ch) => jlptAllSet.add(ch));
      });

      return {
        all: Array.from(allSet),
        byLevel: {
          // "ALL" for learning plan means JLPT N5->N1 union (~2200), not every rare kanji from dictionary dumps.
          ALL: Array.from(jlptAllSet),
          N5: Array.from(levelSets.N5),
          N4: Array.from(levelSets.N4),
          N3: Array.from(levelSets.N3),
          N2: Array.from(levelSets.N2),
          N1: Array.from(levelSets.N1),
        },
      };
    })().catch((error) => {
      kanjiCatalogPromise = null;
      throw error;
    });
  }
  return kanjiCatalogPromise;
}

function resolveKanjiCatalogPath(): string | null {
  const candidates = [
    path.resolve(__dirname, '../../data/kanji/kanji-en.json'),
    path.resolve(process.cwd(), 'data/kanji/kanji-en.json'),
    path.resolve(__dirname, '../../../vocab-frontend/public/data/kanji/kanji-en.json'),
    path.resolve(process.cwd(), '../vocab-frontend/public/data/kanji/kanji-en.json'),
    path.resolve(process.cwd(), 'public/data/kanji/kanji-en.json'),
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) return filePath;
  }
  return null;
}
