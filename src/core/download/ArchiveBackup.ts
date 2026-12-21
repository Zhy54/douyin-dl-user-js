import { archiveHistory, parseArchiveJSON } from "./ArchiveHistory"
import { directoryPicker, writablePermission, writeArchiveFile } from "./BatchArchive"
import { ARCHIVE_LIMIT_SETTING, DEFAULT_ARCHIVE_MIB, filterArchive, MIB, splitArchive, validateArchiveLimit, type ArchiveExportFilter } from "./ArchiveVolumes"

const BACKUP = "backup"
const BACKUP_FOLDER = "backup-folder"
const BACKUP_LOCK = "dy-dl-local-archive-backup"
const JSON_TYPE = "application/json"
const POINTER = "最新备份.txt"
const VOLUME_NAME = /^下载历史-(\d{5,})\.json$/

export function archiveSavePicker() {
  const page = typeof unsafeWindow === "undefined" ? window : unsafeWindow
  return (
    page as Window & {
      showSaveFilePicker?: (options: { suggestedName: string; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<FileSystemFileHandle>
    }
  ).showSaveFilePicker?.bind(page)
}

export function canChooseArchiveBackup() {
  return Boolean(archiveSavePicker() && navigator.locks)
}

export function canChooseArchiveFolder() {
  return Boolean(directoryPicker() && navigator.locks)
}

export async function archiveLimitMiB() {
  return (await archiveHistory.setting<number>(ARCHIVE_LIMIT_SETTING)) ?? DEFAULT_ARCHIVE_MIB
}

export function setArchiveLimitMiB(value: number) {
  return archiveHistory.saveSetting(ARCHIVE_LIMIT_SETTING, validateArchiveLimit(value))
}

export async function archiveExportVolumes(filter: ArchiveExportFilter, limit: number) {
  return splitArchive(filterArchive(await archiveHistory.snapshot(), filter), validateArchiveLimit(limit) * MIB)
}

function volumeName(index: number) {
  return `下载历史-${String(index + 1).padStart(5, "0")}.json`
}

async function writeVolumes(folder: FileSystemDirectoryHandle, volumes: string[]) {
  for (const [index, json] of volumes.entries()) {
    const handle = await folder.getFileHandle(volumeName(index), { create: true })
    await writeArchiveFile(handle, new Blob([json], { type: JSON_TYPE }))
  }
  // Only prune old trailing volumes inside a directory created for this feature.
  const excess: string[] = []
  for await (const entry of folder.values()) {
    const index = VOLUME_NAME.exec(entry.name)?.[1]
    if (entry.kind === "file" && index && Number(index) > volumes.length) excess.push(entry.name)
  }
  for (const name of excess) await folder.removeEntry(name)
}

export async function exportArchiveFolder(filter: ArchiveExportFilter, limit: number) {
  const picker = directoryPicker()
  if (!picker || !canChooseArchiveFolder()) throw new Error("当前浏览器不支持选择导出目录。")
  const root = await picker({ mode: "readwrite" })
  const volumes = await archiveExportVolumes(filter, limit)
  const name = `抖音下载历史-${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 8)}`
  const folder = await root.getDirectoryHandle(name, { create: true })
  await writeVolumes(folder, volumes)
  return { count: volumes.length, name }
}

async function saveFolderBackup(folder: FileSystemDirectoryHandle) {
  const pointer = await folder.getFileHandle(POINTER, { create: true })
  const active = (await (await pointer.getFile()).text()).trim().split("\n")[0]
  if (active && active !== "A" && active !== "B") throw new Error("备份目录的索引无法读取。")
  const next = active === "A" ? "B" : "A"
  const volumes = await archiveExportVolumes({ from: "", to: "" }, await archiveLimitMiB())
  const slot = await folder.getDirectoryHandle(next, { create: true })
  await writeVolumes(slot, volumes)
  await writeArchiveFile(pointer, new Blob([`${next}\n请从该子目录导入本次的全部 ${volumes.length} 个 JSON。\n`], { type: "text/plain;charset=utf-8" }))
}

export async function chooseArchiveBackupFolder() {
  const picker = directoryPicker()
  if (!picker || !canChooseArchiveFolder()) throw new Error("当前浏览器不支持选择备份目录。")
  const root = await picker({ mode: "readwrite" })
  const folder = await root.getDirectoryHandle(`抖音历史自动备份-${crypto.randomUUID().slice(0, 8)}`, { create: true })
  return navigator.locks.request(BACKUP_LOCK, async () => {
    await saveFolderBackup(folder)
    await archiveHistory.saveSetting(BACKUP_FOLDER, folder)
    return folder.name
  })
}

async function saveBackup(handle: FileSystemFileHandle) {
  const volumes = await archiveExportVolumes({ from: "", to: "" }, await archiveLimitMiB())
  if (volumes.length !== 1) throw new Error("历史超过单个 JSON 上限，请选择自动备份目录。")
  const existing = await handle.getFile()
  if (existing.size) {
    try {
      parseArchiveJSON(await existing.text())
    } catch {
      throw new Error("备份文件已有其他内容，请选择新的 JSON 文件。")
    }
  }
  await writeArchiveFile(handle, new Blob(volumes, { type: JSON_TYPE }))
}

export async function chooseArchiveBackup(): Promise<string> {
  const picker = archiveSavePicker()
  if (!picker || !canChooseArchiveBackup()) throw new Error("当前浏览器不支持选择自动备份文件。")
  const handle = await picker({ suggestedName: "douyin-local-archive.json", types: [{ description: "JSON", accept: { [JSON_TYPE]: [".json"] } }] })
  return navigator.locks.request(BACKUP_LOCK, async () => {
    await saveBackup(handle)
    await archiveHistory.saveSetting(BACKUP, handle)
    await archiveHistory.saveSetting(BACKUP_FOLDER, null)
    return handle.name
  })
}

export async function archiveBackupName(): Promise<string | undefined> {
  const folder = await archiveHistory.setting<FileSystemDirectoryHandle | null>(BACKUP_FOLDER)
  return folder?.name ?? (await archiveHistory.setting<FileSystemFileHandle>(BACKUP))?.name
}

export async function disableArchiveBackup() {
  await navigator.locks.request(BACKUP_LOCK, async () => {
    await archiveHistory.saveSetting(BACKUP, null)
    await archiveHistory.saveSetting(BACKUP_FOLDER, null)
  })
}

export async function backupArchiveAfterBatch(): Promise<string | undefined> {
  if (!navigator.locks) return
  return navigator.locks
    .request(BACKUP_LOCK, async () => {
      const folder = await archiveHistory.setting<FileSystemDirectoryHandle | null>(BACKUP_FOLDER)
      if (folder) {
        if ((await writablePermission(folder).queryPermission({ mode: "readwrite" })) !== "granted") return "自动备份目录缺少写入权限，请重新选择目录。"
        await saveFolderBackup(folder)
        return "本地下载记录已分卷备份。"
      }
      const handle = await archiveHistory.setting<FileSystemFileHandle>(BACKUP)
      if (!handle) return
      if ((await writablePermission(handle).queryPermission({ mode: "readwrite" })) !== "granted") {
        return "自动备份缺少写入权限，请在下载历史中重新选择备份文件。"
      }
      await saveBackup(handle)
      return "本地下载记录已自动备份。"
    })
    .catch((error) => error instanceof Error ? error.message : "自动备份失败，请在下载历史中检查备份位置。")
}
