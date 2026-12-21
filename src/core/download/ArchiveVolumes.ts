import { invalidPublicationRange, matchesPublicationRange, type PublicationRange } from "../../handlers/profile/PublicationRange"
import type { ArchiveRecord, ArchiveSnapshot } from "./ArchiveHistory"

export const DEFAULT_ARCHIVE_MIB = 10
export const MIB = 1024 * 1024
export const ARCHIVE_LIMIT_SETTING = "archive-json-limit-mib"

export interface ArchiveExportFilter extends PublicationRange {
  author?: string
  legacyName?: string
}

function filenameAuthor(file: ArchiveRecord): string {
  const shortId = BigInt(file.workId).toString(36)
  const marker = file.filename.indexOf(`_${shortId}_`)
  if (marker <= 0) return ""
  return file.filename.slice(0, marker).replace(file.kind === "cover" ? /^thumb_/ : /^$/, "")
}

export function validateArchiveLimit(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 100) throw new Error("单个 JSON 上限请输入 1–100 MiB 的整数。")
  return value
}

export function filterArchive(snapshot: ArchiveSnapshot, filter: ArchiveExportFilter): ArchiveSnapshot {
  if (invalidPublicationRange(filter)) throw new Error("下载开始日期不能晚于结束日期。")
  const legacyName = filter.legacyName?.trim()
  if (!filter.from && !filter.to && !filter.author && !legacyName) return snapshot
  const files = snapshot.files.filter((record) =>
    matchesPublicationRange(record.savedAt / 1000, filter) &&
    (!filter.author || (filter.author === "unknown" ? !record.authorSecUid : record.authorSecUid === filter.author)) &&
    (!legacyName || (!record.authorSecUid && filenameAuthor(record) === legacyName)),
  )
  const matchedAuthors = new Set(files.map((file) => file.authorSecUid))
  if (filter.author && filter.author !== "unknown" && !filter.from && !filter.to) matchedAuthors.add(filter.author)
  return { files, authors: snapshot.authors.filter((author) => matchedAuthors.has(author.secUid)) }
}

export function splitArchive(snapshot: ArchiveSnapshot, maxBytes: number): string[] {
  const encoder = new TextEncoder()
  const start = '{"format":"dy-dl-local-archive","version":2,"files":['
  const middle = '],"authors":['
  const end = "]}"
  const overhead = start.length + middle.length + end.length
  if (maxBytes < overhead) throw new Error("单个 JSON 上限太小。")
  const volumes: string[] = []
  let files: string[] = []
  let authors: string[] = []
  let bytes = overhead
  const flush = () => {
    volumes.push(start + files.join(",") + middle + authors.join(",") + end)
    files = []
    authors = []
    bytes = overhead
  }
  const append = (json: string, section: "files" | "authors") => {
    const size = encoder.encode(json).byteLength
    if (overhead + size > maxBytes) throw new Error("一条历史记录已经超过单个 JSON 上限。")
    const current = section === "files" ? files : authors
    if (bytes + size + Number(current.length > 0) > maxBytes) flush()
    const target = section === "files" ? files : authors
    bytes += size + Number(target.length > 0)
    target.push(json)
  }
  for (const record of snapshot.files) append(JSON.stringify(record), "files")
  for (const author of snapshot.authors) {
    const json = JSON.stringify(author)
    if (encoder.encode(json).byteLength <= maxBytes - overhead) {
      append(json, "authors")
      continue
    }
    // A very long author history can span multiple volumes without losing older names.
    const prefix = `{"secUid":${JSON.stringify(author.secUid)},"history":[`
    let entries: string[] = []
    let size = overhead + encoder.encode(prefix).byteLength + 2
    for (const entry of author.history) {
      const item = JSON.stringify(entry)
      const itemSize = encoder.encode(item).byteLength
      if (entries.length && size + itemSize + 1 > maxBytes) {
        append(prefix + entries.join(",") + "]}", "authors")
        flush()
        entries = []
        size = overhead + encoder.encode(prefix).byteLength + 2
      }
      entries.push(item)
      size += itemSize + Number(entries.length > 1)
    }
    if (entries.length) append(prefix + entries.join(",") + "]}", "authors")
  }
  if (files.length || authors.length || volumes.length === 0) flush()
  return volumes
}
