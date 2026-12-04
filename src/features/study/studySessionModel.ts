import type { SrsRating } from '../../domain/srs'
import type { VocabularyItem } from '../../domain/vocabulary'
import type { RecallQueueCard } from './studyQueue'

export type StudyPhase = 'setup' | 'session' | 'summary'
export type StudyRating = SrsRating
export type StudySessionMode = 'standard' | 'repeat-missed'

export interface StudySessionCard {
  item: VocabularyItem
  queueKind: 'due' | 'new' | 'repeat'
  rating?: StudyRating
  persistedReviewLogId?: string
}

export interface PendingReviewAttempt {
  cardIndex: number
  vocabularyId: string
  rating: StudyRating
  operationId: string
  reviewedAt: string
}

export interface StudySessionSummary {
  mode: StudySessionMode
  totalCards: number
  completedCards: number
  againCount: number
  hardCount: number
  goodCount: number
  easyCount: number
  missedItems: VocabularyItem[]
}

export interface StudySessionState {
  phase: StudyPhase
  mode: StudySessionMode
  cards: StudySessionCard[]
  currentIndex: number
  isAnswerRevealed: boolean
  summary?: StudySessionSummary
}

function snapshotItem(item: VocabularyItem): VocabularyItem {
  return {
    ...item,
    translations: [...item.translations],
    languageData: item.languageData
      ? structuredClone(item.languageData)
      : undefined,
    knowledge: structuredClone(item.knowledge),
  }
}

export function resetStudySession(): StudySessionState {
  return {
    phase: 'setup',
    mode: 'standard',
    cards: [],
    currentIndex: 0,
    isAnswerRevealed: false,
  }
}

/**
 * Creates a deterministic study session from eligible Recall queue entries
 * (or missed items for a repeat session), deduplicating by `vocabularyId` so
 * each word appears at most once per session.
 */
export function createStudySession(
  entries: readonly RecallQueueCard[],
  mode: StudySessionMode = 'standard',
): StudySessionState {
  const seenIds = new Set<string>()
  const cards: StudySessionCard[] = []

  for (const entry of entries) {
    if (!entry?.item || seenIds.has(entry.item.id)) {
      continue
    }
    seenIds.add(entry.item.id)
    cards.push({
      item: snapshotItem(entry.item),
      queueKind: mode === 'repeat-missed' ? 'repeat' : entry.kind,
    })
  }

  if (cards.length === 0) {
    return resetStudySession()
  }

  return {
    phase: 'session',
    mode,
    cards,
    currentIndex: 0,
    isAnswerRevealed: false,
  }
}

export function createRepeatMissedSession(
  missedItems: readonly VocabularyItem[],
): StudySessionState {
  const queueCards: RecallQueueCard[] = missedItems.map((item) => ({
    item,
    kind: 'due',
    dueAt: item.knowledge.recall?.fsrs?.dueAt ?? null,
  }))
  return createStudySession(queueCards, 'repeat-missed')
}

export function revealAnswer(
  state: StudySessionState,
): StudySessionState {
  if (state.phase !== 'session' || state.isAnswerRevealed) {
    return state
  }

  return { ...state, isAnswerRevealed: true }
}

export function calculateSessionSummary(
  cards: readonly StudySessionCard[],
  mode: StudySessionMode = 'standard',
): StudySessionSummary {
  const persistedCards = cards.filter(
    (card) =>
      card.rating !== undefined && card.persistedReviewLogId !== undefined,
  )

  return {
    mode,
    totalCards: cards.length,
    completedCards: persistedCards.length,
    againCount: persistedCards.filter((card) => card.rating === 'again').length,
    hardCount: persistedCards.filter((card) => card.rating === 'hard').length,
    goodCount: persistedCards.filter((card) => card.rating === 'good').length,
    easyCount: persistedCards.filter((card) => card.rating === 'easy').length,
    missedItems: persistedCards
      .filter((card) => card.rating === 'again')
      .map((card) => snapshotItem(card.item)),
  }
}

/**
 * Records a successfully persisted review for the active card and advances
 * to the next card (or transitions to the session summary on the final card).
 * Never reinserts `again` cards into the current queue.
 */
export function recordPersistedCardReview(
  state: StudySessionState,
  rating: StudyRating,
  persistedItem: VocabularyItem,
  persistedReviewLogId: string,
): StudySessionState {
  if (
    state.phase !== 'session' ||
    !state.isAnswerRevealed ||
    !state.cards[state.currentIndex]
  ) {
    return state
  }

  const cards = state.cards.map((card, index) =>
    index === state.currentIndex
      ? {
          ...card,
          item: snapshotItem(persistedItem),
          rating,
          persistedReviewLogId,
        }
      : card,
  )

  if (state.currentIndex === cards.length - 1) {
    return {
      ...state,
      phase: 'summary',
      cards,
      isAnswerRevealed: false,
      summary: calculateSessionSummary(cards, state.mode),
    }
  }

  return {
    ...state,
    cards,
    currentIndex: state.currentIndex + 1,
    isAnswerRevealed: false,
  }
}

export function cancelStudySession(): StudySessionState {
  return resetStudySession()
}
