// tests/core/event-resolve.test.ts
import { describe, it, expect } from 'vitest'
import {
  resolveSprintEvents, normalizeSummary, ceremonyCacheKey, ceremonyKeysToDrop, eventAliasFor,
  excludeSprintEventIssues, isSprintEventIssue,
  CEREMONY_KEY_PREFIX, type CeremonyCandidate, type ResolvedSprintEvent,
} from '@/core/event-resolve'
import type { SprintEvent } from '@/core/config-schema'

const ev = (p: Partial<SprintEvent>): SprintEvent => ({
  name: 'E', issueKey: '', matchSummary: '', defaultMinutes: 15, comment: '', ...p,
})

const cand = (
  key: string, summary: string, sprintId: number | null = 1,
  sprintStartDate: string | null = '2026-08-17T02:00:00.000Z',
): CeremonyCandidate => ({ key, summary, sprintId, sprintStartDate })

// Dữ liệu thật của team: sub-task ceremony dưới Task "S34 - Sprint activities".
const SPRINT_34 = [
  cand('CAG-3064', 'Sprint Planning'),
  cand('CAG-3065', 'Daily Scrum'),
  cand('CAG-3066', 'Sprint Review'),
  cand('CAG-3067', 'Sprint Retro'),
  cand('CAG-3068', 'Backlog Refinement'),
]

describe('normalizeSummary', () => {
  it('không phân biệt hoa thường và khoảng trắng', () => {
    expect(normalizeSummary('  Daily   Scrum ')).toBe('daily scrum')
    expect(normalizeSummary('DAILY SCRUM')).toBe(normalizeSummary('daily scrum'))
  })

  it('bỏ nhãn sprint ở đầu hoặc cuối — task "Sprint activities" đổi số mỗi sprint', () => {
    expect(normalizeSummary('S43 - Sprint Activities')).toBe('sprint activities')
    expect(normalizeSummary('S44 – Sprint Activities')).toBe('sprint activities')
    expect(normalizeSummary('Sprint activities - Sprint 35')).toBe('sprint activities')
    expect(normalizeSummary('Sprint 12: Sprint activities')).toBe('sprint activities')
  })

  it('không đụng tên thật chỉ trông giống nhãn sprint', () => {
    expect(normalizeSummary('S3 Bucket cleanup')).toBe('s3 bucket cleanup')
    expect(normalizeSummary('Sprint Review')).toBe('sprint review')
    expect(normalizeSummary('S43 -')).toBe('s43 -')
  })

  it('gộp cả non-breaking space mà Jira hay chèn', () => {
    expect(normalizeSummary('Daily Scrum')).toBe('daily scrum')
  })
})

describe('resolveSprintEvents — khớp tên chính xác', () => {
  it('khớp CHÍNH XÁC thắng, bỏ qua ứng viên fuzzy gần giống', () => {
    // Jira `~` kéo về cả những sub-task chỉ chung từ. Chúng phải bị loại.
    const candidates = [
      cand('CAG-9001', 'Daily Scrum notes'),
      cand('CAG-9002', 'Prepare Daily'),
      cand('CAG-3065', 'Daily Scrum'),
    ]
    const [r] = resolveSprintEvents([ev({ name: 'Daily', matchSummary: 'Daily Scrum' })], candidates)
    expect(r!.issueKey).toBe('CAG-3065')
    expect(r!.reason).toBeNull()
    expect(r!.source).toBe('summary')
  })

  it('hai event chung từ ("Sprint Review" / "Sprint Retro") ra đúng issue của mình', () => {
    const events = [
      ev({ name: 'Review', matchSummary: 'Sprint Review' }),
      ev({ name: 'Retro', matchSummary: 'Sprint Retro' }),
    ]
    const out = resolveSprintEvents(events, SPRINT_34)
    expect(out.map((r) => r.issueKey)).toEqual(['CAG-3066', 'CAG-3067'])
  })

  it('không phụ thuộc thứ tự Jira trả về', () => {
    const events = [
      ev({ name: 'Review', matchSummary: 'Sprint Review' }),
      ev({ name: 'Retro', matchSummary: 'Sprint Retro' }),
    ]
    const reversed = [...SPRINT_34].reverse()
    expect(resolveSprintEvents(events, reversed).map((r) => r.issueKey))
      .toEqual(resolveSprintEvents(events, SPRINT_34).map((r) => r.issueKey))
  })

  it('cả năm ceremony của sprint hiện tại resolve đúng', () => {
    const events = [
      ev({ name: 'Planning', matchSummary: 'Sprint Planning' }),
      ev({ name: 'Daily', matchSummary: 'Daily Scrum' }),
      ev({ name: 'Review', matchSummary: 'Sprint Review' }),
      ev({ name: 'Retro', matchSummary: 'Sprint Retro' }),
      ev({ name: 'Refinement', matchSummary: 'Backlog Refinement' }),
    ]
    expect(resolveSprintEvents(events, SPRINT_34).map((r) => r.issueKey))
      .toEqual(['CAG-3064', 'CAG-3065', 'CAG-3066', 'CAG-3067', 'CAG-3068'])
  })

  it('so khớp bỏ qua hoa thường và khoảng trắng thừa ở cả hai phía', () => {
    const [r] = resolveSprintEvents(
      [ev({ matchSummary: '  daily   scrum  ' })],
      [cand('CAG-3065', 'Daily Scrum ')],
    )
    expect(r!.issueKey).toBe('CAG-3065')
  })
})

