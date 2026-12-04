import { useEffect, useRef, useState } from 'react'
import type { VocabularyItem } from '../../domain/vocabulary'
import type { StudyRating } from './studySessionModel'
import { StudyFlashcard } from './StudyFlashcard'
import { useStudySession } from './useStudySession'

interface StudySessionProps {
  study: ReturnType<typeof useStudySession>
  onSessionActiveChange: (isActive: boolean) => void
}

const RATING_CONFIG: ReadonlyArray<{
  rating: StudyRating
  title: string
  shortcut: string
}> = [
  { rating: 'again', title: 'Again', shortcut: '1' },
  { rating: 'hard', title: 'Hard', shortcut: '2' },
  { rating: 'good', title: 'Good', shortcut: '3' },
  { rating: 'easy', title: 'Easy', shortcut: '4' },
]

const SHORTCUT_TO_RATING: Record<string, StudyRating> = {
  '1': 'again',
  '2': 'hard',
  '3': 'good',
  '4': 'easy',
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
  )
}

export function StudySession({
  study,
  onSessionActiveChange,
}: StudySessionProps) {
  const [showContextHint, setShowContextHint] = useState(false)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const currentCard = study.currentCard
  const currentItem: VocabularyItem | undefined = currentCard?.item

  useEffect(() => {
    onSessionActiveChange(study.phase === 'session' || study.isSubmitting)
  }, [onSessionActiveChange, study.isSubmitting, study.phase])

  useEffect(() => {
    if (study.phase === 'session' && study.completedCards > 0) {
      headingRef.current?.focus()
    }
  }, [currentItem?.id, study.completedCards, study.phase])

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (isEditableTarget(event.target) || study.isSubmitting) {
        return
      }

      if (
        (event.key === 'Enter' || event.key === ' ') &&
        !study.isAnswerRevealed
      ) {
        event.preventDefault()
        study.revealAnswer()
        return
      }

      const mappedRating = SHORTCUT_TO_RATING[event.key]
      if (study.isAnswerRevealed && mappedRating) {
        event.preventDefault()
        setShowContextHint(false)
        void study.submitRating(mappedRating)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [study])

  if (!currentCard || !currentItem) {
    return null
  }

  function handleRate(rating: StudyRating) {
    setShowContextHint(false)
    void study.submitRating(rating)
  }

  return (
    <section className="study-session">
      <div className="study-session-header">
        <div>
          <p className="eyebrow">
            {study.mode === 'repeat-missed'
              ? 'Missed words session'
              : 'Active recall'}
          </p>
          <h2>Recall the Japanese word</h2>
        </div>
        <span className="study-position">
          {study.currentPosition} / {study.totalCards}
        </span>
      </div>

      <div
        className="study-progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={study.totalCards}
        aria-valuenow={study.completedCards}
        aria-label="Study session progress"
      >
        <span style={{ width: `${study.progressPercentage}%` }} />
      </div>

      <StudyFlashcard
        key={`${currentItem.id}-${study.currentIndex}`}
        item={currentItem}
        queueKind={currentCard.queueKind}
        isAnswerRevealed={study.isAnswerRevealed}
        showContextHint={showContextHint}
        onToggleContextHint={() => setShowContextHint((visible) => !visible)}
        onReveal={study.revealAnswer}
        headingRef={headingRef}
        isTransitionCard={study.completedCards > 0}
        disabled={study.isSubmitting}
      />

      {study.persistenceError && (
        <div className="study-error-banner" role="alert">
          <div>
            <strong>Could not save your review</strong>
            <p>{study.persistenceError}</p>
          </div>
          {study.failedAttempt && (
            <button
              className="button button-secondary"
              type="button"
              disabled={study.isSubmitting}
              onClick={() => void study.retryFailedReview()}
            >
              {study.isSubmitting ? 'Saving...' : 'Retry saving'}
            </button>
          )}
        </div>
      )}

      {study.previewError && (
        <p className="study-preview-warning" role="status">
          {study.previewError}
        </p>
      )}

      {!study.isAnswerRevealed ? (
        <p className="study-keyboard-hint">Press Enter or Space to reveal</p>
      ) : (
        <div
          className="study-assessment"
          aria-label="Rate your recall"
          aria-busy={study.isSubmitting}
        >
          {RATING_CONFIG.map(({ rating, title, shortcut }) => {
            const intervalLabel = study.ratingIntervals?.[rating] ?? '—'
            return (
              <button
                className={`study-rating-button study-rating-${rating}`}
                key={rating}
                type="button"
                disabled={study.isSubmitting}
                onClick={() => handleRate(rating)}
              >
                <strong>{title}</strong>
                <span className="study-rating-interval">
                  {study.isSubmitting && study.failedAttempt?.rating === rating
                    ? 'Saving...'
                    : intervalLabel}
                </span>
                <kbd>{shortcut}</kbd>
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
}
