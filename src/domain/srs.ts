export const KNOWLEDGE_DIMENSIONS = [
  'recognition',
  'recall',
  'reading',
  'listening',
  'writing',
] as const

export type KnowledgeDimension = (typeof KNOWLEDGE_DIMENSIONS)[number]

export const SRS_ALGORITHMS = ['fsrs-7'] as const
export type SrsAlgorithm = (typeof SRS_ALGORITHMS)[number]

export const SRS_RATINGS = ['again', 'hard', 'good', 'easy'] as const
export type SrsRating = (typeof SRS_RATINGS)[number]

export const SRS_CARD_STATES = [
  'new',
  'learning',
  'review',
  'relearning',
] as const
export type SrsCardState = (typeof SRS_CARD_STATES)[number]

export const SRS_SCHEDULE_STATUSES = ['new', 'learning', 'review'] as const
export type SrsScheduleStatus = (typeof SRS_SCHEDULE_STATUSES)[number]

/**
 * Exact memory-state parameter bounds enforced by `ts-fsrs@6.0.1` (`FSRS7_MODEL_BOUNDS`).
 */
export const FSRS7_MEMORY_BOUNDS = {
  stabilityMin: 0.0001,
  stabilityMax: 36_500,
  stabilityFastMin: 0.0001,
  stabilityFastMax: 36_500,
  difficultyMin: 1,
  difficultyMax: 10,
} as const

/**
 * Persisted state of a `ts-fsrs@6.0.1` FSRS-7 card for one learning direction.
 *
 * `vocabularyId` and `direction` form an optional atomic ownership pair:
 * - Both must be present on newly created word-bound cards and after reviewing legacy cards.
 * - Both may be omitted simultaneously only on legacy pre-binding cards or standalone scheduler cards.
 * - Partial ownership (one present without the other) is always invalid.
 *
 * `elapsedDays` is intentionally omitted here because native `ts-fsrs@6.0.1` cards
 * do not store `elapsedDays` (`prepareParsedReview` computes elapsed days dynamically
 * from `lastReviewAt` / `dueAt` and `now`). `elapsedDays` is recorded on each
 * `ReviewLogEntry` as an event-level historical metric instead.
 */
export interface FsrsPersistedState {
  algorithm: SrsAlgorithm
  cardId: string
  vocabularyId?: string
  direction?: KnowledgeDimension
  state: SrsCardState
  scheduleStatus: SrsScheduleStatus
  dueAt: string
  lastReviewedAt: string | null
  stability: number
  stabilityFast: number
  difficulty: number
  scheduledDays: number
  learningStep: number
  reps: number
  lapses: number
}

export interface SrsCardOwner {
  vocabularyId: string
  direction: KnowledgeDimension
  cardId?: string
}

export interface KnowledgeState {
  correctCount: number
  incorrectCount: number
  lastReviewedAt?: string
  lastReviewLogId?: string
  fsrs?: FsrsPersistedState
}

/**
 * Self-contained operation log entry for a single FSRS review event.
 *
 * - `previousKnowledgeState === null` unambiguously denotes that the card had
 *   no `KnowledgeState` in this direction prior to this review.
 * - `previousKnowledgeState` with `fsrs === undefined` preserves legacy/migrated
 *   pre-FSRS counters (`correctCount`, `incorrectCount`, `lastReviewedAt`) so
 *   undoing the first FSRS review restores them losslessly.
 * - `previousReviewLogId` links each operation to the immediately preceding
 *   operation for the same `(vocabularyId, direction)` without relying on timestamps.
 */
export interface ReviewLogEntry {
  id: string
  vocabularyId: string
  direction: KnowledgeDimension
  previousReviewLogId: string | null
  rating: SrsRating
  reviewedAt: string
  elapsedDays: number
  previousKnowledgeState: KnowledgeState | null
  nextKnowledgeState: KnowledgeState
  /**
   * Monotonic per-card event sequence assigned when this review is appended to WAL.
   * Optional on historical pre-sequence records.
   */
  createdSequence?: number
  /**
   * Present only when this review operation has been soft-undone in the WAL.
   * Preserves auditability and chain predecessors while excluding the entry
   * from active scheduling history.
   */
  undoneAt?: string
  /**
   * Monotonic per-card event sequence assigned when this review is soft-undone in WAL.
   * Optional only on historical undone records without `undoOperationId`.
   */
  undoneSequence?: number
  /**
   * Optional idempotency identifier of the Undo request that soft-undid this entry.
   * Valid only when `undoneAt` and `undoneSequence` are both present.
   */
  undoOperationId?: string
}

export type ReviewChainConflictReason =
  | 'mixed-card-scope'
  | 'card-ownership-mismatch'
  | 'duplicate-operation-id'
  | 'divergent-branch'
  | 'missing-predecessor'
  | 'cycle-detected'
  | 'unknown-card-review-id'
  | 'initial-state-mismatch'
  | 'snapshot-continuity-mismatch'
  | 'invalid-event-sequence'

export class ReviewChainConflictError extends Error {
  readonly reason: ReviewChainConflictReason

  constructor(
    message: string,
    reason: ReviewChainConflictReason,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'ReviewChainConflictError'
    this.reason = reason
  }
}

export interface ReconcileKnowledgeResult {
  status: 'up-to-date' | 'reconciled'
  knowledgeState: KnowledgeState | undefined
  appliedLogIds: string[]
}

