import { archiveSavePicker } from "./ArchiveBackup"
import { archiveHistory, validWorkId } from "./ArchiveHistory"
import { authorHome, AUTHOR_KEY_PREFIX, validSecUid, type RegisteredAuthor } from "./AuthorRegisterData"
import { writablePermission, writeArchiveFile } from "./BatchArchive"

const MARKDOWN_KEY = "author-register-markdown"
const MARKDOWN_ERROR = "author-register-markdown-error"
const MARKDOWN_LOCK = "dy-dl-author-markdown"
const MARKDOWN_NAME = "抖音已下载作者.md"
const MARKDOWN_HEADER = "<!-- dy-dl-author-register -->"
const CHANGE = "dy-dl-author-register-changed"
const channel = typeof window !== "undefined" && typeof window.BroadcastChannel === "function" ? new window.BroadcastChannel(CHANGE) : undefined

interface MarkdownMirror {
  handle: FileSystemFileHandle
  lastWritten: string
}

function asText(value: unknown, max: number) {
  if (typeof value !== "string") return undefined
  return value.trim().slice(0, max) || undefined
}

function visibleDouyinId() {
  const header = document.querySelector('[data-e2e="user-info"]')
  const number = document.querySelector('[data-e2e="user-info-douyin-number"]')
  const match = (number ?? header)?.textContent?.match(/抖音号\s*[:：]\s*([\w.-]+)/)
  return asText(match?.[1], 100)
}

function observation(author?: { nickname?: unknown; uniqueId?: unknown; unique_id?: unknown; user_unique_id?: unknown }, visibleId?: string) {
  return {
    nickname: asText(author?.nickname, 300),
    douyinId: visibleId || asText(author?.uniqueId, 100) || asText(author?.unique_id, 100) || asText(author?.user_unique_id, 100),
    observedAt: Date.now(),
  }
}

let lastProfile = ""

export async function observeVisitedAuthor(mediaList: any[]) {
  try {
    const secUid = location.pathname.match(/^\/user\/([\w-]+)\/?$/)?.[1]
    if (!validSecUid(secUid)) {
      lastProfile = ""
      return
    }
    const works = mediaList.filter((media) => media.authorInfo?.secUid === secUid)
    const observed = observation(works[0]?.authorInfo, visibleDouyinId())
    if (!observed.nickname && !observed.douyinId) return
    const workIds = works.map((media) => media.awemeId).filter(validWorkId)
    const signature = JSON.stringify([secUid, observed.nickname, observed.douyinId, workIds])
    if (signature === lastProfile) return
    lastProfile = signature
    const prior = await archiveHistory.setting<RegisteredAuthor>(AUTHOR_KEY_PREFIX + secUid)
    const recorded = !prior && (await archiveHistory.forWorks(workIds)).some((entry) => entry.records.length > 0)
    if (await archiveHistory.observeAuthor(secUid, observed, recorded)) authorRegisterChanged()
  } catch (error) {
    lastProfile = ""
    console.warn("[dy-dl]读取作者登记失败", error)
  }
}

export async function registerDownloadedAuthor(media: any) {
  try {
    const author = media?.authorInfo
    const secUid = author?.secUid
    if (!validSecUid(secUid)) return
    const isAuthorProfile = typeof location !== "undefined" && location.pathname.replace(/\/$/, "") === "/user/" + secUid
    if (await archiveHistory.observeAuthor(secUid, observation(author, isAuthorProfile ? visibleDouyinId() : undefined), true)) authorRegisterChanged()
  } catch (error) {
    console.warn("[dy-dl]保存作者登记失败", error)
  }
}

