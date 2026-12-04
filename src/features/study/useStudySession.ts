import { useCallback, useMemo, useRef, useState } from 'react'
import {
  recordVocabularyReview,
  type RecordVocabularyReviewOptions,
  type RecordVocabularyReviewResult,
} from '../../data/vocabularyRepository'
import type { VocabularyItem } from '../../domain/vocabulary'
import type { FsrsPreviewMap } from './srs/fsrsAdapter'
import {
  ACTIVE_RECALL_DIRECTION,
  formatRatingPreviewIntervals,
  previewRecallCardRatings,
  resolveLegacyRecallConfirmedOwner,
  type RecallQueueCard,
} from './studyQueue'
import {
  cancelStudySession,
  createRepeatMissedSession,
  createStudySession,
  recordPersistedCardReview,
  resetStudySession,
  revealAnswer,
  type PendingReviewAttempt,
  type StudyRating,
  type StudySessionMode,
  type StudySessionState,
} from './studySessionModel'

export interface UseStudySessionOptions {
  readonly recordReview?: (
    options: RecordVocabularyReviewOptions,
  ) => Promise<RecordVocabularyReviewResult>
  readonly now?: () => Date
  readonly createOperationId?: () => string
  readonly onReviewPersisted?: (result: RecordVocabularyReviewResult) => void
}

