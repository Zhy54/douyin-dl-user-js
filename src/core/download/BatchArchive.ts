import { normalizeFilename } from "../../utils/string"
import { Emitter } from "../Emitter"
import { archiveHistory, type ArchiveDirectory, type ArchiveHistory, type ArchiveMedia, type ArchiveRecord } from "./ArchiveHistory"
import { archivePath } from "./ArchivePathTemplate"

export type ArchiveSink = (blob: Blob, filename: string) => Promise<void>

interface WritablePermission {
  queryPermission(options: { mode: "read" | "readwrite" }): Promise<PermissionState>
  requestPermission(options: { mode: "read" | "readwrite" }): Promise<PermissionState>
}

const DESTINATION_KEY = "default-destination"
const DESTINATION_CHANNEL = "dy-dl-archive-destination"
const LOCK = "dy-dl-local-archive"
const READ = { mode: "read" } as const
const READ_WRITE = { mode: "readwrite" } as const

export const DIRECTORY_PERMISSION_ERROR = "保存目录没有写入权限，请重新授权或选择目录。"
export const REFERENCE_PERMISSION_ERROR = "旧存档目录无法读取，请在「本地保存目录」中重新授权或选择目录。"
export class ArchiveSettingsUnavailable extends Error {}
class ArchiveReferenceUnavailable extends Error {}

export function directoryPicker() {
  const page = typeof unsafeWindow === "undefined" ? window : unsafeWindow
  return (
    page as Window & {
      showDirectoryPicker?: (options: { mode: "read" | "readwrite"; startIn?: FileSystemDirectoryHandle }) => Promise<FileSystemDirectoryHandle>
    }
  ).showDirectoryPicker?.bind(page)
}

export function writablePermission(handle: FileSystemHandle): WritablePermission {
  return handle as FileSystemHandle & WritablePermission
}

function errorName(error: unknown): string | undefined {
  return error && typeof error === "object" && "name" in error && typeof error.name === "string" ? error.name : undefined
}

export function archiveWriteError(error: unknown): string {
  if (error instanceof ArchiveReferenceUnavailable) return error.message
  switch (errorName(error)) {
    case "NotAllowedError":
    case "SecurityError":
      return DIRECTORY_PERMISSION_ERROR
    case "NotFoundError":
      return "保存目录或文件已无法访问，请重新选择目录后重试。"
    case "QuotaExceededError":
      return "写入失败，磁盘空间或浏览器存储配额不足。"
    default:
      return "本地文件写入或下载记录保存失败，请检查目录后重试。"
  }
}

async function ensureWritable(handle: FileSystemDirectoryHandle) {
  if ((await writablePermission(handle).queryPermission(READ_WRITE)) !== "granted") {
    throw new DOMException(DIRECTORY_PERMISSION_ERROR, "NotAllowedError")
  }
}

