import type { VocabularyItem } from '../../domain/vocabulary'
import { extractActiveRecallCardContent } from './studyQueue'

interface StudyAnswerProps {
  item: VocabularyItem
}

export function StudyAnswer({ item }: StudyAnswerProps) {
  const content = extractActiveRecallCardContent(item)

  return (
    <div className="study-answer">
      <div className="study-answer-primary">
        <span className="study-answer-label">Japanese</span>
        <strong className="study-answer-term" lang="ja">
          {content.term}
        </strong>

        {(content.reading || content.romaji) && (
          <div className="study-answer-phonetics">
            {content.reading && (
              <div className="study-answer-reading">
                <span>Reading</span>
                <strong lang="ja">{content.reading}</strong>
              </div>
            )}
            {content.romaji && (
              <div className="study-answer-romaji">
                <span>Romaji</span>
                <strong>{content.romaji}</strong>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="study-answer-section">
        <span>Meaning</span>
        <p className="study-answer-translations">
          {content.translations.join(', ')}
        </p>
      </div>

      {content.partsOfSpeech.length > 0 && (
        <div className="study-answer-section">
          <span>Part of speech</span>
          <ul className="study-pos-list study-pos-list-left">
            {content.partsOfSpeech.map((pos) => (
              <li className="study-pos-tag" key={pos}>
                {pos}
              </li>
            ))}
          </ul>
        </div>
      )}

      {content.explanation && (
        <div className="study-answer-section">
          <span>Explanation</span>
          <p className="study-answer-long-text">{content.explanation}</p>
        </div>
      )}

      {content.note && (
        <div className="study-answer-section">
          <span>Note</span>
          <p className="study-answer-long-text">{content.note}</p>
        </div>
      )}

      {content.examples.length > 0 && (
        <div className="study-examples">
          <span>Examples</span>
          {content.examples.map((example, index) => (
            <div
              className="study-example"
              key={`${example.sentence}-${index}`}
            >
              <strong lang="ja">{example.sentence}</strong>
              {example.reading && <small lang="ja">{example.reading}</small>}
              <p>{example.translation}</p>
            </div>
          ))}
        </div>
      )}

      {content.fallbackExample && (
        <div className="study-answer-section">
          <span>Example</span>
          <p className="study-answer-long-text" lang="ja">
            {content.fallbackExample}
          </p>
        </div>
      )}
    </div>
  )
}