function defaultCreateOperationId(): string {
  if (
    typeof globalThis !== 'undefined' &&
    typeof globalThis.crypto?.randomUUID === 'function'
  ) {
    return `review-${globalThis.crypto.randomUUID()}`
  }

  return `review-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function defaultNow(): Date {
  return new Date()
}

export function useStudySession(options?: UseStudySessionOptions) {
  const recordReview = options?.recordReview ?? recordVocabularyReview
  const getNow = options?.now ?? defaultNow
  const createOperationId =
    options?.createOperationId ?? defaultCreateOperationId
  const onReviewPersisted = options?.onReviewPersisted

  const [state, setState] = useState<StudySessionState>(resetStudySession)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [failedAttempt, setFailedAttempt] =
    useState<PendingReviewAttempt | null>(null)
  const [persistenceError, setPersistenceError] = useState<string | null>(null)
  const [previewTimestampIso, setPreviewTimestampIso] = useState<string | null>(
    null,
  )

  const isSubmittingRef = useRef(false)

  const startSession = useCallback(
    (entries: readonly RecallQueueCard[], mode: StudySessionMode = 'standard') => {
      if (isSubmittingRef.current) {
        return
      }
      setFailedAttempt(null)
      setPersistenceError(null)
      setPreviewTimestampIso(null)
      setState(createStudySession(entries, mode))
    },
    [],
  )

  const startRepeatMissedSession = useCallback(
    (missedItems: readonly VocabularyItem[]) => {
      if (isSubmittingRef.current) {
        return
      }
      setFailedAttempt(null)
      setPersistenceError(null)
      setPreviewTimestampIso(null)
      setState(createRepeatMissedSession(missedItems))
    },
    [],
  )

  const reveal = useCallback(() => {
    if (isSubmittingRef.current) {
      return
    }
    if (state.phase !== 'session' || state.isAnswerRevealed) {
      return
    }
    setPreviewTimestampIso(getNow().toISOString())
    setState((currentState) => revealAnswer(currentState))
  }, [getNow, state.isAnswerRevealed, state.phase])

  const submitRating = useCallback(
    async (rating: StudyRating): Promise<boolean> => {
      const activeCard = state.cards[state.currentIndex]

      if (
        isSubmittingRef.current ||
        state.phase !== 'session' ||
        !state.isAnswerRevealed ||
        !activeCard
      ) {
        return false
      }

      const attempt: PendingReviewAttempt =
        failedAttempt &&
        failedAttempt.cardIndex === state.currentIndex &&
        failedAttempt.vocabularyId === activeCard.item.id &&
        failedAttempt.rating === rating
          ? failedAttempt
          : {
              cardIndex: state.currentIndex,
              vocabularyId: activeCard.item.id,
              rating,
              operationId: createOperationId(),
              reviewedAt: getNow().toISOString(),
            }

      isSubmittingRef.current = true
      setIsSubmitting(true)
      setPersistenceError(null)

      try {
        const confirmedOwner = resolveLegacyRecallConfirmedOwner(activeCard.item)
        const result = await recordReview({
          operationId: attempt.operationId,
          vocabularyId: activeCard.item.id,
          direction: ACTIVE_RECALL_DIRECTION,
          rating: attempt.rating,
          now: attempt.reviewedAt,
          ...(confirmedOwner ? { confirmedOwner } : {}),
        })

        setFailedAttempt(null)
        setPersistenceError(null)
        setPreviewTimestampIso(null)
        setState((latestState) =>
          recordPersistedCardReview(
            latestState,
            attempt.rating,
            result.item,
            result.reviewLogEntry.id,
          ),
        )
        onReviewPersisted?.(result)
        return true
      } catch (error) {
        setFailedAttempt(attempt)
        setPersistenceError(
          error instanceof Error
            ? error.message
            : 'Unable to save your review. Please try again.',
        )
        return false
      } finally {
        isSubmittingRef.current = false
        setIsSubmitting(false)
      }
    },
    [
      createOperationId,
      failedAttempt,
      getNow,
      onReviewPersisted,
      recordReview,
      state.cards,
      state.currentIndex,
      state.isAnswerRevealed,
      state.phase,
    ],
  )

  const retryFailedReview = useCallback(async (): Promise<boolean> => {
    if (!failedAttempt) {
      return false
    }
    return submitRating(failedAttempt.rating)
  }, [failedAttempt, submitRating])

  const resetSession = useCallback(() => {
    if (isSubmittingRef.current) {
      return
    }
    setFailedAttempt(null)
    setPersistenceError(null)
    setPreviewTimestampIso(null)
    setState(resetStudySession())
  }, [])

  const cancelSession = useCallback(() => {
    if (isSubmittingRef.current) {
      return
    }
    setFailedAttempt(null)
    setPersistenceError(null)
    setPreviewTimestampIso(null)
    setState(cancelStudySession())
  }, [])

  const currentCard = state.cards[state.currentIndex]

  const previewResult = useMemo<{
    previews: FsrsPreviewMap | null
    intervals: Record<StudyRating, string> | null
    previewError: string | null
  }>(() => {
    if (
      state.phase !== 'session' ||
      !state.isAnswerRevealed ||
      !currentCard ||
      !previewTimestampIso
    ) {
      return { previews: null, intervals: null, previewError: null }
    }

    try {
      const previews = previewRecallCardRatings(
        currentCard.item,
        previewTimestampIso,
      )
      return {
        previews,
        intervals: formatRatingPreviewIntervals(previews),
        previewError: null,
      }
    } catch (error) {
      return {
        previews: null,
        intervals: null,
        previewError:
          error instanceof Error
            ? error.message
            : 'Unable to calculate scheduling intervals for this card.',
      }
    }
  }, [currentCard, previewTimestampIso, state.isAnswerRevealed, state.phase])

  const persistedCards = useMemo(
    () =>
      state.cards.filter(
        (card) =>
          card.rating !== undefined && card.persistedReviewLogId !== undefined,
      ),
    [state.cards],
  )

  const completedCards = persistedCards.length
  const totalCards = state.cards.length
  const progressPercentage =
    totalCards === 0 ? 0 : (completedCards / totalCards) * 100

  return {
    ...state,
    currentCard,
    totalCards,
    completedCards,
    currentPosition:
      state.phase === 'session' ? state.currentIndex + 1 : completedCards,
    progressPercentage,
    isSubmitting,
    failedAttempt,
    persistenceError,
    ratingPreviews: previewResult.previews,
    ratingIntervals: previewResult.intervals,
    previewError: previewResult.previewError,
    startSession,
    startRepeatMissedSession,
    revealAnswer: reveal,
    submitRating,
    retryFailedReview,
    resetSession,
    cancelSession,
  }
}