async function fingerprint(blob: Blob): Promise<string> {
  const buffer = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

async function fileHandle(directory: FileSystemDirectoryHandle, name: string): Promise<FileSystemFileHandle | "directory" | null> {
  try {
    return await directory.getFileHandle(name)
  } catch (error) {
    if (errorName(error) === "NotFoundError") return null
    if (errorName(error) === "TypeMismatchError") return "directory"
    throw error
  }
}

async function matches(handle: FileSystemFileHandle, bytes: number, sha256: string): Promise<boolean> {
  try {
    const file = await handle.getFile()
    return file.size === bytes && (await fingerprint(file)) === sha256
  } catch (error) {
    if (errorName(error) === "NotFoundError") return false
    throw error
  }
}

function withSuffix(filename: string, number: number): string {
  const dot = filename.lastIndexOf(".")
  const suffix = ` (${number})`
  const extension = dot > 0 ? filename.slice(dot) : ""
  const shortExtension = Array.from(extension).reduce((result, char) => {
    return result.length + char.length <= 254 - suffix.length ? result + char : result
  }, "")
  const base = dot > 0 ? filename.slice(0, dot) : filename
  const shortened = normalizeFilename(base, { maxLength: 255 - shortExtension.length - suffix.length })
  return shortened + suffix + shortExtension
}

export async function writeArchiveFile(handle: FileSystemFileHandle, contents: Blob) {
  const stream = await handle.createWritable()
  try {
    await stream.write(contents)
    await stream.close()
  } catch (error) {
    await stream.abort().catch(() => {})
    throw error
  }
}

async function registerDirectory(handle: FileSystemDirectoryHandle, label: string, history: ArchiveHistory): Promise<ArchiveDirectory> {
  const entries = await history.directories()
  let id: string = crypto.randomUUID()
  for (const entry of entries) {
    if (!(await handle.isSameEntry(entry.handle))) continue
    id = entry.id
    break
  }
  const directory = { handle, label, id }
  await history.saveDirectory(directory)
  return directory
}

async function handleMatches(directory: FileSystemDirectoryHandle, record: ArchiveRecord) {
  const file = await fileHandle(directory, record.filename)
  return Boolean(file && file !== "directory" && (await matches(file, record.bytes, record.sha256)))
}

export class ArchiveLookup {
  private folders = new Map<string, Promise<FileSystemDirectoryHandle>>()
  private referenceFiles?: Promise<Map<string, FileSystemDirectoryHandle[]>>

  constructor(
    private readonly history: ArchiveHistory,
    readonly reference?: FileSystemDirectoryHandle,
  ) {}

  private folder(path: string[]) {
    const key = path.join("/")
    let folder = this.folders.get(key)
    if (!folder) {
      folder = (async () => {
        let directory = this.reference!
        for (const name of path) directory = await directory.getDirectoryHandle(name)
        return directory
      })().catch((error) => {
        this.folders.delete(key)
        throw error
      })
      this.folders.set(key, folder)
    }
    return folder
  }

  private async scanReference(root: FileSystemDirectoryHandle) {
    const files = new Map<string, FileSystemDirectoryHandle[]>()
    const folders = [root]
    for (const folder of folders) {
      try {
        for await (const entry of folder.values()) {
          if (entry.kind === "directory") {
            folders.push(entry as FileSystemDirectoryHandle)
          } else {
            const locations = files.get(entry.name)
            if (locations) locations.push(folder)
            else files.set(entry.name, [folder])
          }
        }
      } catch (error) {
        if (folder === root || errorName(error) !== "NotFoundError") throw new ArchiveReferenceUnavailable(REFERENCE_PERMISSION_ERROR)
      }
    }
    return files
  }

  async hasFile(media: ArchiveMedia, destination?: ArchiveDirectory, digest?: string): Promise<boolean> {
    const records = await this.history.forMedia(media)
    for (const { relativeDirectory, ...record } of records) {
      if (digest && record.sha256 !== digest) continue
      if (destination && (await handleMatches(destination.handle, record))) {
        if (record.directoryId !== destination.id) await this.history.record({ ...record, directoryId: destination.id })
        return true
      }
      if (this.reference && relativeDirectory) {
        try {
          if (await handleMatches(await this.folder(relativeDirectory), record)) return true
        } catch (error) {
          if (errorName(error) !== "NotFoundError" && errorName(error) !== "TypeMismatchError") throw new ArchiveReferenceUnavailable(REFERENCE_PERMISSION_ERROR)
        }
      }
      if (record.directoryId === destination?.id) continue
      const registered = await this.history.directory(record.directoryId)
      if (!registered || (await writablePermission(registered.handle).queryPermission(READ).catch(() => "denied")) !== "granted") continue
      try {
        if (await handleMatches(registered.handle, record)) return true
      } catch (error) {
        if (errorName(error) !== "NotAllowedError" && errorName(error) !== "SecurityError") throw error
      }
    }
    if (this.reference && records.length) {
      // 旧档重新整理过时，按原文件名查找，再验证大小和 SHA-256。
      this.referenceFiles ??= this.scanReference(this.reference)
      const files = await this.referenceFiles
      for (const record of records) {
        if (digest && record.sha256 !== digest) continue
        for (const folder of files.get(record.filename) ?? []) {
          if (await handleMatches(folder, record)) return true
        }
      }
    }
    return false
  }
}

export class ArchiveBatch {
  private savedThisBatch = new Set<string>()
  private folderBatches = new Map<string, Promise<ArchiveBatch>>()

  constructor(
    readonly directory: ArchiveDirectory,
    readonly force: boolean,
    private readonly history: ArchiveHistory = archiveHistory,
    readonly template = "",
    readonly lookup = new ArchiveLookup(history),
  ) {}

  async forMedia(media: Parameters<typeof archivePath>[1]): Promise<ArchiveBatch> {
    const path = archivePath(this.template, media)
    if (path.length === 0) return this
    const key = path.join("/")
    const previous = this.folderBatches.get(key)
    if (previous) return previous
    const batch = navigator.locks
      .request(LOCK, async () => {
        await ensureWritable(this.directory.handle)
        let handle = this.directory.handle
        for (const name of path) handle = await handle.getDirectoryHandle(name, { create: true })
        const directory = await registerDirectory(handle, [this.directory.label, ...path].join(" / "), this.history)
        return new ArchiveBatch(directory, this.force, this.history, "", this.lookup)
      })
      .catch((error) => {
        this.folderBatches.delete(key)
        throw error
      })
    this.folderBatches.set(key, batch)
    return batch
  }

  async hasFile(media: ArchiveMedia): Promise<boolean> {
    if (this.force && !this.savedThisBatch.has(this.mediaKey(media))) return false
    await ensureWritable(this.directory.handle)
    return this.lookup.hasFile(media, this.directory)
  }

  async save(media: ArchiveMedia, blob: Blob, filename: string): Promise<void> {
    const { handle, id: directoryId } = this.directory
    const requestedName = normalizeFilename(filename)
    // Serialize the name check and publication across script tabs of this origin.
    await navigator.locks.request(LOCK, async () => {
      await ensureWritable(handle)
      const bytes = blob.size
      const sha256 = await fingerprint(blob)
      if (!this.force && (await this.lookup.hasFile(media, this.directory, sha256))) return
      let name = requestedName
      for (let number = 2; ; number++) {
        const existing = await fileHandle(handle, name)
        if (!existing) {
          const file = await handle.getFileHandle(name, { create: true })
          try {
            await writeArchiveFile(file, blob)
          } catch (error) {
            // create:true can leave an empty entry even if the write was aborted.
            try {
              if ((await file.getFile()).size === 0) await handle.removeEntry(name)
            } catch {}
            throw error
          }
          break
        }
        if (!this.force && existing !== "directory" && (await matches(existing, bytes, sha256))) break
        name = withSuffix(requestedName, number)
      }
      await this.history.record({ ...media, directoryId, filename: name, bytes, sha256, savedAt: Date.now() })
      if (this.force) this.savedThisBatch.add(this.mediaKey(media))
    })
  }

  private mediaKey({ workId, kind, index }: ArchiveMedia): string {
    return `${workId}/${kind}/${index}`
  }
}

export interface ArchiveDestinationSettings {
  enabled: boolean
  template: string
  root?: ArchiveDirectory
  reference?: FileSystemDirectoryHandle
}

export class BatchDestination extends Emitter<{ changed: []; saved: [] }> {
  forceNextBatch = false
  message = ""
  private readonly channel?: BroadcastChannel

  constructor(private readonly history = archiveHistory) {
    super()
    if (typeof window !== "undefined" && typeof window.BroadcastChannel === "function") {
      this.channel = new window.BroadcastChannel(DESTINATION_CHANNEL)
      this.channel.onmessage = ({ data }) => {
        if (data === "saved") this.destinationSaved()
      }
    }
  }

  get supported(): boolean {
    return Boolean(directoryPicker() && navigator.locks)
  }

  async read(): Promise<ArchiveDestinationSettings> {
    const saved = await this.history.setting<{ enabled: boolean; template: string; rootId?: string; reference?: FileSystemDirectoryHandle }>(DESTINATION_KEY)
    const rootId = saved?.rootId || (await this.history.setting<string>("root"))
    const root = rootId ? await this.history.directory(rootId) : undefined
    return { enabled: saved?.enabled ?? false, template: saved?.template ?? "", root, reference: saved?.reference }
  }

  async chooseRoot(previous?: ArchiveDirectory): Promise<ArchiveDirectory | undefined> {
    const picker = directoryPicker()
    if (!picker || !this.supported) throw new Error("当前浏览器不支持选择本地保存根目录。")
    try {
      const handle = await picker({ mode: "readwrite", startIn: previous?.handle })
      await ensureWritable(handle)
      return await navigator.locks.request(LOCK, () => registerDirectory(handle, handle.name, this.history))
    } catch (error) {
      if (errorName(error) === "AbortError") return
      throw error
    }
  }

  async authorize(root: ArchiveDirectory) {
    if ((await writablePermission(root.handle).requestPermission(READ_WRITE)) !== "granted") return false
    this.message = ""
    this.emit("changed")
    return true
  }

  async chooseReference(previous?: FileSystemDirectoryHandle) {
    const picker = directoryPicker()
    if (!picker) throw new ArchiveReferenceUnavailable(REFERENCE_PERMISSION_ERROR)
    try {
      return await picker({ mode: "read", startIn: previous })
    } catch (error) {
      if (errorName(error) === "AbortError") return
      throw new ArchiveReferenceUnavailable(REFERENCE_PERMISSION_ERROR)
    }
  }

  async authorizeReference(reference: FileSystemDirectoryHandle) {
    try {
      return (await writablePermission(reference).requestPermission(READ)) === "granted"
    } catch {
      throw new ArchiveReferenceUnavailable(REFERENCE_PERMISSION_ERROR)
    }
  }

  async save({ enabled, template, root, reference }: ArchiveDestinationSettings) {
    if (enabled && !root) throw new Error("请先选择并授权保存根目录。")
    archivePath(template)
    await this.history.saveSetting(DESTINATION_KEY, { enabled, template: template.trim(), rootId: root?.id, reference })
    this.channel?.postMessage("saved")
    this.destinationSaved()
  }

  private destinationSaved() {
    this.message = ""
    this.emit("saved")
    this.emit("changed")
  }

  async lookup(reference: FileSystemDirectoryHandle | undefined, force = false) {
    if (reference && !force) {
      const granted = await writablePermission(reference).queryPermission(READ).catch(() => "denied")
      if (granted !== "granted") throw new ArchiveReferenceUnavailable(REFERENCE_PERMISSION_ERROR)
    }
    return new ArchiveLookup(this.history, reference)
  }

  async ordinaryLookup() {
    const settings = await this.read().catch(() => undefined)
    return settings?.reference ? this.lookup(settings.reference) : undefined
  }

  async batch(force: boolean): Promise<ArchiveBatch | undefined> {
    const settings = await this.read().catch(() => undefined)
    if (!settings) throw new ArchiveSettingsUnavailable("无法读取本地保存目录设置。")
    const { enabled, template, root, reference } = settings
    if (!enabled) return
    const problem = !this.supported ? "当前浏览器不支持本地保存目录。" : !root ? "无法找到已配置的根目录。" : await ensureWritable(root.handle).then(() => "", archiveWriteError)
    if (problem || !root) {
      this.message = problem + " 请在设置的「本地保存目录」中处理。"
      this.emit("changed")
      throw new Error(this.message)
    }
    this.message = ""
    this.emit("changed")
    return new ArchiveBatch(root, force, this.history, template, await this.lookup(reference, force))
  }
}

export const batchDestination = new BatchDestination()