export type UndoKnowledgeResult =
  | {
      readonly status: 'ready'
      readonly undoneLogId: string
      readonly restoredKnowledgeState: KnowledgeState | null
    }
  | {
      readonly status: 'nothing-to-undo'
    }
  | {
      readonly status: 'undo-target-conflict'
      readonly targetReviewLogId: string
      readonly activeTailLogId: string | null
    }
  | {
      readonly status: 'chain-conflict'
      readonly reason: ReviewChainConflictReason
      readonly message: string
    }

const CANONICAL_UTC_ISO_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isTrimmedId(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.trim() === value
  )
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function isSafeNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  )
}

export function isSafePositiveInteger(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
  )
}

/**
 * Validates canonical UTC ISO-8601 millisecond timestamps (`YYYY-MM-DDTHH:mm:ss.sssZ`),
 * rejecting non-UTC offsets, omitted/extra fractional digits, and rolled-over invalid dates.
 */
export function isCanonicalUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !CANONICAL_UTC_ISO_PATTERN.test(value)) {
    return false
  }

  const parsedMs = Date.parse(value)
  return !Number.isNaN(parsedMs) && new Date(parsedMs).toISOString() === value
}

export function isKnowledgeDimension(
  value: unknown,
): value is KnowledgeDimension {
  return (
    typeof value === 'string' &&
    (KNOWLEDGE_DIMENSIONS as readonly string[]).includes(value)
  )
}

export function isSrsAlgorithm(value: unknown): value is SrsAlgorithm {
  return (
    typeof value === 'string' &&
    (SRS_ALGORITHMS as readonly string[]).includes(value)
  )
}

export function isSrsRating(value: unknown): value is SrsRating {
  return (
    typeof value === 'string' &&
    (SRS_RATINGS as readonly string[]).includes(value)
  )
}

export function isSrsCardState(value: unknown): value is SrsCardState {
  return (
    typeof value === 'string' &&
    (SRS_CARD_STATES as readonly string[]).includes(value)
  )
}

export function isSrsScheduleStatus(
  value: unknown,
): value is SrsScheduleStatus {
  return (
    typeof value === 'string' &&
    (SRS_SCHEDULE_STATUSES as readonly string[]).includes(value)
  )
}

export function isFsrsPersistedState(
  value: unknown,
): value is FsrsPersistedState {
  if (!isRecord(value)) {
    return false
  }

  const hasVocabularyId = value.vocabularyId !== undefined
  const hasDirection = value.direction !== undefined
  if (hasVocabularyId !== hasDirection) {
    return false
  }

  if (
    hasVocabularyId &&
    (!isTrimmedId(value.vocabularyId) || !isKnowledgeDimension(value.direction))
  ) {
    return false
  }

  if (
    !isSrsAlgorithm(value.algorithm) ||
    !isTrimmedId(value.cardId) ||
    !isSrsCardState(value.state) ||
    !isSrsScheduleStatus(value.scheduleStatus) ||
    !isCanonicalUtcTimestamp(value.dueAt) ||
    !isNonNegativeNumber(value.scheduledDays) ||
    !isSafeNonNegativeInteger(value.learningStep) ||
    !isSafeNonNegativeInteger(value.reps) ||
    !isSafeNonNegativeInteger(value.lapses) ||
    value.lapses > value.reps
  ) {
    return false
  }

  if (value.state === 'new') {
    return (
      value.scheduleStatus === 'new' &&
      value.lastReviewedAt === null &&
      value.stability === 0 &&
      value.stabilityFast === 0 &&
      value.difficulty === 0 &&
      value.scheduledDays === 0 &&
      value.learningStep === 0
    )
  }

  if (
    !isCanonicalUtcTimestamp(value.lastReviewedAt) ||
    Date.parse(value.dueAt) < Date.parse(value.lastReviewedAt) ||
    value.reps < 1 ||
    typeof value.stability !== 'number' ||
    !Number.isFinite(value.stability) ||
    value.stability < FSRS7_MEMORY_BOUNDS.stabilityMin ||
    value.stability > FSRS7_MEMORY_BOUNDS.stabilityMax ||
    typeof value.stabilityFast !== 'number' ||
    !Number.isFinite(value.stabilityFast) ||
    value.stabilityFast < FSRS7_MEMORY_BOUNDS.stabilityFastMin ||
    value.stabilityFast > FSRS7_MEMORY_BOUNDS.stabilityFastMax ||
    typeof value.difficulty !== 'number' ||
    !Number.isFinite(value.difficulty) ||
    value.difficulty < FSRS7_MEMORY_BOUNDS.difficultyMin ||
    value.difficulty > FSRS7_MEMORY_BOUNDS.difficultyMax
  ) {
    return false
  }

  if (value.state === 'review') {
    return value.scheduleStatus === 'review' && value.learningStep === 0
  }

  return value.scheduleStatus === 'learning'
}

export function isKnowledgeState(value: unknown): value is KnowledgeState {
  if (!isRecord(value)) {
    return false
  }

  if (
    !isSafeNonNegativeInteger(value.correctCount) ||
    !isSafeNonNegativeInteger(value.incorrectCount)
  ) {
    return false
  }

  // Legacy / pre-FSRS KnowledgeState compatibility (fsrs === undefined)
  if (value.fsrs === undefined) {
    return (
      value.lastReviewLogId === undefined &&
      (value.lastReviewedAt === undefined ||
        typeof value.lastReviewedAt === 'string')
    )
  }

  if (!isFsrsPersistedState(value.fsrs)) {
    return false
  }

  if (value.fsrs.state === 'new') {
    return (
      value.lastReviewLogId === undefined && value.lastReviewedAt === undefined
    )
  }

  return (
    isTrimmedId(value.lastReviewLogId) &&
    isCanonicalUtcTimestamp(value.lastReviewedAt) &&
    value.lastReviewedAt === value.fsrs.lastReviewedAt
  )
}

