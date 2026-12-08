/** Persistent local delivery upload and dismissal state for shared collaboration sessions. */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

const MAX_RECORDS = 500
const SHA256_RE = /^[\da-f]{64}$/iu

/** Persisted status record for one delivered file in a shared knowledge base. */
export interface DeliveryStateRecord {
  readonly base_id: string
  readonly key: string
  readonly content_sha256: string
  readonly document_id?: string | undefined
  readonly dismissed?: boolean | undefined
  readonly version_status_code?: string | undefined
  readonly publish_status_code?: string | undefined
  readonly updated_at: number
}

/** Disk-backed store for collaboration delivery upload and dismissal records. */
export interface DeliveryStateStore {
  /**
   * Read the persisted record for one knowledge base and delivery key.
   * @param baseId - Shared knowledge base UUID.
   * @param key - Stable local delivery coordinate (`sessionId:seq:index`).
   * @returns The persisted record, or null when absent.
   */
  get(baseId: string, key: string): Promise<DeliveryStateRecord | null>
  /**
   * Persist one or more delivery state records atomically on disk.
   * @param records - Records to insert or replace.
   */
  upsert(records: readonly DeliveryStateRecord[]): Promise<void>
}

function entryId(baseId: string, key: string): string {
  return `${baseId}:${key}`
}

function parseRecord(raw: unknown): DeliveryStateRecord | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const row = raw as Record<string, unknown>
  if (typeof row.base_id !== 'string' || !row.base_id) return undefined
  if (typeof row.key !== 'string' || !row.key) return undefined
  if (typeof row.content_sha256 !== 'string' || !SHA256_RE.test(row.content_sha256)) return undefined
  if (typeof row.updated_at !== 'number' || !Number.isFinite(row.updated_at)) return undefined
  return {
    base_id: row.base_id,
    key: row.key,
    content_sha256: row.content_sha256.toLowerCase(),
    ...(typeof row.document_id === 'string' && row.document_id ? { document_id: row.document_id } : {}),
    ...(typeof row.dismissed === 'boolean' ? { dismissed: row.dismissed } : {}),
    ...(typeof row.version_status_code === 'string' && row.version_status_code
      ? { version_status_code: row.version_status_code }
      : {}),
    ...(typeof row.publish_status_code === 'string' && row.publish_status_code
      ? { publish_status_code: row.publish_status_code }
      : {}),
    updated_at: row.updated_at,
  }
}

/**
 * Create a serialized, atomic JSON store under the collaboration home directory for one ERP origin.
 * @param apiOrigin - Configured ERP API origin URL.
 * @returns Store scoped to that ERP origin.
 */
export function createDeliveryStateStore(apiOrigin: string): DeliveryStateStore {
  const originDigest = createHash('sha256').update(new URL(apiOrigin).origin).digest('hex')
  const dir = join(resolveDshHome(), 'erp-collaboration', originDigest)
  const filePath = join(dir, 'delivery-state.json')
  const records = new Map<string, DeliveryStateRecord>()
  let loaded: Promise<void> | undefined
  let writeChain: Promise<void> = Promise.resolve()

  function ensureLoaded(): Promise<void> {
    if (loaded !== undefined) return loaded
    loaded = (async () => {
      try {
        const text = await readFile(filePath, 'utf8')
        const parsed = JSON.parse(text) as { records?: unknown }
        if (!Array.isArray(parsed.records)) return
        for (const item of parsed.records) {
          const valid = parseRecord(item)
          if (valid !== undefined) records.set(entryId(valid.base_id, valid.key), valid)
        }
      } catch (_error) {
        // Missing or unreadable state starts empty; next write recreates the file cleanly.
      }
    })()
    return loaded
  }

  function prune(): void {
    if (records.size <= MAX_RECORDS) return
    const ordered = [...records.entries()].sort((left, right) => left[1].updated_at - right[1].updated_at)
    const excess = ordered.length - MAX_RECORDS
    for (let index = 0; index < excess; index += 1) {
      const oldest = ordered[index]
      if (oldest !== undefined) records.delete(oldest[0])
    }
  }

  async function flush(): Promise<void> {
    await mkdir(dir, { recursive: true })
    const tmpPath = `${filePath}.tmp`
    const payload = JSON.stringify({ version: 1, records: [...records.values()] })
    await writeFile(tmpPath, payload, 'utf8')
    await rename(tmpPath, filePath)
  }

  return {
    async get(baseId, key) {
      await ensureLoaded()
      return records.get(entryId(baseId, key)) ?? null
    },
    async upsert(entries) {
      if (entries.length === 0) return
      await ensureLoaded()
      for (const item of entries) {
        const valid = parseRecord(item)
        if (valid === undefined) continue
        records.set(entryId(valid.base_id, valid.key), valid)
      }
      prune()
      writeChain = writeChain.catch(() => undefined).then(() => flush())
      await writeChain
    },
  }
}
