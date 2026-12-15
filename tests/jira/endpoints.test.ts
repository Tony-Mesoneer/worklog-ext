// tests/jira/endpoints.test.ts
import { describe, it, expect, vi } from 'vitest'
import {
  findStoryPointsFieldId, searchIssuesWithWorklogs, searchMyIssues, searchRecentIssues,
  getIssueWorklogs, getIssueMeta,
  addWorklog, getSprintIssues, getActiveSprint, getActiveSprints,
  searchSprintEventIssues, filterKeysInSprint, pickIssues,
} from '@/jira/endpoints'
import type { JiraClient } from '@/jira/client'

// Client giả: ghi lại request và trả kết quả đã dựng sẵn theo path.
const fakeClient = (routes: Record<string, unknown>) => {
  const calls: { method: string; path: string; body?: unknown }[] = []
  const client: JiraClient = {
    call: vi.fn(async (...args: unknown[]) => {
      const req = args[0] as { method: string; path: string; body?: unknown }
      calls.push(req)
      const key = `${req.method} ${req.path.split('?')[0]}`
      if (!(key in routes)) throw new Error(`route chưa khai báo: ${key}`)
      return routes[key] as never
    }),
  }
  return { client, calls }
}

// IssueMeta mong đợi cho một issue "trơn": không parent, status không rõ.
const flatMeta = (key: string, summary: string) => ({
  key, summary, statusName: '', statusCategory: 'new', projectKey: null,
  parentKey: null, parentSummary: null, isSubtask: false, issueTypeName: '',
})

describe('findStoryPointsFieldId', () => {
  it('tìm field theo tên Story Points', async () => {
    const { client } = fakeClient({
      'GET /rest/api/3/field': [
        { id: 'customfield_1', name: 'Sprint' },
        { id: 'customfield_10016', name: 'Story Points' },
      ],
    })
    expect(await findStoryPointsFieldId(client)).toBe('customfield_10016')
  })

  it('nhận cả tên "Story point estimate" của Jira team-managed', async () => {
    const { client } = fakeClient({
      'GET /rest/api/3/field': [{ id: 'customfield_10026', name: 'Story point estimate' }],
    })
    expect(await findStoryPointsFieldId(client)).toBe('customfield_10026')
  })

  it('trả null khi instance không có field nào khớp', async () => {
    const { client } = fakeClient({ 'GET /rest/api/3/field': [{ id: 'x', name: 'Rank' }] })
    expect(await findStoryPointsFieldId(client)).toBeNull()
  })
})