/**
 * Validates per-entry event sequence and undo metadata invariants.
 */
function hasValidEntrySequenceMetadata(value: Record<string, unknown>): boolean {
  if (
    value.createdSequence !== undefined &&
    !isSafePositiveInteger(value.createdSequence)
  ) {
    return false
  }

  if (value.undoneAt === undefined) {
    return (
      value.undoneSequence === undefined && value.undoOperationId === undefined
    )
  }

  if (!isCanonicalUtcTimestamp(value.undoneAt)) {
    return false
  }

  if (
    isCanonicalUtcTimestamp(value.reviewedAt) &&
    Date.parse(value.undoneAt) < Date.parse(value.reviewedAt)
  ) {
    return false
  }

  if (
    value.undoneSequence !== undefined &&
    !isSafePositiveInteger(value.undoneSequence)
  ) {
    return false
  }

  if (value.undoOperationId !== undefined) {
    if (
      !isTrimmedId(value.undoOperationId) ||
      !isSafePositiveInteger(value.undoneSequence)
    ) {
      return false
    }
  }

  if (
    value.createdSequence !== undefined &&
    value.undoneSequence !== undefined &&
    value.undoneSequence <= value.createdSequence
  ) {
    return false
  }

  return true
}

/**
 * Validates a persisted `ReviewLogEntry` when reading from storage.
 * Preserves backward compatibility with historical unbound FSRS snapshots,
 * historical entries without `createdSequence`, and historical soft-undone entries
 * without `undoneSequence` (when `undoOperationId` is also absent), while strictly
 * enforcing sequence and ownership invariants whenever present.
 */
export function isStoredReviewLogEntry(
  value: unknown,
): value is ReviewLogEntry {
  if (!isRecord(value)) {
    return false
  }

  if (
    !isTrimmedId(value.id) ||
    !isTrimmedId(value.vocabularyId) ||
    !isKnowledgeDimension(value.direction) ||
    !(
      value.previousReviewLogId === null ||
      (isTrimmedId(value.previousReviewLogId) &&
        value.previousReviewLogId !== value.id)
    ) ||
    !isSrsRating(value.rating) ||
    !isCanonicalUtcTimestamp(value.reviewedAt) ||
    !isNonNegativeNumber(value.elapsedDays) ||
    !(
      value.previousKnowledgeState === null ||
      isKnowledgeState(value.previousKnowledgeState)
    ) ||
    !isKnowledgeState(value.nextKnowledgeState) ||
    !hasValidEntrySequenceMetadata(value)
  ) {
    return false
  }

  const prev = value.previousKnowledgeState
  const next = value.nextKnowledgeState
  const nextFsrs = next.fsrs

  if (
    !nextFsrs ||
    nextFsrs.state === 'new' ||
    next.lastReviewLogId !== value.id ||
    next.lastReviewedAt !== value.reviewedAt ||
    nextFsrs.lastReviewedAt !== value.reviewedAt
  ) {
    return false
  }

  if (
    nextFsrs.vocabularyId !== undefined &&
    (nextFsrs.vocabularyId !== value.vocabularyId ||
      nextFsrs.direction !== value.direction)
  ) {
    return false
  }

  const expectedCorrectDelta = value.rating === 'again' ? 0 : 1
  const expectedIncorrectDelta = value.rating === 'again' ? 1 : 0
  const baseCorrect = prev ? prev.correctCount : 0
  const baseIncorrect = prev ? prev.incorrectCount : 0

  if (
    next.correctCount !== baseCorrect + expectedCorrectDelta ||
    next.incorrectCount !== baseIncorrect + expectedIncorrectDelta
  ) {
    return false
  }

  if (prev === null) {
    return (
      value.previousReviewLogId === null &&
      value.elapsedDays === 0 &&
      nextFsrs.reps === 1 &&
      nextFsrs.lapses === 0
    )
  }

  if (value.previousReviewLogId !== (prev.lastReviewLogId ?? null)) {
    return false
  }

  if (prev.fsrs === undefined) {
    return (
      value.elapsedDays === 0 && nextFsrs.reps === 1 && nextFsrs.lapses === 0
    )
  }

  if (prev.fsrs.vocabularyId !== undefined) {
    if (
      prev.fsrs.vocabularyId !== value.vocabularyId ||
      prev.fsrs.direction !== value.direction ||
      nextFsrs.vocabularyId !== value.vocabularyId ||
      nextFsrs.direction !== value.direction
    ) {
      return false
    }
  }

  const isLapse = value.rating === 'again' && prev.fsrs.state === 'review'
  const expectedLapses = prev.fsrs.lapses + (isLapse ? 1 : 0)

  return (
    nextFsrs.cardId === prev.fsrs.cardId &&
    nextFsrs.reps === prev.fsrs.reps + 1 &&
    nextFsrs.lapses === expectedLapses
  )
}

