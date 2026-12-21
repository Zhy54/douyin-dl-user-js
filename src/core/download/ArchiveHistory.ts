import type { MediaLite } from "../../types/lite"
import { AUTHOR_KEY_PREFIX, mergeAuthorHistory, parseRegisteredAuthors, type AuthorObservation, type RegisteredAuthor } from "./AuthorRegisterData"

export interface ArchiveMedia {
  workId: string
  kind: "image" | "video" | "cover"
  index: number
}

export function contentParts(media: MediaLite): Array<Pick<ArchiveMedia, "kind" | "index">> {
  return Array.isArray(media.images) && media.images.length
    ? Array.from(media.images, (item, index) => ({ kind: item?.video ? "video" : "image", index: index + 1 }))
    : [{ kind: "video", index: 1 }]
}

export const partKey = ({ kind, index }: Pick<ArchiveMedia, "kind" | "index">) => `${kind}:${index}`

function browserDownloadKey(workId: string, type: "content" | "cover") {
  return `browser-download:${workId}:${type}`
}

export interface ArchiveRecord extends ArchiveMedia {
  directoryId: string
  filename: string
  bytes: number
  sha256: string
  savedAt: number
  relativeDirectory?: string[]
}

export interface ArchiveDirectory {
  id: string
  label: string
  handle: FileSystemDirectoryHandle
}

const DB_NAME = "dy-dl-local-archive"
const HISTORY = "files"
const DIRECTORIES = "directories"
const SETTINGS = "settings"

function archiveRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function archiveCommit(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
  })
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

export function validWorkId(id: unknown): id is string {
  return typeof id === "string" && /^\d{1,30}$/.test(id)
}

function validArchiveName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 255 &&
    !/[\\/:*?"<>|\x00-\x1f\x7f]|[. ]$|^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(value)
  )
}

function parseRecord(value: unknown): ArchiveRecord {
  if (!value || typeof value !== "object") throw new Error("历史文件包含无效记录")
  const { workId, kind, index, directoryId, filename, bytes, sha256, savedAt, relativeDirectory } = value as Partial<ArchiveRecord>
  if (
    !validWorkId(workId) ||
    (kind !== "image" && kind !== "video" && kind !== "cover") ||
    !positiveInteger(index) ||
    typeof directoryId !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(directoryId) ||
    !validArchiveName(filename) ||
    (relativeDirectory !== undefined && (!Array.isArray(relativeDirectory) || !relativeDirectory.every(validArchiveName))) ||
    !positiveInteger(bytes) ||
    typeof sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    !positiveInteger(savedAt) ||
    savedAt > 8.64e15
  ) {
    throw new Error("历史文件包含无效记录")
  }
  return { workId, kind, index, directoryId, filename, bytes, sha256, savedAt, ...(relativeDirectory && { relativeDirectory }) }
}

function parseArchiveBackup(json: string) {
  let data
  try {
    data = JSON.parse(json)
  } catch {
    throw new Error("无法读取历史 JSON")
  }
  if (data?.format !== DB_NAME || ![1, 2].includes(data.version) || !Array.isArray(data.files)) {
    throw new Error("历史文件格式或版本不受支持")
  }
  return { files: data.files.map(parseRecord) as ArchiveRecord[], authors: parseRegisteredAuthors(data.authors) }
}

export function parseArchiveJSON(json: string): ArchiveRecord[] {
  return parseArchiveBackup(json).files
}

export class ArchiveHistory {
  private connection?: Promise<IDBDatabase>

