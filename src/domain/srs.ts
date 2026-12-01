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
 * `elapsedDays` is intentionally omitted here because native `ts-fsrs@6.0.1` cards
 * do not store `elapsedDays` (`prepareParsedReview` computes elapsed days dynamically
 * from `lastReviewAt` / `dueAt` and `now`). `elapsedDays` is recorded on each
 * `ReviewLogEntry` as an event-level historical metric instead.
 */
export interface FsrsPersistedState {
  algorithm: SrsAlgorithm
  cardId: string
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
}

export type ReviewChainConflictReason =
  | 'mixed-card-scope'
  | 'duplicate-operation-id'
  | 'divergent-branch'
  | 'missing-predecessor'
  | 'cycle-detected'
  | 'unknown-card-review-id'
  | 'initial-state-mismatch'
  | 'snapshot-continuity-mismatch'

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

export interface UndoKnowledgeResult {
  undoneLogId: string
  restoredKnowledgeState: KnowledgeState | null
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
      (value.lastReviewLogId === undefined ||
        isTrimmedId(value.lastReviewLogId)) &&
      (value.lastReviewedAt === undefined ||
        isCanonicalUtcTimestamp(value.lastReviewedAt))
    )
  }

  return (
    isTrimmedId(value.lastReviewLogId) &&
    isCanonicalUtcTimestamp(value.lastReviewedAt) &&
    value.lastReviewedAt === value.fsrs.lastReviewedAt
  )
}

export function isReviewLogEntry(value: unknown): value is ReviewLogEntry {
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
    !isKnowledgeState(value.nextKnowledgeState)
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

  const isLapse = value.rating === 'again' && prev.fsrs.state === 'review'
  const expectedLapses = prev.fsrs.lapses + (isLapse ? 1 : 0)

  return (
    nextFsrs.cardId === prev.fsrs.cardId &&
    nextFsrs.reps === prev.fsrs.reps + 1 &&
    nextFsrs.lapses === expectedLapses
  )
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

/**
 * Orders a single `(vocabularyId, direction)` operation set strictly by its
 * `previousReviewLogId -> id` chain, without using timestamps.
 * Explicitly detects duplicate IDs, divergent branches (forks), missing predecessors,
 * cycles, and snapshot discontinuities.
 */
export function orderReviewLogChain(
  entries: readonly ReviewLogEntry[],
): ReviewLogEntry[] {
  if (entries.length === 0) {
    return []
  }

  const { vocabularyId, direction } = entries[0]
  const byId = new Map<string, ReviewLogEntry>()

  for (const entry of entries) {
    if (entry.vocabularyId !== vocabularyId || entry.direction !== direction) {
      throw new ReviewChainConflictError(
        'Review log chain contains entries from different cards or directions.',
        'mixed-card-scope',
      )
    }

    if (byId.has(entry.id)) {
      throw new ReviewChainConflictError(
        `Duplicate review operation id "${entry.id}" in chain.`,
        'duplicate-operation-id',
      )
    }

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
 * idempotently, without relying on timestamp comparisons.
 */
export function reconcileKnowledgeState(
  currentState: KnowledgeState | undefined,
  cardLogs: readonly ReviewLogEntry[],
): ReconcileKnowledgeResult {
  const ordered = orderReviewLogChain(cardLogs)

  if (ordered.length === 0) {
    if (currentState?.lastReviewLogId !== undefined) {
      throw new ReviewChainConflictError(
        `Card references review operation "${currentState.lastReviewLogId}", which is missing from review history.`,
        'unknown-card-review-id',
      )
    }

    return {
      status: 'up-to-date',
      knowledgeState: currentState ? structuredClone(currentState) : undefined,
      appliedLogIds: [],
    }
  }

  const tail = ordered[ordered.length - 1]

  if (currentState?.lastReviewLogId !== undefined) {
    const appliedIndex = ordered.findIndex(
      (entry) => entry.id === currentState.lastReviewLogId,
    )

    if (appliedIndex === -1) {
      throw new ReviewChainConflictError(
        `Card references unknown or forked review operation "${currentState.lastReviewLogId}".`,
        'unknown-card-review-id',
      )
    }

    if (
      !areKnowledgeStatesEqual(
        currentState,
        ordered[appliedIndex].nextKnowledgeState,
      )
    ) {
      throw new ReviewChainConflictError(
        `Card state does not match recorded snapshot of operation "${currentState.lastReviewLogId}".`,
        'snapshot-continuity-mismatch',
      )
    }

    if (appliedIndex === ordered.length - 1) {
      return {
        status: 'up-to-date',
        knowledgeState: structuredClone(currentState),
        appliedLogIds: [],
      }
    }

    return {
      status: 'reconciled',
      knowledgeState: structuredClone(tail.nextKnowledgeState),
      appliedLogIds: ordered.slice(appliedIndex + 1).map((entry) => entry.id),
    }
  }

  if (!areKnowledgeStatesEqual(currentState ?? null, ordered[0].previousKnowledgeState)) {
    throw new ReviewChainConflictError(
      'Pre-FSRS card state does not match the initial snapshot of the review chain.',
      'initial-state-mismatch',
    )
  }

  return {
    status: 'reconciled',
    knowledgeState: structuredClone(tail.nextKnowledgeState),
    appliedLogIds: ordered.map((entry) => entry.id),
  }
}

/**
 * Computes the exact restored `KnowledgeState | null` when undoing the tail review
 * of a card's operation chain. Returns `null` when the card had no `KnowledgeState`
 * prior to the undone review.
 */
export function resolveUndoKnowledgeState(
  currentState: KnowledgeState | undefined,
  cardLogs: readonly ReviewLogEntry[],
): UndoKnowledgeResult {
  const ordered = orderReviewLogChain(cardLogs)

  if (ordered.length === 0 || currentState === undefined) {
    throw new ReviewChainConflictError(
      'Cannot undo review: no applied review operation exists.',
      'unknown-card-review-id',
    )
  }

  const tail = ordered[ordered.length - 1]

  if (currentState.lastReviewLogId !== tail.id) {
    throw new ReviewChainConflictError(
      `Cannot undo review "${tail.id}": card is currently at "${currentState.lastReviewLogId ?? 'unreviewed'}".`,
      'unknown-card-review-id',
    )
  }

  if (!areKnowledgeStatesEqual(currentState, tail.nextKnowledgeState)) {
    throw new ReviewChainConflictError(
      `Cannot undo review "${tail.id}": current card state diverges from the recorded post-review snapshot.`,
      'snapshot-continuity-mismatch',
    )
  }

  return {
    undoneLogId: tail.id,
    restoredKnowledgeState: tail.previousKnowledgeState
      ? structuredClone(tail.previousKnowledgeState)
      : null,
  }
}