/**
 * Pre-WAL validator for newly generated `ReviewLogEntry` candidates prior to
 * sequence assignment: requires explicit `(vocabularyId, direction)` binding on
 * `nextKnowledgeState.fsrs` and forbids pre-populated `createdSequence`, `undoneAt`,
 * `undoneSequence`, or `undoOperationId`.
 */
export function isNewReviewLogEntry(value: unknown): value is ReviewLogEntry {
  if (!isStoredReviewLogEntry(value)) {
    return false
  }

  if (
    value.createdSequence !== undefined ||
    value.undoneAt !== undefined ||
    value.undoneSequence !== undefined ||
    value.undoOperationId !== undefined
  ) {
    return false
  }

  const nextFsrs = value.nextKnowledgeState.fsrs
  return (
    nextFsrs !== undefined &&
    nextFsrs.vocabularyId === value.vocabularyId &&
    nextFsrs.direction === value.direction
  )
}

/**
 * Post-allocation validator for a newly committed `ReviewLogEntry` inside WAL:
 * enforces all new-entry invariants plus a mandatory valid `createdSequence`.
 */
export function isCommittedNewReviewLogEntry(
  value: unknown,
): value is ReviewLogEntry {
  if (!isStoredReviewLogEntry(value)) {
    return false
  }

  if (
    !isSafePositiveInteger(value.createdSequence) ||
    value.undoneAt !== undefined ||
    value.undoneSequence !== undefined ||
    value.undoOperationId !== undefined
  ) {
    return false
  }

  const nextFsrs = value.nextKnowledgeState.fsrs
  return (
    nextFsrs !== undefined &&
    nextFsrs.vocabularyId === value.vocabularyId &&
    nextFsrs.direction === value.direction
  )
}

/**
 * Post-allocation validator for a newly soft-undone `ReviewLogEntry` inside WAL:
 * requires canonical `undoneAt` (`>= reviewedAt`), a valid `undoneSequence`, and a
 * non-empty trimmed `undoOperationId`, even when legacy `createdSequence` is absent.
 */
export function isCommittedUndoneReviewLogEntry(
  value: unknown,
): value is ReviewLogEntry {
  if (!isStoredReviewLogEntry(value)) {
    return false
  }

  return (
    isCanonicalUtcTimestamp(value.undoneAt) &&
    isSafePositiveInteger(value.undoneSequence) &&
    isTrimmedId(value.undoOperationId)
  )
}

export function isReviewLogEntry(value: unknown): value is ReviewLogEntry {
  return isStoredReviewLogEntry(value)
}

function areFsrsStatesEqual(
  left: FsrsPersistedState | undefined,
  right: FsrsPersistedState | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === right
  }

  return (
    left.algorithm === right.algorithm &&
    left.cardId === right.cardId &&
    left.vocabularyId === right.vocabularyId &&
    left.direction === right.direction &&
    left.state === right.state &&
    left.scheduleStatus === right.scheduleStatus &&
    left.dueAt === right.dueAt &&
    left.lastReviewedAt === right.lastReviewedAt &&
    left.stability === right.stability &&
    left.stabilityFast === right.stabilityFast &&
    left.difficulty === right.difficulty &&
    left.scheduledDays === right.scheduledDays &&
    left.learningStep === right.learningStep &&
    left.reps === right.reps &&
    left.lapses === right.lapses
  )
}

export function areKnowledgeStatesEqual(
  left: KnowledgeState | null | undefined,
  right: KnowledgeState | null | undefined,
): boolean {
  const normalizedLeft = left ?? null
  const normalizedRight = right ?? null

  if (normalizedLeft === null || normalizedRight === null) {
    return normalizedLeft === normalizedRight
  }

  return (
    normalizedLeft.correctCount === normalizedRight.correctCount &&
    normalizedLeft.incorrectCount === normalizedRight.incorrectCount &&
    normalizedLeft.lastReviewedAt === normalizedRight.lastReviewedAt &&
    normalizedLeft.lastReviewLogId === normalizedRight.lastReviewLogId &&
    areFsrsStatesEqual(normalizedLeft.fsrs, normalizedRight.fsrs)
  )
}

function assertSnapshotMatchesEntryOwner(entry: ReviewLogEntry): void {
  const prevFsrs = entry.previousKnowledgeState?.fsrs
  const nextFsrs = entry.nextKnowledgeState.fsrs

  if (
    prevFsrs &&
    (prevFsrs.vocabularyId !== undefined) !== (prevFsrs.direction !== undefined)
  ) {
    throw new ReviewChainConflictError(
      `Review operation "${entry.id}" contains partial ownership metadata in previousKnowledgeState.`,
      'card-ownership-mismatch',
    )
  }

  if (
    nextFsrs &&
    (nextFsrs.vocabularyId !== undefined) !== (nextFsrs.direction !== undefined)
  ) {
    throw new ReviewChainConflictError(
      `Review operation "${entry.id}" contains partial ownership metadata in nextKnowledgeState.`,
      'card-ownership-mismatch',
    )
  }

  if (
    nextFsrs?.vocabularyId !== undefined &&
    (nextFsrs.vocabularyId !== entry.vocabularyId ||
      nextFsrs.direction !== entry.direction)
  ) {
    throw new ReviewChainConflictError(
      `Review operation "${entry.id}" snapshot belongs to "${nextFsrs.vocabularyId}" (${nextFsrs.direction}), expected "${entry.vocabularyId}" (${entry.direction}).`,
      'card-ownership-mismatch',
    )
  }

  if (prevFsrs?.vocabularyId !== undefined) {
    if (
      prevFsrs.vocabularyId !== entry.vocabularyId ||
      prevFsrs.direction !== entry.direction ||
      nextFsrs?.vocabularyId !== entry.vocabularyId ||
      nextFsrs?.direction !== entry.direction
    ) {
      throw new ReviewChainConflictError(
        `Review operation "${entry.id}" previous snapshot ownership does not match "${entry.vocabularyId}" (${entry.direction}).`,
        'card-ownership-mismatch',
      )
    }
  }
}