describe('resolveSprintEvents — task "Sprint activities" đổi số mỗi sprint', () => {
  it('lưu "Sprint Activities" ở sprint 43 → sprint 44 vẫn trỏ đúng task mới', () => {
    const [r] = resolveSprintEvents(
      [ev({ matchSummary: 'Sprint Activities' })],
      [cand('CAG-3801', 'S44 - Sprint Activities')],
    )
    expect(r!.issueKey).toBe('CAG-3801')
    expect(r!.source).toBe('summary')
  })
})

describe('resolveSprintEvents — không tra được', () => {
  it('không có ứng viên nào khớp → null + lý do đọc được', () => {
    const [r] = resolveSprintEvents(
      [ev({ name: 'Daily', matchSummary: 'Daily Scrum' })],
      [cand('CAG-9001', 'Daily Scrum notes')],
    )
    expect(r!.issueKey).toBeNull()
    expect(r!.reason).toBe('không tìm thấy "Daily Scrum" trong sprint hiện tại')
  })

  it('ceremony bị đổi tên trong Jira → nút bị khoá, KHÔNG rơi về key cũ', () => {
    const [r] = resolveSprintEvents(
      [ev({ name: 'Daily', issueKey: 'CAG-3065', matchSummary: 'Daily Scrum' })],
      [cand('CAG-3170', 'Daily Standup')],
    )
    expect(r!.issueKey).toBeNull()
    expect(r!.reason).toContain('không tìm thấy')
  })

  it('danh sách ứng viên rỗng → mọi event tra-theo-tên bị khoá', () => {
    const out = resolveSprintEvents([ev({ matchSummary: 'Daily Scrum' })], [])
    expect(out[0]!.issueKey).toBeNull()
  })
})

