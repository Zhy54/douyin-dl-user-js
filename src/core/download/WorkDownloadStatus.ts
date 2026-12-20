import type { MediaLite } from "../../types/lite"
import { archiveHistory, contentParts, partKey, validWorkId } from "./ArchiveHistory"
import { DownloadHistory } from "./DownloadHistory"
import { ProfileDownloadState } from "./ProfileDownloadState"

export interface WorkDownloadStatus {
  content: boolean
  cover: boolean
}

export async function readWorkDownloadStatuses(mediaById: ReadonlyMap<string, MediaLite>): Promise<Map<string, WorkDownloadStatus>> {
  const ids = [...mediaById.keys()].filter(validWorkId)
  if (!ids.length) return new Map()

  const [archive, legacy] = await Promise.all([
    archiveHistory.forWorks(ids).catch((error) => {
      console.warn("[dy-dl]读取本地归档记录失败", error)
      return []
    }),
    ProfileDownloadState.downloadMarks(),
  ])
  const recent = DownloadHistory.get()
  if (Array.isArray(recent)) {
    for (const entry of recent) {
      const id = entry?.media?.awemeId || entry?.id
      if (validWorkId(id)) legacy.content.add(id)
    }
  }

  const statuses = new Map<string, WorkDownloadStatus>()
  const archiveById = new Map(archive.map((entry) => [entry.workId, entry]))
  for (const [workId, media] of mediaById) {
    const { records = [], browserContent, browserCover } = archiveById.get(workId) ?? {}
    const expected = contentParts(media).map(partKey)
    const isAlbum = Array.isArray(media.images) && media.images.length > 0
    const byDirectory = new Map<string, Set<string>>()
    let cover = Boolean(browserCover) || legacy.cover.has(workId)
    for (const record of records) {
      if (record.kind === "cover") {
        cover = true
        continue
      }
      const saved = byDirectory.get(record.directoryId) ?? new Set<string>()
      saved.add(partKey(record))
      byDirectory.set(record.directoryId, saved)
    }
    // 旧图集记录也可能来自只下载成功一部分的旧批次。
    const knownContent = isAlbum || Boolean(media.video)
    const content =
      knownContent &&
      (browserContent === expected.join(",") ||
        [...byDirectory.values()].some((saved) => expected.every((part) => saved.has(part))) ||
        (!isAlbum && legacy.content.has(workId)))
    statuses.set(workId, { content, cover })
  }
  return statuses
}