function markdownText(value?: string) {
  return value?.replace(/[\r\n]/g, " ").replace(/[&<>|\\`*_[\]]/g, (character) => `&#${character.charCodeAt(0)};`) || "—"
}

export function authorMarkdown(authors: RegisteredAuthor[]) {
  const rows = authors.flatMap((author) =>
    author.history.map((event, index) => ({ author, event, status: index === author.history.length - 1 ? "当前" : "过时" })),
  )
  rows.sort((a, b) => a.event.observedAt - b.event.observedAt || a.author.secUid.localeCompare(b.author.secUid))
  return [
    MARKDOWN_HEADER,
    "# 抖音已下载作者",
    "",
    "| 登记时间 | 昵称 | 抖音号 | 主页 | 状态 |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map(({ author, event, status }) =>
      `| ${new Date(event.observedAt).toISOString()} | ${markdownText(event.nickname)} | ${markdownText(event.douyinId)} | [打开主页](${authorHome(author.secUid)}) | ${status} |`,
    ),
    "",
  ].join("\n")
}

function notifyChanged() {
  window.dispatchEvent(new Event(CHANGE))
}

if (channel) channel.onmessage = notifyChanged

export function watchAuthorRegister(listener: () => void) {
  window.addEventListener(CHANGE, listener)
  return () => window.removeEventListener(CHANGE, listener)
}

export async function authorMarkdownStatus() {
  const [mirror, error] = await Promise.all([
    archiveHistory.setting<MarkdownMirror | null>(MARKDOWN_KEY),
    archiveHistory.setting<string>(MARKDOWN_ERROR),
  ])
  return { name: mirror?.handle.name, error }
}

export function canSyncAuthorMarkdown() {
  return Boolean(archiveSavePicker() && navigator.locks)
}

async function writeAuthorMarkdown(handle: FileSystemFileHandle, prior?: string) {
  const next = authorMarkdown(await archiveHistory.registeredAuthors())
  const existing = await (await handle.getFile()).text()
  if (existing === next) return next
  if (existing && existing !== prior) throw new Error("Markdown 已有其他内容或被手动编辑，请选择新的文件。")
  await writeArchiveFile(handle, new Blob([next], { type: "text/markdown;charset=utf-8" }))
  return next
}

export async function chooseAuthorMarkdown() {
  const picker = archiveSavePicker()
  if (!picker || !canSyncAuthorMarkdown()) throw new Error("当前浏览器不支持自动同步 Markdown。")
  const handle = await picker({ suggestedName: MARKDOWN_NAME, types: [{ description: "Markdown", accept: { "text/markdown": [".md"] } }] })
  await navigator.locks.request(MARKDOWN_LOCK, async () => {
    const previous = await archiveHistory.setting<MarkdownMirror | null>(MARKDOWN_KEY)
    const prior = previous && (await handle.isSameEntry(previous.handle)) ? previous.lastWritten : undefined
    const lastWritten = await writeAuthorMarkdown(handle, prior)
    await archiveHistory.saveSetting(MARKDOWN_KEY, { handle, lastWritten })
    await archiveHistory.saveSetting(MARKDOWN_ERROR, "")
  })
  notifyChanged()
  channel?.postMessage(null)
}

export async function disableAuthorMarkdown() {
  await navigator.locks.request(MARKDOWN_LOCK, async () => {
    await archiveHistory.saveSetting(MARKDOWN_KEY, null)
    await archiveHistory.saveSetting(MARKDOWN_ERROR, "")
  })
  notifyChanged()
  channel?.postMessage(null)
}

export async function syncAuthorMarkdown() {
  if (!navigator.locks) return
  await navigator.locks.request(MARKDOWN_LOCK, async () => {
    const mirror = await archiveHistory.setting<MarkdownMirror | null>(MARKDOWN_KEY)
    if (!mirror) return
    try {
      if ((await writablePermission(mirror.handle).queryPermission({ mode: "readwrite" })) !== "granted") {
        throw new Error("Markdown 缺少写入权限，请重新授权。")
      }
      const lastWritten = await writeAuthorMarkdown(mirror.handle, mirror.lastWritten)
      if (lastWritten !== mirror.lastWritten) await archiveHistory.saveSetting(MARKDOWN_KEY, { ...mirror, lastWritten })
      await archiveHistory.saveSetting(MARKDOWN_ERROR, "")
    } catch (error) {
      await archiveHistory.saveSetting(MARKDOWN_ERROR, error instanceof Error ? error.message : "Markdown 同步失败。")
    }
  })
}

export function authorRegisterChanged() {
  notifyChanged()
  channel?.postMessage(null)
  void syncAuthorMarkdown().catch((error) => console.warn("[dy-dl]作者登记 Markdown 同步失败", error)).finally(() => {
    notifyChanged()
    channel?.postMessage(null)
  })
}