describe('resolveSprintEvents — tie-break nhiều sprint đang mở', () => {
  const s34 = '2026-08-17T02:00:00.000Z'
  const s35 = '2026-08-31T02:00:00.000Z'

  it('chọn ứng viên thuộc sprint có startDate MUỘN NHẤT', () => {
    const [r] = resolveSprintEvents([ev({ matchSummary: 'Daily Scrum' })], [
      cand('CAG-3065', 'Daily Scrum', 34, s34),
      cand('CAG-3071', 'Daily Scrum', 35, s35),
    ])
    expect(r!.issueKey).toBe('CAG-3071')
  })

  it('thứ tự đầu vào không đổi kết quả tie-break', () => {
    const [r] = resolveSprintEvents([ev({ matchSummary: 'Daily Scrum' })], [
      cand('CAG-3071', 'Daily Scrum', 35, s35),
      cand('CAG-3065', 'Daily Scrum', 34, s34),
    ])
    expect(r!.issueKey).toBe('CAG-3071')
  })

  it('startDate BẰNG NHAU → null, không đoán', () => {
    const [r] = resolveSprintEvents([ev({ matchSummary: 'Daily Scrum' })], [
      cand('CAG-3065', 'Daily Scrum', 34, s34),
      cand('CAG-3071', 'Daily Scrum', 35, s34),
    ])
    expect(r!.issueKey).toBeNull()
    expect(r!.reason).toBe(
      'có 2 sub-task tên "Daily Scrum" trong các sprint đang mở' +
      ' — không biết chọn cái nào, hãy nhập issue key thủ công',
    )
  })

  it('không biết startDate của cả hai → null', () => {
    const [r] = resolveSprintEvents([ev({ matchSummary: 'Daily Scrum' })], [
      cand('CAG-3065', 'Daily Scrum', null, null),
      cand('CAG-3071', 'Daily Scrum', null, ''),
    ])
    expect(r!.issueKey).toBeNull()
    expect(r!.reason).toContain('có 2 sub-task')
  })

  it('biết startDate thắng ứng viên không rõ startDate', () => {
    const [r] = resolveSprintEvents([ev({ matchSummary: 'Daily Scrum' })], [
      cand('CAG-3065', 'Daily Scrum', null, null),
      cand('CAG-3071', 'Daily Scrum', 35, s35),
    ])
    expect(r!.issueKey).toBe('CAG-3071')
  })

  it('một ứng viên duy nhất vẫn dùng được dù không rõ startDate', () => {
    const [r] = resolveSprintEvents(
      [ev({ matchSummary: 'Daily Scrum' })],
      [cand('CAG-3065', 'Daily Scrum', null, null)],
    )
    expect(r!.issueKey).toBe('CAG-3065')
  })

  it('ứng viên TRÙNG KEY không phải nhập nhằng — vẫn là một issue', () => {
    const [r] = resolveSprintEvents([ev({ matchSummary: 'Daily Scrum' })], [
      cand('CAG-3065', 'Daily Scrum', 34, s34),
      cand('CAG-3065', 'Daily Scrum', 35, s35),
    ])
    expect(r!.issueKey).toBe('CAG-3065')
    expect(r!.reason).toBeNull()
  })

  it('ba ứng viên, một sprint muộn nhất duy nhất → chọn nó', () => {
    const [r] = resolveSprintEvents([ev({ matchSummary: 'Daily Scrum' })], [
      cand('CAG-3060', 'Daily Scrum', 33, '2026-08-03T02:00:00.000Z'),
      cand('CAG-3065', 'Daily Scrum', 34, s34),
      cand('CAG-3071', 'Daily Scrum', 35, s35),
    ])
    expect(r!.issueKey).toBe('CAG-3071')
  })
})

describe('resolveSprintEvents — issueKey ghim tay', () => {
  it('không có matchSummary → dùng issueKey y như trước, không cần Jira', () => {
    const [r] = resolveSprintEvents([ev({ name: 'Daily', issueKey: 'CAG-100' })], [])
    expect(r!.issueKey).toBe('CAG-100')
    expect(r!.source).toBe('manual')
    expect(r!.reason).toBeNull()
  })

  it('matchSummary thắng issueKey khi cả hai có', () => {
    const [r] = resolveSprintEvents(
      [ev({ issueKey: 'CAG-3065', matchSummary: 'Daily Scrum' })],
      [cand('CAG-3071', 'Daily Scrum', 35, '2026-08-31T02:00:00.000Z')],
    )
    expect(r!.issueKey).toBe('CAG-3071')
  })

  it('không có cả hai → khoá kèm lý do chỉ về Options', () => {
    const [r] = resolveSprintEvents([ev({})], [])
    expect(r!.issueKey).toBeNull()
    expect(r!.reason).toContain('Options')
  })
})