describe('searchIssuesWithWorklogs', () => {
  it('dựng JQL đúng hai điều kiện: ngày và tác giả', async () => {
    const { client, calls } = fakeClient({
      'POST /rest/api/3/search/jql': { issues: [{ key: 'CAG-1', fields: { summary: 'S1' } }] },
    })

    const out = await searchIssuesWithWorklogs(client, {
      accountIds: ['u1', 'u2'], from: '2026-08-17', to: '2026-08-21',
    })

    const jql = (calls[0]!.body as { jql: string }).jql
    expect(jql).toContain('worklogDate >= "2026-08-17"')
    expect(jql).toContain('worklogDate <= "2026-08-21"')
    expect(jql).toContain('worklogAuthor in ("u1","u2")')
    // KHÔNG có mệnh đề project: một worklog trên issue ngoài project vẫn là giờ
    // thật của member, lọc nó ra là mất dữ liệu im lặng trên dashboard.
    expect(jql).not.toContain('project in')
    expect(out).toEqual([flatMeta('CAG-1', 'S1')])
    // parent/status/issuetype/project phải nằm trong fields, nếu không thì không
    // có đường nào biết quan hệ cha/con hay project mà không thêm request.
    const fields = (calls[0]!.body as { fields: string[] }).fields
    expect(fields).toEqual(['summary', 'parent', 'status', 'issuetype', 'project'])
  })

  it('lấy project key TỪ JIRA, không cắt tiền tố của issue key', async () => {
    // Project đã đổi key vẫn phục vụ key cũ: issue `CAG-9` có thể thuộc project
    // `CGW`. Cắt "CAG-" ra sẽ gom nhóm dưới một key không còn tồn tại.
    const { client } = fakeClient({
      'POST /rest/api/3/search/jql': {
        issues: [{ key: 'CAG-9', fields: { summary: 'S', project: { key: 'CGW' } } }],
      },
    })
    const out = await searchIssuesWithWorklogs(client, {
      accountIds: ['u1'], from: '2026-08-17', to: '2026-08-21',
    })
    expect(out[0]!.projectKey).toBe('CGW')
  })

  it('map parent + status + issuetype của sub-task', async () => {
    const { client } = fakeClient({
      'POST /rest/api/3/search/jql': {
        issues: [{
          key: 'CAG-3052',
          fields: {
            summary: 'Implement: queue a user move',
            parent: { key: 'CAG-2969', fields: { summary: 'Allow moving user via SCIM' } },
            status: { name: 'In Testing', statusCategory: { key: 'indeterminate' } },
            issuetype: { name: 'Sub-task', subtask: true },
          },
        }],
      },
    })
    expect(await searchIssuesWithWorklogs(client, {
      accountIds: ['u1'], from: '2026-08-17', to: '2026-08-21',
    })).toEqual([{
      key: 'CAG-3052',
      summary: 'Implement: queue a user move',
      statusName: 'In Testing',
      statusCategory: 'indeterminate',
      projectKey: null,
      parentKey: 'CAG-2969',
      parentSummary: 'Allow moving user via SCIM',
      isSubtask: true, issueTypeName: 'Sub-task',
    }])
  })

  it('trả rỗng ngay, không gọi Jira, khi không có member nào', async () => {
    // JQL "worklogAuthor in ()" là lỗi cú pháp; chặn ở đây thay vì để Jira 400.
    const { client, calls } = fakeClient({})
    expect(await searchIssuesWithWorklogs(client, {
      accountIds: [], from: '2026-08-17', to: '2026-08-21',
    })).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('theo hết các trang nextPageToken', async () => {
    let n = 0
    const client: JiraClient = {
      call: vi.fn(async (..._args: unknown[]) => {
        n += 1
        if (n === 1) {
          return { issues: [{ key: 'CAG-1', fields: { summary: 'S1' } }], nextPageToken: 'p2' } as never
        }
        return { issues: [{ key: 'CAG-2', fields: { summary: 'S2' } }] } as never
      }),
    }
    const out = await searchIssuesWithWorklogs(client, {
      accountIds: ['u1'], from: '2026-08-17', to: '2026-08-21',
    })
    expect(out.map((i) => i.key)).toEqual(['CAG-1', 'CAG-2'])
  })
})

describe('searchRecentIssues', () => {
  it('dựng JQL theo worklogAuthor + worklogDate, kèm project', async () => {
    const { client, calls } = fakeClient({
      'POST /rest/api/3/search/jql': { issues: [{ key: 'CAG-9', fields: { summary: 'S9' } }] },
    })

    const out = await searchRecentIssues(client, { projects: ['CAG'] })

    const jql = (calls[0]!.body as { jql: string }).jql
    expect(jql).toContain('worklogAuthor = currentUser()')
    expect(jql).toContain('worklogDate >= -14d')
    expect(jql).toContain('project in ("CAG")')
    expect(jql).toContain('ORDER BY updated DESC')
    // KHÔNG lọc theo sprint đang mở — đó chính là chỗ searchMyIssues bỏ sót.
    expect(jql).not.toContain('openSprints')
    expect(jql).not.toContain('assignee')
    expect(jql).toContain('issuetype not in subTaskIssueTypes()')
    expect(jql).toContain('statusCategory != Done')
    expect(out).toEqual([flatMeta('CAG-9', 'S9')])
  })

  it('bỏ ticket đã Done/Closed kể cả khi JQL vẫn trả về', async () => {
    const st = (name: string, key: string) => ({ name, statusCategory: { key } })
    const { client } = fakeClient({
      'POST /rest/api/3/search/jql': {
        issues: [
          { key: 'CAG-1', fields: { summary: 'Open', status: st('In Progress', 'indeterminate') } },
          { key: 'CAG-2', fields: { summary: 'Done', status: st('Done', 'done') } },
          { key: 'CAG-3', fields: { summary: 'Closed', status: st('Closed', 'done') } },
          { key: 'CAG-4', fields: { summary: 'New', status: st('Open', 'new') } },
        ],
      },
    })
    const out = await searchRecentIssues(client, { projects: [] })
    expect(out.map((i) => i.key)).toEqual(['CAG-1', 'CAG-4'])
  })

  it('bỏ sub-task kể cả khi JQL vẫn trả về (team-managed project)', async () => {
    const { client } = fakeClient({
      'POST /rest/api/3/search/jql': {
        issues: [
          { key: 'CAG-9', fields: { summary: 'Story', issuetype: { name: 'Story', subtask: false } } },
          { key: 'CAG-10', fields: { summary: 'Sub', issuetype: { name: 'Subtask', subtask: true } } },
        ],
      },
    })
    const out = await searchRecentIssues(client, { projects: [] })
    expect(out.map((i) => i.key)).toEqual(['CAG-9'])
  })

  it('nhận số ngày khác', async () => {
    const { client, calls } = fakeClient({ 'POST /rest/api/3/search/jql': { issues: [] } })
    await searchRecentIssues(client, { projects: [], days: 30 })
    const jql = (calls[0]!.body as { jql: string }).jql
    expect(jql).toContain('worklogDate >= -30d')
    expect(jql).not.toContain('project in')
  })
})

describe('searchMyIssues', () => {
  it('dựng JQL đủ assignee, sprint, project', async () => {
    const { client, calls } = fakeClient({
      'POST /rest/api/3/search/jql': { issues: [{ key: 'CAG-1', fields: { summary: 'S1' } }] },
    })

    const out = await searchMyIssues(client, { projects: ['CAG', 'OPS'] })

    const jql = (calls[0]!.body as { jql: string }).jql
    expect(jql).toContain('assignee = currentUser()')
    expect(jql).toContain('sprint in openSprints()')
    expect(jql).toContain('project in ("CAG","OPS")')
    expect(jql).toContain('ORDER BY updated DESC')
    expect(jql).toContain('issuetype not in subTaskIssueTypes()')
    expect(out).toEqual([flatMeta('CAG-1', 'S1')])
    expect((calls[0]!.body as { fields: string[] }).fields)
      .toEqual(['summary', 'parent', 'status', 'issuetype', 'project'])
  })

  it('không trả sub-task trong danh sách sprint của tôi', async () => {
    const { client } = fakeClient({
      'POST /rest/api/3/search/jql': {
        issues: [
          { key: 'CAG-1', fields: { summary: 'Task', issuetype: { name: 'Task', subtask: false } } },
          { key: 'CAG-2', fields: { summary: 'Sub', issuetype: { name: 'Sub-task', subtask: true } } },
        ],
      },
    })
    expect((await searchMyIssues(client, { projects: [] })).map((i) => i.key)).toEqual(['CAG-1'])
  })

  it('bỏ điều kiện project khi không chọn project nào', async () => {
    const { client, calls } = fakeClient({ 'POST /rest/api/3/search/jql': { issues: [] } })
    await searchMyIssues(client, { projects: [] })
    expect((calls[0]!.body as { jql: string }).jql).not.toContain('project in')
  })

  it('map issue Jira sang IssueMeta', async () => {
    const { client } = fakeClient({
      'POST /rest/api/3/search/jql': {
        issues: [
          {
            key: 'CAG-1',
            fields: {
              summary: 'Việc 1',
              status: { name: 'Closed', statusCategory: { key: 'done' } },
              issuetype: { subtask: false },
            },
          },
          { key: 'CAG-2', fields: { summary: 'Việc 2' } },
        ],
      },
    })
    expect(await searchMyIssues(client, { projects: [] })).toEqual([
      {
        key: 'CAG-1', summary: 'Việc 1', statusName: 'Closed',
        statusCategory: 'done', projectKey: null, parentKey: null, parentSummary: null,
        isSubtask: false, issueTypeName: '',
      },
      // Field thiếu (instance cũ, quyền hạn chế) không được làm vỡ gì.
      flatMeta('CAG-2', 'Việc 2'),
    ])
  })
})

describe('getIssueWorklogs', () => {
  it('map worklog Jira sang Worklog của core, dùng wall-clock', async () => {
    const { client } = fakeClient({
      'GET /rest/api/3/issue/CAG-1/worklog': {
        worklogs: [{
          id: '9001',
          author: { accountId: 'u1' },
          started: '2026-08-19T09:00:00.000+0700',
          timeSpentSeconds: 3600,
          comment: { type: 'doc', version: 1, content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'fix bug' }] },
          ] },
        }],
      },
    })

    const out = await getIssueWorklogs(client, 'CAG-1', 'Summary 1')

    expect(out).toEqual([{
      id: '9001', issueKey: 'CAG-1', issueSummary: 'Summary 1',
      authorAccountId: 'u1', date: '2026-08-19', startMinutes: 540,
      timeSpentSeconds: 3600, comment: 'fix bug',
    }])
  })

  it('comment rỗng hoặc thiếu → chuỗi rỗng, không crash', async () => {
    const { client } = fakeClient({
      'GET /rest/api/3/issue/CAG-1/worklog': {
        worklogs: [{
          id: '1', author: { accountId: 'u1' },
          started: '2026-08-19T09:00:00.000+0700', timeSpentSeconds: 60,
        }],
      },
    })
    expect((await getIssueWorklogs(client, 'CAG-1', 'S'))[0]!.comment).toBe('')
  })

  it('bỏ qua worklog có started không đọc được thay vì làm sập cả bảng', async () => {
    const { client } = fakeClient({
      'GET /rest/api/3/issue/CAG-1/worklog': {
        worklogs: [
          { id: '1', author: { accountId: 'u1' }, started: 'rác', timeSpentSeconds: 60 },
          { id: '2', author: { accountId: 'u1' }, started: '2026-08-19T09:00:00.000+0700', timeSpentSeconds: 60 },
        ],
      },
    })
    const out = await getIssueWorklogs(client, 'CAG-1', 'S')
    expect(out.map((w) => w.id)).toEqual(['2'])
  })
})

