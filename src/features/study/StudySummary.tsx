import type { StudySessionSummary } from './studySessionModel'

interface StudySummaryProps {
  summary: StudySessionSummary
  onRepeatMissed: () => void
  onBackToSetup: () => void
  onGoToLibrary: () => void
}

export function StudySummary({
  summary,
  onRepeatMissed,
  onBackToSetup,
  onGoToLibrary,
}: StudySummaryProps) {
  const ratings = [
    { key: 'again', label: 'Again', value: summary.againCount },
    { key: 'hard', label: 'Hard', value: summary.hardCount },
    { key: 'good', label: 'Good', value: summary.goodCount },
    { key: 'easy', label: 'Easy', value: summary.easyCount },
  ] as const

  const recalledCount =
    summary.hardCount + summary.goodCount + summary.easyCount
  const recallRate =
    summary.completedCards > 0
      ? Math.round((recalledCount / summary.completedCards) * 100)
      : null

  return (
    <section className="study-summary">
      <div className="study-summary-heading">
        <span className="study-summary-mark" aria-hidden="true">
          ✓
        </span>
        <p className="eyebrow">
          {summary.mode === 'repeat-missed'
            ? 'Missed words complete'
            : 'Session complete'}
        </p>
        <h2>Reviews saved.</h2>
        <p>
          Every rating in this session has been scheduled with FSRS and saved to
          your study history.
        </p>
      </div>

      <div className="study-summary-stats">
        <div className="study-summary-total">
          <strong>{summary.completedCards}</strong>
          <span>
            {summary.completedCards === 1
              ? 'card reviewed'
              : 'cards reviewed'}
          </span>
        </div>

        {recallRate !== null && (
          <div className="study-summary-total">
            <strong>{recallRate}%</strong>
            <span>recalled (Hard, Good, or Easy)</span>
          </div>
        )}
      </div>

      <div className="study-summary-ratings">
        {ratings.map((rating) => (
          <div
            className={`study-summary-rating study-rating-${rating.key}`}
            key={rating.key}
          >
            <strong>{rating.value}</strong>
            <span>{rating.label}</span>
          </div>
        ))}
      </div>

      {summary.missedItems.length > 0 && (
        <div className="study-missed-section">
          <div className="study-missed-header">
            <span>Rated Again ({summary.missedItems.length})</span>
          </div>
          <ul className="study-missed-list">
            {summary.missedItems.map((item) => (
              <li className="study-missed-item" key={item.id}>
                <div className="study-missed-word">
                  <strong lang="ja">{item.term}</strong>
                  {item.reading && <small lang="ja">{item.reading}</small>}
                </div>
                <span className="study-missed-meaning">
                  {item.translations.join(', ')}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="study-summary-actions">
        {summary.missedItems.length > 0 && (
          <button
            className="button button-primary"
            type="button"
            onClick={onRepeatMissed}
          >
            Repeat missed words ({summary.missedItems.length})
          </button>
        )}
        <button
          className={
            summary.missedItems.length > 0
              ? 'button button-secondary'
              : 'button button-primary'
          }
          type="button"
          onClick={onBackToSetup}
        >
          Back to Recall queue
        </button>
        <button
          className="study-text-button"
          type="button"
          onClick={onGoToLibrary}
        >
          Go to Library
        </button>
      </div>
    </section>
  )
}
