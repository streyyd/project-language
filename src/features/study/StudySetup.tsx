import type { RecallStudyQueue } from './studyQueue'

interface StudySetupProps {
  totalVocabularyCount: number
  queue: RecallStudyQueue
  onStart: () => void
  onNavigateToAddWords: () => void
  onNavigateToLibrary: () => void
}

function formatNextDueLabel(iso: string): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) {
    return iso
  }

  return parsed.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

export function StudySetup({
  totalVocabularyCount,
  queue,
  onStart,
  onNavigateToAddWords,
  onNavigateToLibrary,
}: StudySetupProps) {
  if (totalVocabularyCount === 0) {
    return (
      <section className="study-empty">
        <div className="empty-section-icon" aria-hidden="true">
          <span />
          <span />
        </div>
        <p className="eyebrow">Ready when you are</p>
        <h2>Your study library is empty.</h2>
        <p>
          Add a few Japanese words with English meanings first, then come back
          to practice Active Recall.
        </p>
        <button
          className="button button-primary"
          type="button"
          onClick={onNavigateToAddWords}
        >
          Add words
        </button>
      </section>
    )
  }

  if (queue.totalEligibleCount === 0) {
    return (
      <section className="study-empty">
        <div className="empty-section-icon" aria-hidden="true">
          <span />
          <span />
        </div>
        <p className="eyebrow">Active Recall</p>
        <h2>You are all caught up.</h2>
        <p>
          No Japanese Recall cards are due right now, and there are no new cards
          waiting.
          {queue.nextDueAt
            ? ` Next scheduled review: ${formatNextDueLabel(queue.nextDueAt)}.`
            : ''}
        </p>
        <div className="study-empty-actions">
          <button
            className="button button-primary"
            type="button"
            onClick={onNavigateToAddWords}
          >
            Add more words
          </button>
          <button
            className="button button-secondary"
            type="button"
            onClick={onNavigateToLibrary}
          >
            Go to Library
          </button>
        </div>
      </section>
    )
  }

  return (
    <section className="study-setup">
      <div className="study-intro">
        <p className="eyebrow">Active Recall · FSRS</p>
        <h2>Ready for Japanese Recall?</h2>
        <p>
          See each English meaning, recall the Japanese word from memory, and
          rate how well you remembered it.
        </p>
      </div>

      <div className="study-setup-summary" aria-label="Recall queue counts">
        <div>
          <strong>{queue.dueCount}</strong>
          <span>Due</span>
        </div>
        <div>
          <strong>{queue.newCount}</strong>
          <span>New</span>
        </div>
        <div>
          <strong>{queue.totalEligibleCount}</strong>
          <span>Total ready</span>
        </div>
        {queue.scheduledCount > 0 && (
          <div>
            <strong>{queue.scheduledCount}</strong>
            <span>Scheduled later</span>
          </div>
        )}
      </div>

      <div className="study-setup-footer">
        <span>
          {queue.dueCount > 0 && queue.newCount > 0
            ? `${queue.dueCount} due and ${queue.newCount} new cards in this session`
            : queue.dueCount > 0
              ? `${queue.dueCount} due ${queue.dueCount === 1 ? 'card' : 'cards'} ready for review`
              : `${queue.newCount} new ${queue.newCount === 1 ? 'card' : 'cards'} ready to learn`}
        </span>
        <button
          className="button button-primary"
          type="button"
          onClick={onStart}
        >
          Start Recall session
        </button>
      </div>
    </section>
  )
}