describe('addWorklog', () => {
  it('POST đúng payload và tắt notify', async () => {
    const { client, calls } = fakeClient({
      'POST /rest/api/3/issue/CAG-1/worklog': { id: '9002' },
    })

    const out = await addWorklog(client, {
      issueKey: 'CAG-1', startedIso: '2026-08-19T09:00:00.000+0700',
      timeSpentSeconds: 1800, comment: 'daily',
    })

    expect(out).toEqual({ id: '9002' })
    expect(calls[0]!.path).toContain('notifyUsers=false')
    const body = calls[0]!.body as { timeSpentSeconds: number; started: string; comment?: unknown }
    expect(body.timeSpentSeconds).toBe(1800)
    expect(body.started).toBe('2026-08-19T09:00:00.000+0700')
    expect(JSON.stringify(body.comment)).toContain('daily')
  })

  it('không gửi field comment khi comment rỗng', async () => {
    const { client, calls } = fakeClient({ 'POST /rest/api/3/issue/CAG-1/worklog': { id: '1' } })
    await addWorklog(client, {
      issueKey: 'CAG-1', startedIso: '2026-08-19T09:00:00.000+0700',
      timeSpentSeconds: 900, comment: '',
    })
    expect((calls[0]!.body as Record<string, unknown>)['comment']).toBeUndefined()
  })
})

