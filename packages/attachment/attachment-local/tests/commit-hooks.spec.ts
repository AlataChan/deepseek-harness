import { constants } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import type { NormalizationPolicy } from '../src/normalization.ts'
import {
  commitPreparedImageFile,
  normalizedImagePath,
  prepareImageFile,
  readImageFile,
} from '../src/store.ts'

const fsFaults = vi.hoisted(() => ({
  events: [] as string[],
  linkCalls: 0,
  failChmodOnTarget: false,
  failSyncDirectoryPath: undefined as string | undefined,
  failReadFilePath: undefined as string | undefined,
  reset(): void {
    this.events.length = 0
    this.linkCalls = 0
    this.failChmodOnTarget = false
    this.failSyncDirectoryPath = undefined
    this.failReadFilePath = undefined
  },
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async link(...args: Parameters<typeof actual.link>): ReturnType<typeof actual.link> {
      fsFaults.linkCalls += 1
      fsFaults.events.push('link:start')
      try {
        await actual.link(...args)
        fsFaults.events.push('link:ok')
      } catch (error) {
        fsFaults.events.push('link:err')
        throw error
      }
    },
    async unlink(...args: Parameters<typeof actual.unlink>): ReturnType<typeof actual.unlink> {
      fsFaults.events.push('unlink')
      return actual.unlink(...args)
    },
    async chmod(...args: Parameters<typeof actual.chmod>): ReturnType<typeof actual.chmod> {
      const targetPath = String(args[0])
      const mode = args[1]
      if (mode === 0o400) {
        fsFaults.events.push('chmod:target')
        if (fsFaults.failChmodOnTarget) {
          const failure = Object.assign(new Error(`injected chmod failure on ${targetPath}`), { code: 'EACCES' })
          throw failure
        }
      }
      return actual.chmod(...args)
    },
    async open(...args: Parameters<typeof actual.open>): ReturnType<typeof actual.open> {
      const path = String(args[0])
      if (args[1] === constants.O_RDONLY) {
        fsFaults.events.push(`sync-dir:${path}`)
        if (fsFaults.failSyncDirectoryPath === path) {
          const failure = Object.assign(new Error(`injected dir sync failure on ${path}`), { code: 'EIO' })
          throw failure
        }
      }
      return actual.open(...args)
    },
    async readFile(...args: Parameters<typeof actual.readFile>): ReturnType<typeof actual.readFile> {
      const path = typeof args[0] === 'string' ? args[0] : ''
      if (fsFaults.failReadFilePath === path) {
        const failure = Object.assign(new Error(`injected read failure on ${path}`), { code: 'EIO' })
        throw failure
      }
      return actual.readFile(...args)
    },
  }
})

const PNG = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC',
  'base64',
))

const POLICY: NormalizationPolicy = { maxPixels: 2048 * 2048, maxDimension: 8192, maxBytes: 1024 * 1024 }

const LIMITS: ImageAttachmentLimits = {
  maxImageBytes: 1024,
  maxImagesPerMessage: 2,
  maxMessageImageBytes: 2048,
  maxImagePixels: 16,
  maxImageDimension: 2000,
  mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
}

const roots: string[] = []

async function createStorageRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-attachment-hooks-'))
  roots.push(dir)
  return join(dir, 'attachments', 'v1')
}