  private database(): Promise<IDBDatabase> {
    this.connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        db.createObjectStore(DIRECTORIES, { keyPath: "id" })
        db.createObjectStore(SETTINGS)
        const files = db.createObjectStore(HISTORY, { keyPath: ["workId", "kind", "index", "directoryId", "filename"] })
        files.createIndex("media", ["workId", "kind", "index"])
      }
      request.onblocked = () => reject(new Error("本地记录存储正在由其他页面使用"))
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => {
          db.close()
          this.connection = undefined
        }
        resolve(db)
      }
    }).catch((error) => {
      this.connection = undefined
      throw error
    })
    return this.connection
  }

  async directories(): Promise<ArchiveDirectory[]> {
    const db = await this.database()
    return archiveRequest(db.transaction(DIRECTORIES).objectStore(DIRECTORIES).getAll())
  }

  async directory(id: string): Promise<ArchiveDirectory | undefined> {
    const db = await this.database()
    return archiveRequest(db.transaction(DIRECTORIES).objectStore(DIRECTORIES).get(id))
  }

  async setting<T>(key: string): Promise<T | undefined> {
    const db = await this.database()
    return archiveRequest(db.transaction(SETTINGS).objectStore(SETTINGS).get(key))
  }

  async saveSetting(key: string, value: unknown): Promise<void> {
    const db = await this.database()
    const tx = db.transaction(SETTINGS, "readwrite")
    tx.objectStore(SETTINGS).put(value, key)
    await archiveCommit(tx)
  }

  async saveDirectory(directory: ArchiveDirectory): Promise<void> {
    const db = await this.database()
    const tx = db.transaction(DIRECTORIES, "readwrite")
    tx.objectStore(DIRECTORIES).put(directory)
    await archiveCommit(tx)
  }

  async forMedia({ workId, kind, index }: ArchiveMedia): Promise<ArchiveRecord[]> {
    const db = await this.database()
    return archiveRequest(db.transaction(HISTORY).objectStore(HISTORY).index("media").getAll([workId, kind, index]))
  }

  async forWorks(workIds: string[]) {
    if (!workIds.length) return []
    const db = await this.database()
    const tx = db.transaction([HISTORY, SETTINGS])
    const files = tx.objectStore(HISTORY)
    const settings = tx.objectStore(SETTINGS)
    return Promise.all(
      workIds.map(async (workId) => {
        // 利用现有的复合主键前缀，只读取当前页面涉及的作品。
        const [records, browserContent, browserCover] = await Promise.all([
          archiveRequest<ArchiveRecord[]>(files.getAll(IDBKeyRange.bound([workId], [workId, []], false, true))),
          archiveRequest<string | undefined>(settings.get(browserDownloadKey(workId, "content"))),
          archiveRequest<boolean | undefined>(settings.get(browserDownloadKey(workId, "cover"))),
        ])
        return { workId, records, browserContent, browserCover }
      }),
    )
  }

  async recordBrowserDownload(workId: string | undefined, type: "content" | "cover", parts?: string): Promise<void> {
    if (!validWorkId(workId)) return
    try {
      await this.saveSetting(browserDownloadKey(workId, type), type === "cover" ? true : parts)
    } catch (error) {
      console.warn("[dy-dl]保存普通下载记录失败", error)
    }
  }

  async record(record: ArchiveRecord): Promise<void> {
    const db = await this.database()
    const tx = db.transaction(HISTORY, "readwrite")
    tx.objectStore(HISTORY).put(record)
    await archiveCommit(tx)
  }

  async count(): Promise<number> {
    const db = await this.database()
    return archiveRequest(db.transaction(HISTORY).objectStore(HISTORY).count())
  }

  async registeredAuthors(): Promise<RegisteredAuthor[]> {
    const db = await this.database()
    const range = IDBKeyRange.bound(AUTHOR_KEY_PREFIX, AUTHOR_KEY_PREFIX + "\uffff")
    return archiveRequest(db.transaction(SETTINGS).objectStore(SETTINGS).getAll(range))
  }

  async observeAuthor(secUid: string, observed: AuthorObservation, hasDownload: boolean): Promise<boolean> {
    const db = await this.database()
    const tx = db.transaction(SETTINGS, "readwrite")
    const settings = tx.objectStore(SETTINGS)
    const key = AUTHOR_KEY_PREFIX + secUid
    const request = settings.get(key)
    let changed = false
    request.onsuccess = () => {
      const prior: RegisteredAuthor | undefined = request.result
      if (!prior && !hasDownload) return
      const latest = prior?.history[prior.history.length - 1]
      if (latest && observed.observedAt < latest.observedAt) return
      const nickname = observed.nickname || latest?.nickname
      const douyinId = observed.douyinId || latest?.douyinId
      if (latest && latest.nickname === nickname && latest.douyinId === douyinId) return
      changed = true
      settings.put({ secUid, history: [...(prior?.history ?? []), { nickname, douyinId, observedAt: observed.observedAt }] }, key)
    }
    await archiveCommit(tx)
    return changed
  }

  async exportJSON(): Promise<string> {
    const db = await this.database()
    const tx = db.transaction([HISTORY, SETTINGS])
    const authorRange = IDBKeyRange.bound(AUTHOR_KEY_PREFIX, AUTHOR_KEY_PREFIX + "\uffff")
    const [files, authors] = await Promise.all([
      archiveRequest<ArchiveRecord[]>(tx.objectStore(HISTORY).getAll()),
      archiveRequest<RegisteredAuthor[]>(tx.objectStore(SETTINGS).getAll(authorRange)),
    ])
    return JSON.stringify({ format: DB_NAME, version: 2, files: files.map(parseRecord), ...(authors.length && { authors }) })
  }

  async importJSON(json: string): Promise<number> {
    const { files, authors } = parseArchiveBackup(json)
    const db = await this.database()
    const tx = db.transaction([HISTORY, SETTINGS], "readwrite")
    const store = tx.objectStore(HISTORY)
    for (const file of files) {
      const key = [file.workId, file.kind, file.index, file.directoryId, file.filename]
      const request = store.get(key)
      request.onsuccess = () => {
        const existing: ArchiveRecord | undefined = request.result
        if (!existing || file.savedAt > existing.savedAt || (file.relativeDirectory && !existing.relativeDirectory && file.savedAt === existing.savedAt)) {
          store.put({ ...file, relativeDirectory: file.relativeDirectory ?? existing?.relativeDirectory })
        }
      }
    }
    const settings = tx.objectStore(SETTINGS)
    for (const author of authors) {
      const key = AUTHOR_KEY_PREFIX + author.secUid
      const request = settings.get(key)
      request.onsuccess = () => {
        const prior: RegisteredAuthor | undefined = request.result
        settings.put({ secUid: author.secUid, history: mergeAuthorHistory(prior?.history ?? [], author.history) }, key)
      }
    }
    await archiveCommit(tx)
    return files.length
  }
}

export const archiveHistory = new ArchiveHistory()