describe('getActiveSprint', () => {
  it('trả sprint đang mở đầu tiên', async () => {
    const { client } = fakeClient({
      'GET /rest/agile/1.0/board/5/sprint': {
        values: [{ id: 42, name: 'Sprint 42', startDate: '2026-08-17T00:00:00.000Z', endDate: '2026-08-28T00:00:00.000Z' }],
      },
    })
    expect((await getActiveSprint(client, 5))?.id).toBe(42)
  })

  it('trả null khi board không có sprint đang mở', async () => {
    const { client } = fakeClient({ 'GET /rest/agile/1.0/board/5/sprint': { values: [] } })
    expect(await getActiveSprint(client, 5)).toBeNull()
  })
})

describe('getSprintIssues', () => {
  it('đọc story points từ custom field được truyền vào', async () => {
    const { client } = fakeClient({
      'POST /rest/api/3/search/jql': {
        issues: [{
          key: 'CAG-1',
          fields: {
            summary: 'S1', status: { name: 'In Progress' },
            assignee: { displayName: 'Thanh Hoang' },
            timespent: 7200, customfield_10016: 3,
          },
        }],
      },
    })

    const out = await getSprintIssues(client, 42, 'customfield_10016')

    expect(out.issues).toEqual([{
      key: 'CAG-1', summary: 'S1', assigneeName: 'Thanh Hoang',
      status: 'In Progress', storyPoints: 3, timeSpentSeconds: 7200,
    }])
  })

  it('trả kèm map metadata: parent + statusCategory của sub-task', async () => {
    const { client, calls } = fakeClient({
      'POST /rest/api/3/search/jql': {
        issues: [
          {
            key: 'CAG-3065',
            fields: {
              summary: 'Daily Scrum',
              parent: { key: 'CAG-3063', fields: { summary: 'S34 - Sprint activities' } },
              status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
              issuetype: { subtask: true },
              assignee: null, timespent: 900,
            },
          },
        ],
      },
    })
    const out = await getSprintIssues(client, 42, null)
    expect(out.meta['CAG-3065']).toEqual({
      key: 'CAG-3065', summary: 'Daily Scrum', statusName: 'In Progress',
      statusCategory: 'indeterminate', projectKey: null, parentKey: 'CAG-3063',
      parentSummary: 'S34 - Sprint activities', isSubtask: true, issueTypeName: '',
    })
    // SprintIssue KHÔNG đổi hình dạng — buildPointsTable ăn nó nguyên vẹn.
    expect(out.issues[0]!.timeSpentSeconds).toBe(900)
    expect((calls[0]!.body as { fields: string[] }).fields).toEqual(
      ['summary', 'parent', 'status', 'issuetype', 'project', 'assignee', 'timespent'],
    )
  })

  it('gọi Jira v3 search/jql theo sprint id, giữ thứ tự Rank như board', async () => {
    const { client, calls } = fakeClient({ 'POST /rest/api/3/search/jql': { issues: [] } })
    await getSprintIssues(client, 42, 'customfield_10016')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.path).toBe('/rest/api/3/search/jql')
    const body = calls[0]!.body as { jql: string; fields: string[]; maxResults: number }
    expect(body.jql).toBe('sprint = 42 ORDER BY Rank ASC')
    expect(body.fields).toContain('customfield_10016')
    expect(body.maxResults).toBe(100)
  })

  it('theo hết các trang nextPageToken — sprint > 100 issue không bị cắt', async () => {
    const bodies: unknown[] = []
    let n = 0
    const client: JiraClient = {
      call: vi.fn(async (...args: unknown[]) => {
        bodies.push((args[0] as { body?: unknown }).body)
        n += 1
        if (n === 1) {
          return { issues: [{ key: 'CAG-1', fields: { summary: 'S1' } }], nextPageToken: 'p2' } as never
        }
        return { issues: [{ key: 'CAG-2', fields: { summary: 'S2' } }] } as never
      }),
    }
    const out = await getSprintIssues(client, 42, null)
    expect(out.issues.map((i) => i.key)).toEqual(['CAG-1', 'CAG-2'])
    expect(Object.keys(out.meta)).toEqual(['CAG-1', 'CAG-2'])
    expect((bodies[0] as { nextPageToken?: string }).nextPageToken).toBeUndefined()
    expect((bodies[1] as { nextPageToken?: string }).nextPageToken).toBe('p2')
  })

  it('storyPoints null khi không biết field id', async () => {
    const { client } = fakeClient({
      'POST /rest/api/3/search/jql': {
        issues: [{ key: 'CAG-1', fields: { summary: 'S1', status: { name: 'Open' }, assignee: null, timespent: null } }],
      },
    })
    const out = await getSprintIssues(client, 42, null)
    expect(out.issues[0]).toEqual({
      key: 'CAG-1', summary: 'S1', assigneeName: null,
      status: 'Open', storyPoints: null, timeSpentSeconds: 0,
    })
  })
})