function assertStateMatchesOwnerContext(
  currentState: KnowledgeState | undefined,
  entries: readonly ReviewLogEntry[],
  expectedOwner?: SrsCardOwner,
): void {
  if (expectedOwner !== undefined) {
    if (
      !isRecord(expectedOwner) ||
      !isTrimmedId(expectedOwner.vocabularyId) ||
      !isKnowledgeDimension(expectedOwner.direction) ||
      (expectedOwner.cardId !== undefined && !isTrimmedId(expectedOwner.cardId))
    ) {
      throw new ReviewChainConflictError(
        'Invalid expectedOwner supplied for card ownership verification.',
        'card-ownership-mismatch',
      )
    }

    if (
      entries.length > 0 &&
      (entries[0].vocabularyId !== expectedOwner.vocabularyId ||
        entries[0].direction !== expectedOwner.direction)
    ) {
      throw new ReviewChainConflictError(
        `Review chain belongs to "${entries[0].vocabularyId}" (${entries[0].direction}), expected "${expectedOwner.vocabularyId}" (${expectedOwner.direction}).`,
        'card-ownership-mismatch',
      )
    }
  }

  const unboundEntries = entries.filter(
    (entry) => entry.nextKnowledgeState.fsrs?.vocabularyId === undefined,
  )
  if (unboundEntries.length > 0) {
    if (expectedOwner === undefined || expectedOwner.cardId === undefined) {
      throw new ReviewChainConflictError(
        'Unbound legacy review history requires expectedOwner ({ vocabularyId, direction, cardId }) for ownership verification.',
        'card-ownership-mismatch',
      )
    }

    for (const entry of unboundEntries) {
      const entryCardId = entry.nextKnowledgeState.fsrs?.cardId
      if (entryCardId !== expectedOwner.cardId) {
        throw new ReviewChainConflictError(
          `Unbound legacy review "${entry.id}" has cardId "${String(entryCardId)}", expected "${expectedOwner.cardId}".`,
          'card-ownership-mismatch',
        )
      }
    }
  }

  const fsrs = currentState?.fsrs
  if (fsrs === undefined) {
    return
  }

  if ((fsrs.vocabularyId !== undefined) !== (fsrs.direction !== undefined)) {
    throw new ReviewChainConflictError(
      'Current card state has partial ownership metadata.',
      'card-ownership-mismatch',
    )
  }

  if (fsrs.vocabularyId !== undefined) {
    if (
      entries.length > 0 &&
      (fsrs.vocabularyId !== entries[0].vocabularyId ||
        fsrs.direction !== entries[0].direction)
    ) {
      throw new ReviewChainConflictError(
        `Current card belongs to "${fsrs.vocabularyId}" (${fsrs.direction}), but review history belongs to "${entries[0].vocabularyId}" (${entries[0].direction}).`,
        'card-ownership-mismatch',
      )
    }

    if (
      expectedOwner !== undefined &&
      (fsrs.vocabularyId !== expectedOwner.vocabularyId ||
        fsrs.direction !== expectedOwner.direction)
    ) {
      throw new ReviewChainConflictError(
        `Current card belongs to "${fsrs.vocabularyId}" (${fsrs.direction}), expected "${expectedOwner.vocabularyId}" (${expectedOwner.direction}).`,
        'card-ownership-mismatch',
      )
    }
  } else {
    if (
      expectedOwner === undefined ||
      expectedOwner.cardId === undefined ||
      fsrs.cardId !== expectedOwner.cardId
    ) {
      throw new ReviewChainConflictError(
        'Unbound legacy card requires matching expectedOwner ({ vocabularyId, direction, cardId }) for ownership verification.',
        'card-ownership-mismatch',
      )
    }
  }

  if (
    expectedOwner?.cardId !== undefined &&
    fsrs.cardId !== expectedOwner.cardId
  ) {
    throw new ReviewChainConflictError(
      `Current cardId "${fsrs.cardId}" does not match expectedOwner.cardId "${expectedOwner.cardId}".`,
      'card-ownership-mismatch',
    )
  }
}

