import { StorageError } from './storage'

export const SRS_STORAGE_LOCK_NAME = 'project-language:srs-storage' as const

declare const STORAGE_LOCK_BRAND: unique symbol

/**
 * Opaque capability token proving the caller is currently executing inside
 * an active exclusive `withStorageLock` critical section.
 */
export interface StorageLockToken {
  readonly [STORAGE_LOCK_BRAND]: true
}

export interface StorageLockRequestOptions {
  readonly mode: 'exclusive'
}

export interface StorageLockManager {
  request<T>(
    name: string,
    options: StorageLockRequestOptions,
    callback: () => Promise<T>,
  ): Promise<T>
}

export interface StorageLockOptions {
  readonly lockManager?: StorageLockManager
}

export class StorageLockUnavailableError extends StorageError {
  readonly reason = 'lock-unavailable' as const

  constructor(
    message = 'Web Locks API (navigator.locks) is unavailable; refusing to modify shared SRS storage without an exclusive lock.',
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'StorageLockUnavailableError'
  }
}

const activeLockTokens = new WeakSet<StorageLockToken>()
const internalLockedCapabilities = new WeakMap<object, unknown>()

function createLockToken(): StorageLockToken {
  const token = Object.freeze({}) as StorageLockToken
  activeLockTokens.add(token)
  return token
}

function revokeLockToken(token: StorageLockToken): void {
  activeLockTokens.delete(token)
}

/**
 * Runtime + compile-time guard ensuring internal `*Unlocked` storage mutators
 * cannot be invoked outside an active `withStorageLock` critical section.
 */
export function assertActiveStorageLockToken(token: StorageLockToken): void {
  if (
    typeof token !== 'object' ||
    token === null ||
    !activeLockTokens.has(token)
  ) {
    throw new StorageError(
      'Internal unlocked storage operation requires an active exclusive storage lock token.',
    )
  }
}

/**
 * Binds module-private `*Unlocked` primitives to an owner reference without
 * exposing `*Unlocked` functions on any module's public export surface.
 */
export function bindInternalLockedCapability<TOwner extends object, TCapability>(
  owner: TOwner,
  capability: TCapability,
): TOwner {
  internalLockedCapabilities.set(owner, capability)
  return owner
}

/**
 * Retrieves module-private `*Unlocked` primitives strictly while holding an active
 * `StorageLockToken` inside `withStorageLock`.
 */
export function getInternalLockedCapability<TCapability>(
  token: StorageLockToken,
  owner: object,
): TCapability {
  assertActiveStorageLockToken(token)
  const capability = internalLockedCapabilities.get(owner)
  if (capability === undefined) {
    throw new StorageError('Internal locked storage capability is not bound.')
  }
  return capability as TCapability
}

interface NavigatorWithLocks {
  readonly locks?: {
    readonly request?: unknown
  }
}

function resolveLockManager(
  explicitLockManager?: StorageLockManager,
): StorageLockManager {
  if (explicitLockManager !== undefined) {
    if (
      typeof explicitLockManager !== 'object' ||
      explicitLockManager === null ||
      typeof explicitLockManager.request !== 'function'
    ) {
      throw new StorageLockUnavailableError(
        'Provided storage lockManager is invalid: expected an object with a request() method.',
      )
    }

    return explicitLockManager
  }

  const nav =
    typeof globalThis !== 'undefined' && 'navigator' in globalThis
      ? (globalThis.navigator as NavigatorWithLocks | undefined)
      : undefined

  const browserLocks = nav?.locks
  if (
    browserLocks !== undefined &&
    browserLocks !== null &&
    typeof browserLocks.request === 'function'
  ) {
    const typedBrowserLocks = browserLocks as StorageLockManager
    return {
      request<T>(
        name: string,
        options: StorageLockRequestOptions,
        callback: () => Promise<T>,
      ): Promise<T> {
        return typedBrowserLocks.request<T>(name, options, callback)
      },
    }
  }

  throw new StorageLockUnavailableError()
}

/**
 * Executes `callback` under the single shared exclusive Web Lock
 * `'project-language:srs-storage'`. Fails closed with `StorageLockUnavailableError`
 * when browser Web Locks are unavailable and no explicit test `lockManager` was supplied.
 */
export async function withStorageLock<T>(
  callback: (lockToken: StorageLockToken) => T | Promise<T>,
  options?: StorageLockOptions,
): Promise<T> {
  const manager = resolveLockManager(options?.lockManager)

  return manager.request(
    SRS_STORAGE_LOCK_NAME,
    { mode: 'exclusive' },
    async () => {
      const token = createLockToken()
      try {
        return await callback(token)
      } finally {
        revokeLockToken(token)
      }
    },
  )
}