describe('getActiveSprints', () => {
  it('trả TẤT CẢ sprint đang active — lúc rollover có thể hai cái', async () => {
    const { client } = fakeClient({
      'GET /rest/agile/1.0/board/42/sprint': {
        values: [
          { id: 34, name: 'S34', startDate: '2026-08-17T02:00:00.000Z', endDate: '2026-08-28T02:00:00.000Z' },
          { id: 35, name: 'S35', startDate: '2026-08-31T02:00:00.000Z', endDate: '2026-09-11T02:00:00.000Z' },
        ],
      },
    })
    const out = await getActiveSprints(client, 42)
    expect(out.map((s) => s.id)).toEqual([34, 35])
    expect(out[1]!.startDate).toBe('2026-08-31T02:00:00.000Z')
  })

  it('sprint thiếu startDate/endDate → chuỗi rỗng, không undefined', async () => {
    const { client } = fakeClient({
      'GET /rest/agile/1.0/board/42/sprint': { values: [{ id: 34, name: 'S34' }] },
    })
    expect((await getActiveSprints(client, 42))[0]).toEqual({
      id: 34, name: 'S34', startDate: '', endDate: '',
    })
  })

  it('không có sprint active → mảng rỗng, getActiveSprint trả null', async () => {
    const { client } = fakeClient({ 'GET /rest/agile/1.0/board/42/sprint': { values: [] } })
    expect(await getActiveSprints(client, 42)).toEqual([])
    const { client: c2 } = fakeClient({ 'GET /rest/agile/1.0/board/42/sprint': { values: [] } })
    expect(await getActiveSprint(c2, 42)).toBeNull()
  })
})

