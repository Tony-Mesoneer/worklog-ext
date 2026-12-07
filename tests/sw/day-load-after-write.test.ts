import { describe, it, expect, beforeEach, vi } from 'vitest'
import { defaultConfig } from '@/core/config-schema'
import type { IssueMeta } from '@/core/issue-hierarchy'
import type { Worklog } from '@/core/coverage'

// Tái hiện lỗi "log xong timeline không cập nhật": search/jql của Jira nhất
// quán SAU MỘT LÚC, nên ngay sau POST nó chưa trả issue vừa ghi. Chỉ mock biên
// Jira; việc bù issue vừa ghi là logic của handler và phải chạy thật.
const search = vi.fn()
const getIssueMeta = vi.fn()
const getIssueWorklogs = vi.fn()
const addWorklog = vi.fn()

vi.mock('@/jira/client', () => ({ createClient: () => ({ call: vi.fn() }) }))
vi.mock('@/jira/auth', () => ({ cookieAuth: {}, tokenAuth: () => ({}) }))
vi.mock('@/jira/endpoints', () => ({
  searchIssuesWithWorklogs: (...a: unknown[]) => search(...a),
  getIssueMeta: (...a: unknown[]) => getIssueMeta(...a),
  getIssueWorklogs: (...a: unknown[]) => getIssueWorklogs(...a),
  addWorklog: (...a: unknown[]) => addWorklog(...a),
  toIssueMetaMap: (items: IssueMeta[]) => Object.fromEntries(items.map((m) => [m.key, m])),
}))

const { handle } = await import('@/sw/handlers')
const { clearRecentWrites } = await import('@/sw/recent-writes')

const DATE = '2026-12-07'
const ME = 'me-1'

const meta = (key: string): IssueMeta => ({
  key, summary: `Summary ${key}`, statusName: 'In Progress', statusCategory: 'indeterminate',
  projectKey: 'CAG', parentKey: null, parentSummary: null, isSubtask: false, issueTypeName: 'Task',
})
const worklog = (issueKey: string, id: string): Worklog => ({
  id, issueKey, issueSummary: `Summary ${issueKey}`, authorAccountId: ME,
  date: DATE, startMinutes: 9 * 60, timeSpentSeconds: 3600, comment: '',
})

const loadDay = () =>
  handle({ type: 'day/load', date: DATE }) as Promise<{ worklogs: Worklog[] }>
const logTo = (issueKey: string) =>
  handle({ type: 'worklog/add', issueKey, date: DATE, startMinutes: 9 * 60, timeSpentSeconds: 3600, comment: '' })

describe('day/load ngay sau worklog/add', () => {
  beforeEach(() => {
    clearRecentWrites()
    for (const f of [search, getIssueMeta, getIssueWorklogs, addWorklog]) f.mockReset()
    const stored = { ...defaultConfig, jiraBaseUrl: 'https://x.atlassian.net', myAccountId: ME }
    ;(globalThis as unknown as { chrome: unknown }).chrome = {
      storage: { local: { get: async () => ({ config: stored }), set: async () => undefined } },
    }
    addWorklog.mockResolvedValue({ id: 'w-new' })
    getIssueMeta.mockImplementation(async (_c: unknown, k: string) => meta(k.toUpperCase()))
    getIssueWorklogs.mockImplementation(async (_c: unknown, k: string) =>
      k === 'CAG-7' ? [worklog('CAG-7', 'w-new')] : [worklog(k, `w-${k}`)])
  })

  it('search chưa trả issue vừa ghi → vẫn có worklog mới trên timeline', async () => {
    search.mockResolvedValue([]) // chỉ mục JQL chưa cập nhật
    await logTo('CAG-7')
    const res = await loadDay()
    expect(res.worklogs.map((w) => w.id)).toEqual(['w-new'])
  })

  it('search đã trả issue đó → không gọi thêm, không ra worklog đôi', async () => {
    search.mockResolvedValue([meta('CAG-7')])
    await logTo('cag-7') // gõ chữ thường vẫn phải khớp key chuẩn
    const res = await loadDay()
    expect(getIssueMeta).not.toHaveBeenCalled()
    expect(res.worklogs.map((w) => w.id)).toEqual(['w-new'])
  })

  it('chưa ghi gì → chỉ dùng search, không đọc thêm issue nào', async () => {
    search.mockResolvedValue([meta('CAG-1')])
    const res = await loadDay()
    expect(getIssueMeta).not.toHaveBeenCalled()
    expect(res.worklogs.map((w) => w.id)).toEqual(['w-CAG-1'])
  })

  it('đọc issue bù bị lỗi → bỏ qua, phần còn lại vẫn tải được', async () => {
    search.mockResolvedValue([meta('CAG-1')])
    getIssueMeta.mockRejectedValue(new Error('404'))
    await logTo('CAG-7')
    const res = await loadDay()
    expect(res.worklogs.map((w) => w.id)).toEqual(['w-CAG-1'])
  })
})
