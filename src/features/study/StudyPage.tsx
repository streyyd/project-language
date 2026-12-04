import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AppRoute } from '../../app/navigation'
import { getVocabularyItems } from '../../data/vocabularyRepository'
import { useVocabularyLibrary } from '../vocabulary/useVocabularyLibrary'
import { WritingPage } from '../writing/WritingPage'
import { buildRecallStudyQueue } from './studyQueue'
import { StudySession } from './StudySession'
import { StudySetup } from './StudySetup'
import { StudySummary } from './StudySummary'
import { useStudySession } from './useStudySession'

interface StudyPageProps {
  onNavigate: (route: AppRoute) => void
  onSessionActiveChange: (isActive: boolean) => void
}

export function StudyPage({
  onNavigate,
  onSessionActiveChange,
}: StudyPageProps) {
  const library = useVocabularyLibrary('')
  const [studyMode, setStudyMode] = useState<
    'activities' | 'flashcards' | 'writing'
  >('activities')
  const [queueReferenceNow, setQueueReferenceNow] = useState<Date>(
    () => new Date(),
  )

  const handleReviewPersisted = useCallback(() => {
    library.reload()
  }, [library])

  const study = useStudySession({
    onReviewPersisted: handleReviewPersisted,
  })

  useEffect(() => {
    if (studyMode === 'flashcards') {
      onSessionActiveChange(study.phase === 'session' || study.isSubmitting)
    } else {
      onSessionActiveChange(false)
    }
  }, [onSessionActiveChange, study.isSubmitting, study.phase, studyMode])

  const recallQueue = useMemo(
    () =>
      buildRecallStudyQueue(library.items, {
        now: queueReferenceNow,
        targetLanguageCode: 'ja',
      }),
    [library.items, queueReferenceNow],
  )

  function openRecallQueue() {
    setQueueReferenceNow(new Date())
    library.reload()
    setStudyMode('flashcards')
  }

  function startRecallSession() {
    const freshItems = getVocabularyItems()
    const freshQueue = buildRecallStudyQueue(freshItems, {
      now: new Date(),
      targetLanguageCode: 'ja',
    })
    study.startSession(freshQueue.cards, 'standard')
  }

  function backToSetup() {
    if (study.isSubmitting) {
      return
    }
    study.resetSession()
    setQueueReferenceNow(new Date())
    library.reload()
    setStudyMode('flashcards')
    onSessionActiveChange(false)
  }

  function repeatMissedWords() {
    if (!study.summary || study.summary.missedItems.length === 0) {
      return
    }

    const freshById = new Map(
      getVocabularyItems().map((item) => [item.id, item] as const),
    )
    const freshMissedItems = study.summary.missedItems.map(
      (missed) => freshById.get(missed.id) ?? missed,
    )
    study.startRepeatMissedSession(freshMissedItems)
  }

  if (studyMode === 'writing') {
    return (
      <WritingPage
        onBackToActivities={() => setStudyMode('activities')}
        onSessionActiveChange={onSessionActiveChange}
      />
    )
  }

  if (studyMode === 'activities') {
    return (
      <section className="study-activities">
        <div className="study-intro">
          <p className="eyebrow">Learning modes</p>
          <h2>What do you want to practice?</h2>
          <p>Choose a focused way to work with Japanese today.</p>
        </div>

        <div className="study-activity-grid">
          <button
            className="study-activity-card"
            type="button"
            onClick={openRecallQueue}
          >
            <span className="study-activity-mark" aria-hidden="true">
              Aa
            </span>
            <div>
              <strong>Active Recall</strong>
              <p>
                Recall Japanese words from their English meanings with FSRS
                spaced repetition.
              </p>
            </div>
            <span className="study-activity-arrow" aria-hidden="true">
              →
            </span>
          </button>

          <button
            className="study-activity-card"
            type="button"
            onClick={() => setStudyMode('writing')}
          >
            <span
              className="study-activity-mark study-activity-mark-cjk"
              aria-hidden="true"
            >
              あ
            </span>
            <div>
              <strong>Writing Practice</strong>
              <p>Study and practice Japanese Hiragana stroke order.</p>
            </div>
            <span className="study-activity-arrow" aria-hidden="true">
              →
            </span>
          </button>
        </div>
      </section>
    )
  }

  if (library.error) {
    return (
      <section className="study-empty">
        <p className="eyebrow">Study unavailable</p>
        <h2>We could not load your vocabulary.</h2>
        <p>{library.error}</p>
        <button
          className="button button-secondary"
          type="button"
          onClick={library.reload}
        >
          Try again
        </button>
      </section>
    )
  }

  if (study.phase === 'session') {
    return (
      <StudySession
        study={study}
        onSessionActiveChange={onSessionActiveChange}
      />
    )
  }

  if (study.phase === 'summary' && study.summary) {
    return (
      <StudySummary
        summary={study.summary}
        onRepeatMissed={repeatMissedWords}
        onBackToSetup={backToSetup}
        onGoToLibrary={() => onNavigate('library')}
      />
    )
  }

  const japaneseVocabularyCount = library.items.filter(
    (item) => item.languageCode.trim().toLowerCase() === 'ja',
  ).length

  return (
    <StudySetup
      totalVocabularyCount={japaneseVocabularyCount}
      queue={recallQueue}
      onStart={startRecallSession}
      onNavigateToAddWords={() => onNavigate('add-words')}
      onNavigateToLibrary={() => onNavigate('library')}
    />
  )
}