describe('searchSprintEventIssues', () => {
  const routes = {
    'POST /rest/api/3/search/jql': {
      issues: [
        { key: 'CAG-3065', fields: { summary: 'Daily Scrum' } },
        { key: 'CAG-3067', fields: { summary: 'Sprint Retro' } },
      ],
    },
  }

  it('MỘT request cho tất cả tên: các summary được OR trong cùng một JQL', async () => {
    const { client, calls } = fakeClient(routes)
    await searchSprintEventIssues(client, {
      projects: ['CAG'], summaries: ['Daily Scrum', 'Sprint Retro', 'Sprint Review'],
    })
    expect(calls).toHaveLength(1)
    const jql = (calls[0]!.body as { jql: string }).jql
    expect(jql).toContain('sprint in openSprints()')
    expect(jql).toContain('project in ("CAG")')
    expect(jql).toContain(
      '(summary ~ "Daily Scrum" OR summary ~ "Sprint Retro" OR summary ~ "Sprint Review")',
    )
  })

  it('không truyền summaries → lấy toàn bộ issue của sprint (dropdown Options)', async () => {
    const { client, calls } = fakeClient(routes)
    const out = await searchSprintEventIssues(client, { projects: ['CAG'] })
    const jql = (calls[0]!.body as { jql: string }).jql
    expect(jql).not.toContain('summary ~')
    // Không lọc loại issue: task "S43 - Sprint Activities" log thẳng được.
    expect(jql).not.toContain('issuetype')
    expect(out).toEqual([
      flatMeta('CAG-3065', 'Daily Scrum'),
      flatMeta('CAG-3067', 'Sprint Retro'),
    ])
  })

  it('mang theo task CHA — dropdown Options cần nó để phân biệt sub-task trùng tên', async () => {
    const { client, calls } = fakeClient({
      'POST /rest/api/3/search/jql': {
        issues: [
          {
            key: 'CAG-3078',
            fields: {
              summary: 'Security Review',
              parent: { key: 'CAG-2727', fields: { summary: 'SCIM user sync hardening' } },
              issuetype: { subtask: true },
            },
          },
        ],
      },
    })
    const out = await searchSprintEventIssues(client, { projects: ['CAG'] })
    expect((calls[0]!.body as { fields: string[] }).fields).toContain('parent')
    expect(out[0]).toEqual({
      key: 'CAG-3078', summary: 'Security Review',
      statusName: '', statusCategory: 'new', projectKey: null,
      parentKey: 'CAG-2727', parentSummary: 'SCIM user sync hardening',
      isSubtask: true, issueTypeName: '',
    })
  })

  it('bỏ summary rỗng thay vì sinh `summary ~ ""`', async () => {
    const { client, calls } = fakeClient(routes)
    await searchSprintEventIssues(client, { projects: [], summaries: ['', '  ', 'Daily Scrum'] })
    const jql = (calls[0]!.body as { jql: string }).jql
    expect(jql).toContain('(summary ~ "Daily Scrum")')
    expect(jql).not.toContain('""')
  })

  it('không có project nào → không thêm clause project', async () => {
    const { client, calls } = fakeClient(routes)
    await searchSprintEventIssues(client, { projects: [], summaries: ['Daily Scrum'] })
    expect((calls[0]!.body as { jql: string }).jql).not.toContain('project in')
  })

  it('theo hết các trang nextPageToken — không lọc loại issue thì sprint dễ vượt 100', async () => {
    const bodies: unknown[] = []
    const client: JiraClient = {
      call: vi.fn(async (req: { body?: unknown }) => {
        bodies.push(req.body)
        if (bodies.length === 1) {
          return { issues: [{ key: 'CAG-1', fields: { summary: 'A' } }], nextPageToken: 'p2' } as never
        }
        return { issues: [{ key: 'CAG-2', fields: { summary: 'B' } }] } as never
      }) as never,
    }
    const out = await searchSprintEventIssues(client, { projects: ['CAG'] })
    expect(out.map((i) => i.key)).toEqual(['CAG-1', 'CAG-2'])
    expect((bodies[1] as { nextPageToken?: string }).nextPageToken).toBe('p2')
  })

  it('escape dấu ngoặc kép trong tên — không làm vỡ cú pháp JQL', async () => {
    const { client, calls } = fakeClient(routes)
    await searchSprintEventIssues(client, { projects: [], summaries: ['Daily "Scrum"'] })
    expect((calls[0]!.body as { jql: string }).jql)
      .toContain('summary ~ "Daily \\"Scrum\\""')
  })
})