function assertEntrySequenceInvariants(
  entry: ReviewLogEntry,
  seenSequences: Set<number>,
  seenUndoOperationIds?: Set<string>,
): void {
  if (!hasValidEntrySequenceMetadata(entry as unknown as Record<string, unknown>)) {
    throw new ReviewChainConflictError(
      `Review operation "${entry.id}" has invalid event sequence or undo metadata.`,
      'invalid-event-sequence',
    )
  }

  if (entry.createdSequence !== undefined) {
    if (seenSequences.has(entry.createdSequence)) {
      throw new ReviewChainConflictError(
        `Duplicate card event sequence ${entry.createdSequence} on review "${entry.id}".`,
        'invalid-event-sequence',
      )
    }
    seenSequences.add(entry.createdSequence)
  }

  if (entry.undoneSequence !== undefined) {
    if (seenSequences.has(entry.undoneSequence)) {
      throw new ReviewChainConflictError(
        `Duplicate card event sequence ${entry.undoneSequence} on review "${entry.id}".`,
        'invalid-event-sequence',
      )
    }
    seenSequences.add(entry.undoneSequence)
  }

  if (entry.undoOperationId !== undefined && seenUndoOperationIds !== undefined) {
    if (seenUndoOperationIds.has(entry.undoOperationId)) {
      throw new ReviewChainConflictError(
        `Duplicate undoOperationId "${entry.undoOperationId}" in chain.`,
        'duplicate-operation-id',
      )
    }
    seenUndoOperationIds.add(entry.undoOperationId)
  }
}

function assertParentChildSequenceOrder(
  parent: ReviewLogEntry,
  child: ReviewLogEntry,
): void {
  if (
    parent.createdSequence !== undefined &&
    child.createdSequence !== undefined &&
    child.createdSequence <= parent.createdSequence
  ) {
    throw new ReviewChainConflictError(
      `Child review "${child.id}" createdSequence (${child.createdSequence}) must exceed parent "${parent.id}" createdSequence (${parent.createdSequence}).`,
      'invalid-event-sequence',
    )
  }

  if (
    parent.undoneAt !== undefined &&
    child.undoneAt !== undefined &&
    parent.undoneSequence !== undefined &&
    child.undoneSequence !== undefined &&
    parent.undoneSequence <= child.undoneSequence
  ) {
    throw new ReviewChainConflictError(
      `Undone parent review "${parent.id}" undoneSequence (${parent.undoneSequence}) must exceed undone child "${child.id}" undoneSequence (${child.undoneSequence}).`,
      'invalid-event-sequence',
    )
  }
}

/**
 * Validates all active and soft-undone `ReviewLogEntry` records belonging to one
 * `(vocabularyId, direction)` card, enforcing chain continuity, cycle freedom,
 * unique per-card event sequences, and causal `parent -> child` sequence ordering.
 */
export function validateCardReviewLogGroup(
  cardLogs: readonly ReviewLogEntry[],
): {
  activeOrdered: ReviewLogEntry[]
  undoneById: Map<string, ReviewLogEntry>
} {
  if (cardLogs.length === 0) {
    return { activeOrdered: [], undoneById: new Map() }
  }

  const { vocabularyId, direction } = cardLogs[0]
  const allById = new Map<string, ReviewLogEntry>()
  const seenSequences = new Set<number>()
  const seenUndoOperationIds = new Set<string>()
  const activeEntries: ReviewLogEntry[] = []
  const undoneById = new Map<string, ReviewLogEntry>()

  for (const entry of cardLogs) {
    if (entry.vocabularyId !== vocabularyId || entry.direction !== direction) {
      throw new ReviewChainConflictError(
        'Review log chain contains entries from different cards or directions.',
        'mixed-card-scope',
      )
    }

    assertSnapshotMatchesEntryOwner(entry)

    if (allById.has(entry.id)) {
      throw new ReviewChainConflictError(
        `Duplicate review operation id "${entry.id}" in chain.`,
        'duplicate-operation-id',
      )
    }

    assertEntrySequenceInvariants(entry, seenSequences, seenUndoOperationIds)
    allById.set(entry.id, entry)

    if (entry.undoneAt === undefined) {
      activeEntries.push(entry)
    } else {
      undoneById.set(entry.id, entry)
    }
  }

  const activeOrdered = orderReviewLogChain(activeEntries)

  // Validate every soft-undone entry has an intact, cycle-free predecessor path,
  // matching snapshot continuity, and valid parent -> child sequence ordering.
  for (const undone of undoneById.values()) {
    const visited = new Set<string>([undone.id])
    let cursor: ReviewLogEntry = undone

    while (cursor.previousReviewLogId !== null) {
      const parent = allById.get(cursor.previousReviewLogId)
      if (!parent) {
        throw new ReviewChainConflictError(
          `Undone review operation "${cursor.id}" references missing predecessor "${cursor.previousReviewLogId}".`,
          'missing-predecessor',
        )
      }

      if (visited.has(parent.id)) {
        throw new ReviewChainConflictError(
          'Cycle detected in review operation chain.',
          'cycle-detected',
        )
      }

      if (
        !areKnowledgeStatesEqual(
          parent.nextKnowledgeState,
          cursor.previousKnowledgeState,
        )
      ) {
        throw new ReviewChainConflictError(
          `Snapshot discontinuity between review "${parent.id}" and "${cursor.id}".`,
          'snapshot-continuity-mismatch',
        )
      }

      assertParentChildSequenceOrder(parent, cursor)

      visited.add(parent.id)
      cursor = parent
    }
  }

  return { activeOrdered, undoneById }
}

/**
 * Orders a single `(vocabularyId, direction)` operation set strictly by its
 * `previousReviewLogId -> id` chain, without using timestamps.
 * Explicitly detects duplicate IDs, divergent branches (forks), missing predecessors,
 * cycles, ownership mismatches, snapshot discontinuities, and sequence violations.
 */
