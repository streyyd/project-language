import type {
  StorageLockManager,
  StorageLockRequestOptions,
} from '../storageLock'

export interface LockAcquisitionRecord {
  readonly sequence: number
  readonly name: string
  readonly queueDepthAtEnqueue: number
}

export interface InMemoryLockManager extends StorageLockManager {
  readonly acquisitions: readonly LockAcquisitionRecord[]
  readonly maxObservedQueueDepth: number
  isHeld(name: string): boolean
  pendingCount(name: string): number
}

interface QueuedWaiter {
  run: () => void
}

export interface CreateInMemoryLockManagerOptions {
  /**
   * Optional async hook invoked right after a lock is granted and before the
   * critical-section callback executes (useful for deterministic barrier tests).
   */
  onBeforeEnter?: (record: LockAcquisitionRecord) => void | Promise<void>
}

/**
 * Deterministic FIFO exclusive lock manager strictly for Node/Vitest tests.
 * Never imported by production runtime modules.
 */
export function createInMemoryLockManager(
  managerOptions?: CreateInMemoryLockManagerOptions,
): InMemoryLockManager {
  const heldLocks = new Set<string>()
  const waitQueues = new Map<string, QueuedWaiter[]>()
  const acquisitions: LockAcquisitionRecord[] = []
  let nextSequence = 1
  let maxObservedQueueDepth = 0

  function releaseAndWakeNext(name: string): void {
    const queue = waitQueues.get(name)
    const nextWaiter = queue?.shift()

    if (queue && queue.length === 0) {
      waitQueues.delete(name)
    }

    if (nextWaiter) {
      nextWaiter.run()
    } else {
      heldLocks.delete(name)
    }
  }

  return {
    acquisitions,
    get maxObservedQueueDepth() {
      return maxObservedQueueDepth
    },
    isHeld(name: string): boolean {
      return heldLocks.has(name)
    },
    pendingCount(name: string): number {
      return waitQueues.get(name)?.length ?? 0
    },
    request<T>(
      name: string,
      options: StorageLockRequestOptions,
      callback: () => Promise<T>,
    ): Promise<T> {
      if (options.mode !== 'exclusive') {
        return Promise.reject(
          new Error(`Unsupported lock mode "${String(options.mode)}".`),
        )
      }

      return new Promise<T>((resolve, reject) => {
        const currentPending = waitQueues.get(name)?.length ?? 0
        const queueDepthAtEnqueue =
          (heldLocks.has(name) ? 1 : 0) + currentPending
        if (queueDepthAtEnqueue > maxObservedQueueDepth) {
          maxObservedQueueDepth = queueDepthAtEnqueue
        }

        const executeCriticalSection = () => {
          // Grant on microtask boundary to match browser navigator.locks.request semantics
          void Promise.resolve()
            .then(async () => {
              const record: LockAcquisitionRecord = {
                sequence: nextSequence++,
                name,
                queueDepthAtEnqueue,
              }
              acquisitions.push(record)

              if (managerOptions?.onBeforeEnter) {
                await managerOptions.onBeforeEnter(record)
              }

              return await callback()
            })
            .then(resolve, reject)
            .finally(() => {
              releaseAndWakeNext(name)
            })
        }

        if (!heldLocks.has(name)) {
          heldLocks.add(name)
          executeCriticalSection()
        } else {
          const existingQueue = waitQueues.get(name)
          if (existingQueue) {
            existingQueue.push({ run: executeCriticalSection })
          } else {
            waitQueues.set(name, [{ run: executeCriticalSection }])
          }
        }
      })
    },
  }
}