describe('filterKeysInSprint', () => {
  it('hỏi đúng một sprint id và chỉ những key đã tìm được', async () => {
    const { client, calls } = fakeClient({
      'POST /rest/api/3/search/jql': { issues: [{ key: 'CAG-3071' }] },
    })
    const out = await filterKeysInSprint(client, ['CAG-3065', 'CAG-3071'], 35)
    const jql = (calls[0]!.body as { jql: string }).jql
    expect(jql).toBe('sprint = 35 AND key in ("CAG-3065","CAG-3071")')
    expect(out).toEqual(['CAG-3071'])
  })

  it('không có key nào → không gọi Jira', async () => {
    const { client, calls } = fakeClient({})
    expect(await filterKeysInSprint(client, [], 35)).toEqual([])
    expect(calls).toHaveLength(0)
  })
})

describe('pickIssues', () => {
  const pickerRes = (keys: string[]) => ({
    sections: [{ issues: keys.map((k) => ({ key: k, summaryText: `S ${k}` })) }],
  })
  const jqlRes = (keys: string[]) => ({
    issues: keys.map((k) => ({ key: k, fields: { summary: `S ${k}` } })),
  })

  it('tìm cả issue chưa từng xem: gộp picker (lịch sử) với JQL, picker đứng trước, không trùng', async () => {
    const { client, calls } = fakeClient({
      'GET /rest/api/3/issue/picker': pickerRes(['CAG-1', 'CAG-2']),
      'POST /rest/api/3/search/jql': jqlRes(['CAG-2', 'CAG-9']),
    })
    const out = await pickIssues(client, 'login', ['CAG'])
    expect(out.map((i) => i.key)).toEqual(['CAG-1', 'CAG-2', 'CAG-9'])
    const body = calls.find((c) => c.method === 'POST')!.body as { jql: string }
    expect(body.jql).toBe(
      'text ~ "login" AND issuetype not in subTaskIssueTypes() AND project in ("CAG") ORDER BY updated DESC',
    )
    // Picker cũng được yêu cầu bỏ sub-task.
    expect(calls.find((c) => c.method === 'GET')!.path).toContain('showSubTasks=false')
  })

  it('gõ đúng key (kể cả chữ thường) thì tra thẳng issuekey, không lọc project', async () => {
    const { client, calls } = fakeClient({
      'GET /rest/api/3/issue/picker': pickerRes([]),
      'POST /rest/api/3/search/jql': jqlRes(['OTHER-42']),
    })
    const out = await pickIssues(client, ' other-42 ', ['CAG'])
    expect(out).toEqual([{ key: 'OTHER-42', summary: 'S OTHER-42' }])
    const body = calls.find((c) => c.method === 'POST')!.body as { jql: string }
    expect(body.jql).toBe(
      'issuekey = "OTHER-42" AND issuetype not in subTaskIssueTypes() ORDER BY updated DESC',
    )
  })

  it('JQL lỗi (key không tồn tại → 400) thì vẫn trả kết quả picker', async () => {
    const { client } = fakeClient({ 'GET /rest/api/3/issue/picker': pickerRes(['CAG-1']) })
    expect((await pickIssues(client, 'CAG-404')).map((i) => i.key)).toEqual(['CAG-1'])
  })
})

describe('getIssueMeta', () => {
  it('đọc thẳng một issue, lấy đúng các field meta và trả key CHUẨN của Jira', async () => {
    const { client, calls } = fakeClient({
      'GET /rest/api/3/issue/cag-7': {
        key: 'CAG-7',
        fields: {
          summary: 'Fix login',
          status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
          issuetype: { name: 'Bug', subtask: false },
          project: { key: 'CAG' },
        },
      },
    })
    const m = await getIssueMeta(client, 'cag-7')
    expect(m).toMatchObject({
      key: 'CAG-7', summary: 'Fix login', statusName: 'In Progress',
      issueTypeName: 'Bug', projectKey: 'CAG', parentKey: null,
    })
    expect(calls[0]!.path).toBe(
      '/rest/api/3/issue/cag-7?fields=summary,parent,status,issuetype,project',
    )
  })
})