export function orderReviewLogChain(
  entries: readonly ReviewLogEntry[],
): ReviewLogEntry[] {
  if (entries.length === 0) {
    return []
  }

  const { vocabularyId, direction } = entries[0]
  const byId = new Map<string, ReviewLogEntry>()
  const seenSequences = new Set<number>()
  const seenUndoOperationIds = new Set<string>()

  for (const entry of entries) {
    if (entry.vocabularyId !== vocabularyId || entry.direction !== direction) {
      throw new ReviewChainConflictError(
        'Review log chain contains entries from different cards or directions.',
        'mixed-card-scope',
      )
    }

    assertSnapshotMatchesEntryOwner(entry)

    if (byId.has(entry.id)) {
      throw new ReviewChainConflictError(
        `Duplicate review operation id "${entry.id}" in chain.`,
        'duplicate-operation-id',
      )
    }

    assertEntrySequenceInvariants(entry, seenSequences, seenUndoOperationIds)
    byId.set(entry.id, entry)
  }

  const byPreviousId = new Map<string | null, ReviewLogEntry>()

  for (const entry of entries) {
    if (
      entry.previousReviewLogId !== null &&
      !byId.has(entry.previousReviewLogId)
    ) {
      throw new ReviewChainConflictError(
        `Review operation "${entry.id}" references missing predecessor "${entry.previousReviewLogId}".`,
        'missing-predecessor',
      )
    }

    const conflicting = byPreviousId.get(entry.previousReviewLogId)
    if (conflicting) {
      const parentLabel =
        entry.previousReviewLogId === null
          ? 'initial state (null)'
          : `"${entry.previousReviewLogId}"`

      throw new ReviewChainConflictError(
        `Divergent review chain branch after ${parentLabel}: "${conflicting.id}" vs "${entry.id}".`,
        'divergent-branch',
      )
    }

    byPreviousId.set(entry.previousReviewLogId, entry)
  }

  const ordered: ReviewLogEntry[] = []
  let current = byPreviousId.get(null)

  while (current !== undefined) {
    if (ordered.length > 0) {
      const previous = ordered[ordered.length - 1]
      if (
        !areKnowledgeStatesEqual(
          previous.nextKnowledgeState,
          current.previousKnowledgeState,
        )
      ) {
        throw new ReviewChainConflictError(
          `Snapshot discontinuity between review "${previous.id}" and "${current.id}".`,
          'snapshot-continuity-mismatch',
        )
      }

      assertParentChildSequenceOrder(previous, current)
    }

    ordered.push(current)
    current = byPreviousId.get(current.id)
  }

  if (ordered.length !== entries.length) {
    throw new ReviewChainConflictError(
      'Cycle detected in review operation chain.',
      'cycle-detected',
    )
  }

  return ordered
}

/**
 * Reconciles a card's persisted `KnowledgeState` against its operation chain
 * idempotently, without relying on timestamp comparisons. Heals both interrupted
 * forward Review WAL writes and interrupted Undo WAL writes (`undoneAt`).
 */
export function reconcileKnowledgeState(
  currentState: KnowledgeState | undefined,
  cardLogs: readonly ReviewLogEntry[],
  expectedOwner?: SrsCardOwner,
): ReconcileKnowledgeResult {
  const { activeOrdered, undoneById } = validateCardReviewLogGroup(cardLogs)
  assertStateMatchesOwnerContext(currentState, cardLogs, expectedOwner)

  if (currentState?.lastReviewLogId !== undefined) {
    const appliedIndex = activeOrdered.findIndex(
      (entry) => entry.id === currentState.lastReviewLogId,
    )

    if (appliedIndex !== -1) {
      if (
        !areKnowledgeStatesEqual(
          currentState,
          activeOrdered[appliedIndex].nextKnowledgeState,
        )
      ) {
        throw new ReviewChainConflictError(
          `Card state does not match recorded snapshot of operation "${currentState.lastReviewLogId}".`,
          'snapshot-continuity-mismatch',
        )
      }

      if (appliedIndex === activeOrdered.length - 1) {
        return {
          status: 'up-to-date',
          knowledgeState: structuredClone(currentState),
          appliedLogIds: [],
        }
      }

      const activeTail = activeOrdered[activeOrdered.length - 1]
      return {
        status: 'reconciled',
        knowledgeState: structuredClone(activeTail.nextKnowledgeState),
        appliedLogIds: activeOrdered
          .slice(appliedIndex + 1)
          .map((entry) => entry.id),
      }
    }

    // Check if the card projection is lagging behind a committed Undo WAL entry
    const undoneCurrent = undoneById.get(currentState.lastReviewLogId)
    if (!undoneCurrent) {
      throw new ReviewChainConflictError(
        `Card references unknown or forked review operation "${currentState.lastReviewLogId}".`,
        'unknown-card-review-id',
      )
    }

    if (!areKnowledgeStatesEqual(currentState, undoneCurrent.nextKnowledgeState)) {
      throw new ReviewChainConflictError(
        `Card state does not match recorded snapshot of undone operation "${currentState.lastReviewLogId}".`,
        'snapshot-continuity-mismatch',
      )
    }

    const rolledBackUndoneIds: string[] = [undoneCurrent.id]
    let earliestUndone = undoneCurrent
    while (
      earliestUndone.previousReviewLogId !== null &&
      undoneById.has(earliestUndone.previousReviewLogId)
    ) {
      earliestUndone = undoneById.get(earliestUndone.previousReviewLogId)!
      rolledBackUndoneIds.push(earliestUndone.id)
    }

    if (activeOrdered.length === 0) {
      return {
        status: 'reconciled',
        knowledgeState: earliestUndone.previousKnowledgeState
          ? structuredClone(earliestUndone.previousKnowledgeState)
          : undefined,
        appliedLogIds: rolledBackUndoneIds,
      }
    }

    const activeTail = activeOrdered[activeOrdered.length - 1]
    if (earliestUndone.previousReviewLogId === null) {
      if (
        !areKnowledgeStatesEqual(
          earliestUndone.previousKnowledgeState,
          activeOrdered[0].previousKnowledgeState,
        )
      ) {
        throw new ReviewChainConflictError(
          'Initial snapshot of undone operation diverges from active review chain.',
          'initial-state-mismatch',
        )
      }

      return {
        status: 'reconciled',
        knowledgeState: structuredClone(activeTail.nextKnowledgeState),
        appliedLogIds: [
          ...rolledBackUndoneIds,
          ...activeOrdered.map((entry) => entry.id),
        ],
      }
    }

    const baseActiveIndex = activeOrdered.findIndex(
      (entry) => entry.id === earliestUndone.previousReviewLogId,
    )
    if (baseActiveIndex === -1) {
      throw new ReviewChainConflictError(
        `Undone review "${earliestUndone.id}" references predecessor "${earliestUndone.previousReviewLogId}" outside active chain.`,
        'unknown-card-review-id',
      )
    }

    return {
      status: 'reconciled',
      knowledgeState: structuredClone(activeTail.nextKnowledgeState),
      appliedLogIds: [
        ...rolledBackUndoneIds,
        ...activeOrdered.slice(baseActiveIndex + 1).map((entry) => entry.id),
      ],
    }
  }

  if (activeOrdered.length === 0) {
    return {
      status: 'up-to-date',
      knowledgeState: currentState ? structuredClone(currentState) : undefined,
      appliedLogIds: [],
    }
  }

  if (
    !areKnowledgeStatesEqual(
      currentState ?? null,
      activeOrdered[0].previousKnowledgeState,
    )
  ) {
    throw new ReviewChainConflictError(
      'Pre-FSRS card state does not match the initial snapshot of the review chain.',
      'initial-state-mismatch',
    )
  }

  const activeTail = activeOrdered[activeOrdered.length - 1]
  return {
    status: 'reconciled',
    knowledgeState: structuredClone(activeTail.nextKnowledgeState),
    appliedLogIds: activeOrdered.map((entry) => entry.id),
  }
}