afterEach(async () => {
  fsFaults.reset()
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('commitPreparedImageFile publication hooks', () => {
  it('keeps two-argument callers unchanged', async () => {
    const storageRoot = await createStorageRoot()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)

    const ref = await commitPreparedImageFile(storageRoot, prepared)

    expect(ref).toEqual(prepared.ref)
    expect(await readdir(join(storageRoot, 'tmp'))).toEqual([])
    await expect(readImageFile(storageRoot, ref)).resolves.toEqual({ ref, data: PNG })
  })

  it('denies publication before linking when canPublish returns false and cleans up staging', async () => {
    const storageRoot = await createStorageRoot()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const target = normalizedImagePath(storageRoot, prepared.ref)
    const parent = dirname(target)
    const onPublished = vi.fn()

    fsFaults.reset()
    await expect(commitPreparedImageFile(storageRoot, prepared, {
      canPublish: () => {
        fsFaults.events.push('canPublish')
        return false
      },
      onPublished,
    })).rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })

    expect(fsFaults.linkCalls).toBe(0)
    expect(onPublished).not.toHaveBeenCalled()
    expect(await readdir(join(storageRoot, 'tmp'))).toEqual([])
    await expect(access(target)).rejects.toThrow()
    // Directory preparation completed before canPublish ran, and staging was removed afterward.
    const canPublishIndex = fsFaults.events.indexOf('canPublish')
    expect(canPublishIndex).toBeGreaterThan(-1)
    expect(fsFaults.events.slice(canPublishIndex)).toEqual(['canPublish', 'unlink'])
    if (process.platform !== 'win32') {
      expect((await stat(parent)).isDirectory()).toBe(true)
    }
  })

  it('denies publication before linking when an identical object already exists without modifying or deleting it', async () => {
    const storageRoot = await createStorageRoot()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const target = normalizedImagePath(storageRoot, prepared.ref)
    await commitPreparedImageFile(storageRoot, prepared)
    const beforeStat = await stat(target)
    const onPublished = vi.fn()

    fsFaults.reset()
    await expect(commitPreparedImageFile(storageRoot, prepared, {
      canPublish: () => false,
      onPublished,
    })).rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })

    expect(fsFaults.linkCalls).toBe(0)
    expect(onPublished).not.toHaveBeenCalled()
    expect(await readdir(join(storageRoot, 'tmp'))).toEqual([])
    expect(new Uint8Array(await readFile(target))).toEqual(PNG)
    expect((await stat(target)).ino).toBe(beforeStat.ino)
  })

  it('propagates canPublish exceptions verbatim without linking, EEXIST classification, or retry', async () => {
    const storageRoot = await createStorageRoot()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const target = normalizedImagePath(storageRoot, prepared.ref)
    const eexistLike = Object.assign(new Error('revoked before link'), { code: 'EEXIST' })
    const canPublish = vi.fn(() => {
      throw eexistLike
    })
    const onPublished = vi.fn()

    fsFaults.reset()
    await expect(commitPreparedImageFile(storageRoot, prepared, {
      canPublish,
      onPublished,
    })).rejects.toBe(eexistLike)

    expect(canPublish).toHaveBeenCalledTimes(1)
    expect(fsFaults.linkCalls).toBe(0)
    expect(onPublished).not.toHaveBeenCalled()
    expect(await readdir(join(storageRoot, 'tmp'))).toEqual([])
    await expect(access(target)).rejects.toThrow()
  })

  it('calls onPublished(true) synchronously right after new link and before unlink, chmod, or directory fsync', async () => {
    const storageRoot = await createStorageRoot()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const target = normalizedImagePath(storageRoot, prepared.ref)
    const published: boolean[] = []

    fsFaults.reset()
    const ref = await commitPreparedImageFile(storageRoot, prepared, {
      canPublish: () => {
        fsFaults.events.push('canPublish')
        return true
      },
      onPublished: (created) => {
        published.push(created)
        fsFaults.events.push(`onPublished:${String(created)}`)
      },
    })

    expect(ref).toEqual(prepared.ref)
    expect(published).toEqual([true])
    expect(fsFaults.linkCalls).toBe(1)
    const canIndex = fsFaults.events.indexOf('canPublish')
    const linkStartIndex = fsFaults.events.indexOf('link:start')
    const linkOkIndex = fsFaults.events.indexOf('link:ok')
    const publishedIndex = fsFaults.events.indexOf('onPublished:true')
    const unlinkIndex = fsFaults.events.indexOf('unlink')
    const chmodIndex = fsFaults.events.indexOf('chmod:target')
    expect(linkStartIndex).toBe(canIndex + 1)
    expect(linkOkIndex).toBe(linkStartIndex + 1)
    expect(publishedIndex).toBe(linkOkIndex + 1)
    expect(unlinkIndex).toBe(publishedIndex + 1)
    expect(chmodIndex).toBe(unlinkIndex + 1)
    if (process.platform !== 'win32') {
      const bucketSyncIndex = fsFaults.events.indexOf(`sync-dir:${dirname(target)}`, publishedIndex)
      expect(bucketSyncIndex).toBeGreaterThan(chmodIndex)
    }
    expect(await readdir(join(storageRoot, 'tmp'))).toEqual([])
  })

  it('calls onPublished(false) synchronously on verified deduplication without stats inference', async () => {
    const storageRoot = await createStorageRoot()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const target = normalizedImagePath(storageRoot, prepared.ref)
    await commitPreparedImageFile(storageRoot, prepared)
    const published: boolean[] = []

    fsFaults.reset()
    const ref = await commitPreparedImageFile(storageRoot, prepared, {
      onPublished: (created) => {
        published.push(created)
        fsFaults.events.push(`onPublished:${String(created)}`)
      },
    })

    expect(ref).toEqual(prepared.ref)
    expect(published).toEqual([false])
    expect(fsFaults.linkCalls).toBe(1)
    const linkErrIndex = fsFaults.events.indexOf('link:err')
    const publishedIndex = fsFaults.events.indexOf('onPublished:false')
    const unlinkIndex = fsFaults.events.indexOf('unlink')
    const chmodIndex = fsFaults.events.indexOf('chmod:target')
    expect(publishedIndex).toBe(linkErrIndex + 1)
    expect(unlinkIndex).toBe(publishedIndex + 1)
    expect(chmodIndex).toBe(unlinkIndex + 1)
    expect(new Uint8Array(await readFile(target))).toEqual(PNG)
  })

  it('still reports onPublished(true) and retains the linked object when chmod or directory sync fails', async () => {
    const chmodRoot = await createStorageRoot()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const chmodTarget = normalizedImagePath(chmodRoot, prepared.ref)
    const chmodNotifications: boolean[] = []

    fsFaults.reset()
    fsFaults.failChmodOnTarget = true
    await expect(commitPreparedImageFile(chmodRoot, prepared, {
      onPublished: created => chmodNotifications.push(created),
    })).rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })

    expect(chmodNotifications).toEqual([true])
    expect(await readdir(join(chmodRoot, 'tmp'))).toEqual([])
    expect(new Uint8Array(await readFile(chmodTarget))).toEqual(PNG)

    if (process.platform !== 'win32') {
      const syncRoot = await createStorageRoot()
      const syncTarget = normalizedImagePath(syncRoot, prepared.ref)
      const syncNotifications: boolean[] = []

      fsFaults.reset()
      fsFaults.failSyncDirectoryPath = dirname(syncTarget)
      await expect(commitPreparedImageFile(syncRoot, prepared, {
        onPublished: created => syncNotifications.push(created),
      })).rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })

      expect(syncNotifications).toEqual([true])
      expect(await readdir(join(syncRoot, 'tmp'))).toEqual([])
      expect(new Uint8Array(await readFile(syncTarget))).toEqual(PNG)
    }
  })

  it('still reports onPublished(false) and preserves the shared object when chmod or directory sync fails on dedup', async () => {
    const storageRoot = await createStorageRoot()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const target = normalizedImagePath(storageRoot, prepared.ref)
    await commitPreparedImageFile(storageRoot, prepared)

    const chmodNotifications: boolean[] = []
    fsFaults.reset()
    fsFaults.failChmodOnTarget = true
    await expect(commitPreparedImageFile(storageRoot, prepared, {
      onPublished: created => chmodNotifications.push(created),
    })).rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })

    expect(chmodNotifications).toEqual([false])
    expect(await readdir(join(storageRoot, 'tmp'))).toEqual([])
    expect(new Uint8Array(await readFile(target))).toEqual(PNG)

    if (process.platform !== 'win32') {
      const syncNotifications: boolean[] = []
      fsFaults.reset()
      fsFaults.failSyncDirectoryPath = dirname(target)
      await expect(commitPreparedImageFile(storageRoot, prepared, {
        onPublished: created => syncNotifications.push(created),
      })).rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })

      expect(syncNotifications).toEqual([false])
      expect(await readdir(join(storageRoot, 'tmp'))).toEqual([])
      expect(new Uint8Array(await readFile(target))).toEqual(PNG)
    }
  })

  it('preserves onPublished(true/false) knowledge across subsequent read failures without deleting the object', async () => {
    const storageRoot = await createStorageRoot()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const target = normalizedImagePath(storageRoot, prepared.ref)
    const firstEvents: boolean[] = []
    const secondEvents: boolean[] = []

    const ref = await commitPreparedImageFile(storageRoot, prepared, {
      onPublished: created => firstEvents.push(created),
    })
    fsFaults.failReadFilePath = target
    await expect(readImageFile(storageRoot, ref)).rejects.toMatchObject({ code: 'ATTACHMENT_READ_FAILED' })
    fsFaults.failReadFilePath = undefined
    expect(firstEvents).toEqual([true])
    expect(new Uint8Array(await readFile(target))).toEqual(PNG)

    await commitPreparedImageFile(storageRoot, prepared, {
      onPublished: created => secondEvents.push(created),
    })
    fsFaults.failReadFilePath = target
    await expect(readImageFile(storageRoot, ref)).rejects.toMatchObject({ code: 'ATTACHMENT_READ_FAILED' })
    fsFaults.failReadFilePath = undefined
    expect(secondEvents).toEqual([false])
    expect(new Uint8Array(await readFile(target))).toEqual(PNG)
  })

  it('propagates onPublished exceptions without EEXIST classification, retry, or deleting the published object', async () => {
    const newRoot = await createStorageRoot()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const newTarget = normalizedImagePath(newRoot, prepared.ref)
    const newError = Object.assign(new Error('onPublished new failure'), { code: 'EEXIST' })
    const onNew = vi.fn(() => {
      throw newError
    })

    fsFaults.reset()
    await expect(commitPreparedImageFile(newRoot, prepared, {
      onPublished: onNew,
    })).rejects.toBe(newError)

    expect(onNew).toHaveBeenCalledTimes(1)
    expect(onNew).toHaveBeenCalledWith(true)
    expect(fsFaults.linkCalls).toBe(1)
    expect(await readdir(join(newRoot, 'tmp'))).toEqual([])
    expect(new Uint8Array(await readFile(newTarget))).toEqual(PNG)

    const dedupError = Object.assign(new Error('onPublished dedup failure'), { code: 'EEXIST' })
    const onDedup = vi.fn(() => {
      throw dedupError
    })

    fsFaults.reset()
    await expect(commitPreparedImageFile(newRoot, prepared, {
      onPublished: onDedup,
    })).rejects.toBe(dedupError)

    expect(onDedup).toHaveBeenCalledTimes(1)
    expect(onDedup).toHaveBeenCalledWith(false)
    expect(fsFaults.linkCalls).toBe(1)
    expect(await readdir(join(newRoot, 'tmp'))).toEqual([])
    expect(new Uint8Array(await readFile(newTarget))).toEqual(PNG)
  })

  it('does not call onPublished when an existing target fails digest verification', async () => {
    const storageRoot = await createStorageRoot()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const target = normalizedImagePath(storageRoot, prepared.ref)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, Uint8Array.of(9, 8, 7))
    await chmod(target, 0o400)
    const onPublished = vi.fn()

    await expect(commitPreparedImageFile(storageRoot, prepared, {
      canPublish: () => true,
      onPublished,
    })).rejects.toMatchObject({ code: 'ATTACHMENT_CORRUPT' })

    expect(onPublished).not.toHaveBeenCalled()
    expect(await readdir(join(storageRoot, 'tmp'))).toEqual([])
  })
})
