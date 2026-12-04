import { useEffect, useRef } from 'react'
import type { VocabularyItem } from '../../domain/vocabulary'
import { extractActiveRecallCardContent } from './studyQueue'
import { StudyAnswer } from './StudyAnswer'

interface StudyFlashcardProps {
  item: VocabularyItem
  queueKind: 'due' | 'new' | 'repeat'
  isAnswerRevealed: boolean
  showContextHint: boolean
  onToggleContextHint: () => void
  onReveal: () => void
  headingRef: React.RefObject<HTMLHeadingElement | null>
  isTransitionCard: boolean
  disabled?: boolean
}

const queueKindLabel: Record<'due' | 'new' | 'repeat', string> = {
  due: 'Due recall',
  new: 'New card',
  repeat: 'Missed review',
}

export function StudyFlashcard({
  item,
  queueKind,
  isAnswerRevealed,
  showContextHint,
  onToggleContextHint,
  onReveal,
  headingRef,
  isTransitionCard,
  disabled = false,
}: StudyFlashcardProps) {
  const revealButtonRef = useRef<HTMLButtonElement>(null)
  const content = extractActiveRecallCardContent(item)

  useEffect(() => {
    if (!isAnswerRevealed && !disabled) {
      revealButtonRef.current?.focus()
    }
  }, [disabled, isAnswerRevealed])

  const primaryMeaning = content.translations[0] ?? ''
  const secondaryMeanings = content.translations.slice(1)

  return (
    <article
      className={`study-flashcard${isAnswerRevealed ? ' is-revealed' : ''}${isTransitionCard ? ' is-new-card' : ''}`}
    >
      {!isAnswerRevealed ? (
        <div className="study-card-face study-card-front">
          <span className="study-card-kicker">{queueKindLabel[queueKind]}</span>

          <h2
            ref={headingRef}
            tabIndex={-1}
            className="study-front-meaning"
          >
            {primaryMeaning}
          </h2>

          {secondaryMeanings.length > 0 && (
            <p className="study-front-secondary-meanings">
              {secondaryMeanings.join(' · ')}
            </p>
          )}

          {content.partsOfSpeech.length > 0 && (
            <ul
              className="study-pos-list"
              aria-label="Part of speech"
            >
              {content.partsOfSpeech.map((pos) => (
                <li className="study-pos-tag" key={pos}>
                  {pos}
                </li>
              ))}
            </ul>
          )}

          <p className="study-front-prompt">
            Recall the Japanese word before revealing the answer.
          </p>

          {content.frontHint && (
            <div className="study-card-hints">
              {showContextHint && (
                <span className="study-context-hint">{content.frontHint}</span>
              )}
              <button
                type="button"
                disabled={disabled}
                onClick={onToggleContextHint}
              >
                {showContextHint ? 'Hide hint' : 'Show hint'}
              </button>
            </div>
          )}

          <button
            ref={revealButtonRef}
            className="button button-primary study-reveal-button"
            type="button"
            disabled={disabled}
            onClick={onReveal}
          >
            Reveal answer
          </button>
        </div>
      ) : (
        <div className="study-card-face study-card-back">
          <StudyAnswer item={item} />
        </div>
      )}
    </article>
  )
}