/**
 * Computes the exact restored `KnowledgeState | null` when undoing a specific
 * `targetReviewLogId` on a card's active operation chain. Never substitutes another
 * active review when `targetReviewLogId` is already undone or superseded.
 */
export function resolveUndoKnowledgeState(
  currentState: KnowledgeState | undefined,
  cardLogs: readonly ReviewLogEntry[],
  targetReviewLogId: string,
  expectedOwner?: SrsCardOwner,
): UndoKnowledgeResult {
  if (!isTrimmedId(targetReviewLogId)) {
    throw new TypeError(
      'Invalid targetReviewLogId: expected a non-empty trimmed string.',
    )
  }

  let activeOrdered: ReviewLogEntry[]
  let undoneById: Map<string, ReviewLogEntry>

  try {
    const validated = validateCardReviewLogGroup(cardLogs)
    activeOrdered = validated.activeOrdered
    undoneById = validated.undoneById
    assertStateMatchesOwnerContext(currentState, cardLogs, expectedOwner)
  } catch (error) {
    if (error instanceof ReviewChainConflictError) {
      return {
        status: 'chain-conflict',
        reason: error.reason,
        message: error.message,
      }
    }
    throw error
  }

  const activeTail =
    activeOrdered.length > 0 ? activeOrdered[activeOrdered.length - 1] : null

  if (undoneById.has(targetReviewLogId)) {
    return {
      status: 'undo-target-conflict',
      targetReviewLogId,
      activeTailLogId: activeTail ? activeTail.id : null,
    }
  }

  if (activeTail === null) {
    if (currentState?.lastReviewLogId !== undefined) {
      return {
        status: 'chain-conflict',
        reason: 'unknown-card-review-id',
        message: `Card references review operation "${currentState.lastReviewLogId}", but no active review operation exists.`,
      }
    }

    return {
      status: 'nothing-to-undo',
    }
  }

  if (activeTail.id !== targetReviewLogId) {
    return {
      status: 'undo-target-conflict',
      targetReviewLogId,
      activeTailLogId: activeTail.id,
    }
  }

  if (
    currentState === undefined ||
    currentState.lastReviewLogId !== activeTail.id
  ) {
    return {
      status: 'chain-conflict',
      reason: 'unknown-card-review-id',
      message: `Cannot undo review "${activeTail.id}": card is currently at "${currentState?.lastReviewLogId ?? 'unreviewed'}".`,
    }
  }

  if (!areKnowledgeStatesEqual(currentState, activeTail.nextKnowledgeState)) {
    return {
      status: 'chain-conflict',
      reason: 'snapshot-continuity-mismatch',
      message: `Cannot undo review "${activeTail.id}": current card state diverges from the recorded post-review snapshot.`,
    }
  }

  return {
    status: 'ready',
    undoneLogId: targetReviewLogId,
    restoredKnowledgeState: activeTail.previousKnowledgeState
      ? structuredClone(activeTail.previousKnowledgeState)
      : null,
  }
}
