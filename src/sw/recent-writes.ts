// src/sw/recent-writes.ts
//
// Issue mà extension VỪA ghi worklog vào, giữ trong vài phút.
//
// Vì sao cần: `/rest/api/3/search/jql` chỉ NHẤT QUÁN SAU MỘT LÚC — worklog vừa
// POST chưa vào chỉ mục JQL ngay, nên `worklogDate`/`worklogAuthor` có thể
// chưa trả issue đó. Log xong, panel tải lại ngày đúng lúc ấy và timeline
// không thấy worklog mới cho tới lần tải sau. Còn `GET /issue/{key}/worklog`
// và `GET /issue/{key}` đọc thẳng, nhất quán ngay — nên issue nào vừa ghi thì
// fetchWorklogs tự bổ sung bằng hai endpoint đó, không trông vào search.
//
// Giữ trong bộ nhớ của service worker: worker bị tắt thì mất danh sách, nhưng
// lúc đó chỉ mục của Jira cũng đã kịp cập nhật — vài phút là thừa.

export const RECENT_WRITE_TTL_MS = 5 * 60_000

const writes = new Map<string, number>()

/** Ghi nhận vừa ghi worklog vào `issueKey`. Key chuẩn hoá chữ hoa. */
export function noteRecentWrite(issueKey: string, now: number = Date.now()): void {
  const key = issueKey.trim().toUpperCase()
  if (key !== '') writes.set(key, now)
}

/** Các issue key vừa ghi trong TTL; key hết hạn bị dọn luôn. */
export function recentWriteKeys(now: number = Date.now()): string[] {
  for (const [key, at] of writes) {
    if (now - at > RECENT_WRITE_TTL_MS) writes.delete(key)
  }
  return [...writes.keys()]
}

/** Chỉ cho test. */
export function clearRecentWrites(): void {
  writes.clear()
}
