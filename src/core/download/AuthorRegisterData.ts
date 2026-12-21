export interface AuthorObservation {
  nickname?: string
  douyinId?: string
  observedAt: number
}

export interface RegisteredAuthor {
  secUid: string
  history: AuthorObservation[]
}

export const AUTHOR_KEY_PREFIX = "downloaded-author:"
export const validSecUid = (id: unknown): id is string => typeof id === "string" && /^[\w-]{1,180}$/.test(id) && id !== "self"
export const authorHome = (secUid: string) => `https://www.douyin.com/user/${encodeURIComponent(secUid)}`

export function parseRegisteredAuthors(value: unknown): RegisteredAuthor[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error("作者登记格式有误")
  const seen = new Set<string>()
  return value.map((entry) => {
    if (!validSecUid(entry?.secUid) || seen.has(entry.secUid) || !Array.isArray(entry.history) || !entry.history.length) {
      throw new Error("作者登记含有无效或重复的作者")
    }
    seen.add(entry.secUid)
    const history = entry.history.map((event: Partial<AuthorObservation> | null) => {
      if (
        !event ||
        typeof event.observedAt !== "number" ||
        !Number.isSafeInteger(event.observedAt) ||
        event.observedAt <= 0 ||
        event.observedAt > 8.64e15 ||
        (event.nickname !== undefined && (typeof event.nickname !== "string" || event.nickname.length > 300)) ||
        (event.douyinId !== undefined && (typeof event.douyinId !== "string" || event.douyinId.length > 100))
      ) {
        throw new Error("作者登记含有无效的历史字段")
      }
      return { nickname: event.nickname, douyinId: event.douyinId, observedAt: event.observedAt }
    })
    return { secUid: entry.secUid, history: mergeAuthorHistory([], history) }
  })
}

export function mergeAuthorHistory(previous: AuthorObservation[], incoming: AuthorObservation[]) {
  const events = new Map<string, AuthorObservation>()
  for (const item of [...previous, ...incoming]) {
    events.set(JSON.stringify([item.observedAt, item.nickname ?? "", item.douyinId ?? ""]), item)
  }
  return [...events.values()].sort((a, b) => a.observedAt - b.observedAt)
}