describe('resolveSprintEvents — unavailable (không sprint / Jira lỗi)', () => {
  it('event tra-theo-tên bị khoá kèm lý do, event ghim key vẫn chạy', () => {
    const out = resolveSprintEvents(
      [ev({ name: 'Daily', matchSummary: 'Daily Scrum' }), ev({ name: 'Ghim', issueKey: 'CAG-100' })],
      [],
      { unavailable: 'chưa có sprint nào đang mở' },
    )
    expect(out[0]!.issueKey).toBeNull()
    expect(out[0]!.reason).toBe('chưa có sprint nào đang mở — không tra được sub-task "Daily Scrum"')
    expect(out[1]!.issueKey).toBe('CAG-100')
  })

  it('unavailable bỏ qua ứng viên có sẵn — không dùng dữ liệu nửa vời', () => {
    const [r] = resolveSprintEvents(
      [ev({ matchSummary: 'Daily Scrum' })], SPRINT_34, { unavailable: 'Jira 500' },
    )
    expect(r!.issueKey).toBeNull()
  })
})

describe('resolveSprintEvents — hình dạng đầu ra', () => {
  it('song song với đầu vào và mang theo defaultMinutes/comment', () => {
    const events = [
      ev({ name: 'A', issueKey: 'CAG-1', defaultMinutes: 15, comment: 'c1' }),
      ev({ name: 'B', matchSummary: 'Daily Scrum', defaultMinutes: 120, comment: 'c2' }),
    ]
    const out = resolveSprintEvents(events, SPRINT_34)
    expect(out).toHaveLength(2)
    expect(out[0]).toEqual({
      name: 'A', issueKey: 'CAG-1', reason: null,
      defaultMinutes: 15, comment: 'c1', source: 'manual',
    })
    expect(out[1]).toEqual({
      name: 'B', issueKey: 'CAG-3065', reason: null,
      defaultMinutes: 120, comment: 'c2', source: 'summary',
    })
  })

  it('mảng event rỗng → mảng rỗng', () => {
    expect(resolveSprintEvents([], SPRINT_34)).toEqual([])
  })
})

describe('ceremonyCacheKey', () => {
  it('đổi khi sprint id đổi — tự vô hiệu lúc chuyển sprint', () => {
    expect(ceremonyCacheKey(34, ['CAG'], ['Daily Scrum']))
      .not.toBe(ceremonyCacheKey(35, ['CAG'], ['Daily Scrum']))
  })

  it('không đổi khi chỉ thứ tự / hoa thường / khoảng trắng đổi', () => {
    expect(ceremonyCacheKey(34, ['CAG', 'OPS'], ['Daily Scrum', 'Sprint Retro']))
      .toBe(ceremonyCacheKey(34, ['OPS', 'CAG'], [' sprint  retro ', 'DAILY SCRUM']))
  })

  it('đổi khi tập tên event đổi — sửa Options phải tra lại', () => {
    expect(ceremonyCacheKey(34, ['CAG'], ['Daily Scrum']))
      .not.toBe(ceremonyCacheKey(34, ['CAG'], ['Daily Scrum', 'Sprint Retro']))
  })

  it('bỏ tên rỗng', () => {
    expect(ceremonyCacheKey(34, ['CAG'], ['Daily Scrum', '', '   ']))
      .toBe(ceremonyCacheKey(34, ['CAG'], ['Daily Scrum']))
  })

  it('luôn mang prefix để prune nhận ra', () => {
    expect(ceremonyCacheKey(34, [], [])).toMatch(new RegExp(`^${CEREMONY_KEY_PREFIX}`))
  })
})

describe('ceremonyKeysToDrop', () => {
  it('chỉ xoá key ceremony khác, không đụng key khác trong storage', () => {
    const keep = ceremonyCacheKey(35, ['CAG'], ['Daily Scrum'])
    const old = ceremonyCacheKey(34, ['CAG'], ['Daily Scrum'])
    expect(ceremonyKeysToDrop(['config', 'snapshot:a', old, keep], keep)).toEqual([old])
  })

  it('không có gì để xoá → mảng rỗng', () => {
    const keep = ceremonyCacheKey(35, [], [])
    expect(ceremonyKeysToDrop(['config', keep], keep)).toEqual([])
  })
})

describe('excludeSprintEventIssues', () => {
  const issue = (key: string, summary: string) => ({ key, summary })

  it('loại issue trùng issueKey ghim tay', () => {
    const events = [ev({ issueKey: 'CAG-100' })]
    const out = excludeSprintEventIssues(
      [issue('CAG-100', 'Daily Scrum'), issue('CAG-200', 'Việc thật')], events,
    )
    expect(out.map((i) => i.key)).toEqual(['CAG-200'])
  })

  it('loại issue trùng TÊN sub-task, kể cả khi key sprint này khác sprint trước', () => {
    const events = [ev({ matchSummary: 'Daily Scrum' })]
    // Sprint mới → ceremony có key mới; lọc theo tên nên vẫn bắt được.
    const out = excludeSprintEventIssues(
      [issue('CAG-3064', ' daily   scrum '), issue('CAG-200', 'Việc thật')], events,
    )
    expect(out.map((i) => i.key)).toEqual(['CAG-200'])
  })

  it('không loại issue chỉ trùng MỘT PHẦN tên (fuzzy của Jira không lọt vào đây)', () => {
    const events = [ev({ matchSummary: 'Sprint Review' })]
    const out = excludeSprintEventIssues([issue('CAG-1', 'Sprint Retro')], events)
    expect(out.map((i) => i.key)).toEqual(['CAG-1'])
  })

  it('không có event nào → trả nguyên danh sách', () => {
    const list = [issue('CAG-1', 'A'), issue('CAG-2', 'B')]
    expect(excludeSprintEventIssues(list, [])).toBe(list)
  })

  it('event rỗng cả hai danh tính không loại gì (không thì nó loại mọi issue)', () => {
    const list = [issue('CAG-1', ''), issue('CAG-2', 'B')]
    expect(excludeSprintEventIssues(list, [ev({})]).map((i) => i.key)).toEqual(['CAG-1', 'CAG-2'])
  })

  it('so key không phân biệt hoa thường và khoảng trắng', () => {
    expect(isSprintEventIssue(
      { key: 'cag-100', summary: 'X' }, [ev({ issueKey: ' CAG-100 ' })],
    )).toBe(true)
  })
})

describe('eventAliasFor — tên event trên timeline', () => {
  const resolved = (name: string, issueKey: string | null, comment = ''): ResolvedSprintEvent => ({
    name, issueKey, comment, defaultMinutes: 15, reason: null, source: 'summary',
  })
  // Mọi ceremony cùng log vào task "S43 - Sprint Activities".
  const SHARED = [
    resolved('Daily', 'CAG-3739', 'Daily scrum'),
    resolved('Retro', 'CAG-3739'),
    resolved('Refinement', 'CAG-3739', 'Backlog refinement'),
  ]

  it('issue không thuộc event nào → null (giữ issue key)', () => {
    expect(eventAliasFor({ issueKey: 'CAG-1', comment: 'Daily scrum' }, SHARED)).toBeNull()
  })

  it('chỉ một event dùng issue đó → tên event, bất kể comment', () => {
    const events = [resolved('Daily', 'CAG-3065')]
    expect(eventAliasFor({ issueKey: 'cag-3065', comment: 'sửa lại' }, events)).toBe('Daily')
  })

  it('nhiều event chung issue → phân biệt bằng comment của event', () => {
    expect(eventAliasFor({ issueKey: 'CAG-3739', comment: '  daily  SCRUM ' }, SHARED)).toBe('Daily')
    expect(eventAliasFor({ issueKey: 'CAG-3739', comment: 'Backlog refinement' }, SHARED)).toBe('Refinement')
  })

  it('event không có comment → khớp theo tên event (nút điền tên vào comment)', () => {
    expect(eventAliasFor({ issueKey: 'CAG-3739', comment: 'Retro' }, SHARED)).toBe('Retro')
  })

  it('comment không khớp event nào, hoặc trống → null, không đoán', () => {
    expect(eventAliasFor({ issueKey: 'CAG-3739', comment: 'họp khách hàng' }, SHARED)).toBeNull()
    expect(eventAliasFor({ issueKey: 'CAG-3739', comment: '' }, SHARED)).toBeNull()
  })

  it('event chưa tra được issue (issueKey null) không được tính', () => {
    const events = [resolved('Daily', 'CAG-3739'), resolved('Retro', null)]
    expect(eventAliasFor({ issueKey: 'CAG-3739', comment: 'x' }, events)).toBe('Daily')
  })
})
