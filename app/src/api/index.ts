// 데이터 접근 계층. 화면/스토어는 이 파일의 함수만 호출한다.
// 지금은 목업 DB(localStorage)를 읽고 쓰지만, 시그니처는 서버 호출과 같은 async로 두었다 —
// Supabase가 붙으면 함수 안쪽만 supabase-js 호출로 바꾸면 되고 호출하는 쪽은 그대로다.
import { DEFAULT_CURRENCY, toCurrency } from '../domain/currency'
import type { Currency } from '../domain/currency'
import { generateInviteCode, parseInviteCode } from '../domain/inviteCode'
import { memberDisplayName } from '../domain/members'
import { assertNameLength } from '../domain/name'
import type { ReceiptScan } from '../domain/receiptScan'
import { expenseAddedTitle, expenseDeletedTitle, joinRequestTitle } from '../domain/notifications'
import { CURRENCY_LOCKED_MESSAGE, CURRENT_PASSWORD_MISMATCH, RECEIPT_SCAN_FAILED } from './errors'
import type {
  ExpenseInput,
  ExpenseWithParticipants,
  Group,
  GroupDetail,
  JoinRequest,
  Member,
  Notification,
  User,
} from '../domain/types'
import { USE_SUPABASE, openedFromRecoveryLink } from '../lib/supabase'
import { paths } from '../routes/paths'
import { clearStoredDb, loadDb, saveDb, uid } from './mockDb'
import type { MockDb, MockJoinRequest, MockSession } from './mockDb'
import { createSeed } from './mockSeed'
import * as remote from './supabaseApi'

let db: MockDb | null = null

function getDb(): MockDb {
  return (db ??= loadDb())
}

function commit(): void {
  saveDb(getDb())
}

const nowIso = () => new Date().toISOString()

/** 화면이 한 번에 그리는 데이터: 내가 속한 그룹들과 관련 유저·알림 */
export interface Snapshot {
  /** needsProfile: 로그인은 됐지만 이름·계좌(프로필)를 아직 등록하지 않음 → 화면이 계좌 등록으로 보낸다 */
  session: MockSession & { needsProfile?: boolean }
  users: User[]
  groups: GroupDetail[]
  /** 최신순 */
  notifications: Notification[]
  /** 내가 보낸 참여 요청 + 내가 방장인 그룹에 들어온 참여 요청, 오래된 순 */
  joinRequests: JoinRequest[]
}

/** 내가 속한 그룹만, 그 그룹의 멤버·지출(+참여자)·알림과 멤버가 가리키는 User를 묶어서 반환 */
export async function fetchSnapshot(): Promise<Snapshot> {
  if (USE_SUPABASE) return remote.fetchSnapshot()
  const d = getDb()
  const { userId, viewAsMemberId } = d.session

  const myGroupIds = new Set(
    d.members
      .filter((m) => (userId !== null ? m.userId === userId : m.id === viewAsMemberId))
      .map((m) => m.groupId),
  )

  const groups: GroupDetail[] = d.groups
    .filter((g) => myGroupIds.has(g.id))
    .map((g) => ({
      ...g,
      // 통화가 생기기 전에 저장된 목업 데이터는 currency가 없다 → KRW
      currency: toCurrency(g.currency),
      members: d.members
        .filter((m) => m.groupId === g.id)
        .map((m) => (d.guestSeats[m.id] ? { ...m, guestJoined: true } : m)),
      expenses: d.expenses
        .filter((e) => e.groupId === g.id)
        .map((e) => ({
          ...e,
          participants: d.expenseParticipants.filter((p) => p.expenseId === e.id),
        })),
    }))

  const userIds = new Set(groups.flatMap((g) => g.members.map((m) => m.userId)))
  // 그룹이 하나도 없는 신규 가입자도 자기 정보(이름·계좌)는 읽을 수 있어야 함 (03 인사말, 04 프로필)
  if (userId !== null) userIds.add(userId)
  const users = d.users.filter((u) => userIds.has(u.id))

  const notifications = d.notifications
    .filter((n) => myGroupIds.has(n.groupId))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))

  // 이름·계좌를 아직 등록하지 않은 계정(가입 확인만 마친 상태): 로그인된 회원으로 다루지 않고 계좌 등록으로 보낸다
  const me = userId !== null ? d.users.find((u) => u.id === userId) : undefined
  if (me && me.name === '') {
    return structuredClone({
      session: { userId: null, viewAsMemberId: null, needsProfile: true },
      users: [],
      groups: [],
      notifications: [],
      joinRequests: [],
    })
  }

  return structuredClone({ session: d.session, users, groups, notifications, joinRequests: visibleJoinRequests(d) })
}

function usersById(d: MockDb): Record<string, User> {
  return Object.fromEntries(d.users.map((u) => [u.id, u]))
}

function requireGroupMember(d: MockDb, groupId: string, memberId: string): Member {
  const member = d.members.find((m) => m.id === memberId && m.groupId === groupId)
  if (!member) throw new Error(`그룹(${groupId})의 멤버가 아니에요: ${memberId}`)
  return member
}

function validateExpenseInput(d: MockDb, input: ExpenseInput): void {
  if (!d.groups.some((g) => g.id === input.groupId)) throw new Error('존재하지 않는 그룹이에요')
  if (!Number.isInteger(input.amount) || input.amount <= 0) throw new Error('금액은 0보다 큰 정수여야 해요')
  if (!input.title.trim()) throw new Error('항목명을 입력해주세요')
  if (input.participants.length === 0) throw new Error('참여자는 최소 1명이어야 해요')
  requireGroupMember(d, input.groupId, input.paidBy)
  const seen = new Set<string>()
  for (const p of input.participants) {
    requireGroupMember(d, input.groupId, p.memberId)
    if (seen.has(p.memberId)) throw new Error('같은 참여자가 두 번 들어갈 수 없어요')
    seen.add(p.memberId)
  }
}

/** 지출 등록. 신규 등록일 때만 그룹에 "내역 추가" 알림을 남긴다(13 알림1, 문구는 생성 시점에 고정). */
export async function createExpense(input: ExpenseInput): Promise<ExpenseWithParticipants> {
  if (USE_SUPABASE) return remote.createExpense(input)
  const d = getDb()
  validateExpenseInput(d, input)

  const id = uid('e')
  const { participants, ...fields } = input
  const expense = { ...fields, id, title: input.title.trim(), createdAt: nowIso() }
  d.expenses.push(expense)
  const rows = participants.map((p) => ({ expenseId: id, memberId: p.memberId, shareAmount: p.shareAmount }))
  d.expenseParticipants.push(...rows)

  const group = d.groups.find((g) => g.id === input.groupId)!
  const payer = requireGroupMember(d, input.groupId, input.paidBy)
  d.notifications.push({
    id: uid('n'),
    groupId: group.id,
    memberId: payer.id,
    type: 'expense',
    title: expenseAddedTitle(group.name, memberDisplayName(payer, usersById(d))),
    createdAt: nowIso(),
    read: false,
  })

  commit()
  return structuredClone({ ...expense, participants: rows })
}

/** 지출 수정. 수정은 알림을 만들지 않는다(13 알림1). 소속 그룹은 바꿀 수 없다. */
export async function updateExpense(expenseId: string, input: ExpenseInput): Promise<ExpenseWithParticipants> {
  if (USE_SUPABASE) return remote.updateExpense(expenseId, input)
  const d = getDb()
  const existing = d.expenses.find((e) => e.id === expenseId)
  if (!existing) throw new Error('존재하지 않는 지출이에요')
  if (existing.groupId !== input.groupId) throw new Error('지출의 그룹은 바꿀 수 없어요')
  validateExpenseInput(d, input)

  const { participants, ...fields } = input
  Object.assign(existing, fields, { title: input.title.trim() })
  d.expenseParticipants = d.expenseParticipants.filter((p) => p.expenseId !== expenseId)
  const rows = participants.map((p) => ({ expenseId, memberId: p.memberId, shareAmount: p.shareAmount }))
  d.expenseParticipants.push(...rows)

  commit()
  return structuredClone({ ...existing, participants: rows })
}

/**
 * 영수증·결제 내역 사진(data URL)에서 결제 건을 읽는다. 결과는 폼을 채우는 제안일 뿐 저장하지 않는다.
 * 목업 모드에는 인식 서버가 없어서 안내 오류를 던진다 (화면은 "직접 입력"으로 안내).
 */
export async function scanReceipt(groupId: string, image: string, today: string): Promise<ReceiptScan> {
  if (USE_SUPABASE) return remote.scanReceipt(groupId, image, today)
  throw new Error(RECEIPT_SCAN_FAILED)
}

/** 지출 삭제. 이미 만들어진 알림은 그대로 둔다(13 §5: 알림은 생성 시점에 고정). */
export async function deleteExpense(expenseId: string): Promise<void> {
  if (USE_SUPABASE) return remote.deleteExpense(expenseId)
  const d = getDb()
  const expense = d.expenses.find((e) => e.id === expenseId)
  if (!expense) throw new Error('존재하지 않는 지출이에요')
  d.expenses = d.expenses.filter((e) => e.id !== expenseId)
  d.expenseParticipants = d.expenseParticipants.filter((p) => p.expenseId !== expenseId)

  // 삭제는 흔적을 남긴다: 지운 사람(지금 이 세션의 멤버)이 있을 때 같은 그룹에 알림. 지운 사람을 못 찾으면 만들지 않는다(DB 트리거와 같은 규칙).
  const { userId, viewAsMemberId } = d.session
  const deleter = d.members.find(
    (m) => m.groupId === expense.groupId && (userId !== null ? m.userId === userId : m.id === viewAsMemberId),
  )
  const group = d.groups.find((g) => g.id === expense.groupId)
  const payer = d.members.find((m) => m.id === expense.paidBy)
  if (deleter && group) {
    const users = usersById(d)
    d.notifications.push({
      id: uid('n'),
      groupId: group.id,
      memberId: deleter.id,
      type: 'expense_deleted',
      title: expenseDeletedTitle({
        groupName: group.name,
        itemTitle: expense.title,
        amount: expense.amount,
        currency: toCurrency(group.currency),
        payerName: payer ? memberDisplayName(payer, users) : '',
        deleterName: memberDisplayName(deleter, users),
      }),
      createdAt: nowIso(),
      read: false,
    })
  }
  commit()
}

/** 앱 미가입 친구를 이름만으로 추가(12). userId는 null. 대기 중 유저 추가는 알림을 만들지 않는다(13 알림2). */
export async function addPendingMember(groupId: string, name: string): Promise<Member> {
  assertNameLength(name)
  if (USE_SUPABASE) return remote.addPendingMember(groupId, name)
  const d = getDb()
  if (!d.groups.some((g) => g.id === groupId)) throw new Error('존재하지 않는 그룹이에요')
  const trimmed = name.trim()
  if (!trimmed) throw new Error('이름을 입력해주세요')

  const member: Member = {
    id: uid('m'),
    userId: null,
    groupId,
    role: 'member',
    name: trimmed,
    joinedAt: nowIso(),
  }
  d.members.push(member)
  commit()
  return structuredClone(member)
}

/**
 * 12: 게스트가 참여할 때 입력한 이름을 나중에 고침. 지금 이 브라우저가 차지하고 있는 자리(viewAsMemberId)만 바꿀 수 있다.
 * 이미 만들어진 알림 문구는 그대로 둔다(생성 시점 이름으로 고정 저장 — schema.md). 재입장은 member.id로 매칭하므로 영향 없다.
 */
export async function renameGuestMember(memberId: string, name: string): Promise<Member> {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('이름을 입력해주세요')
  assertNameLength(trimmed)
  if (USE_SUPABASE) return remote.renameGuestMember(memberId, trimmed)
  const d = getDb()
  if (d.session.viewAsMemberId !== memberId) throw new Error('본인의 이름만 수정할 수 있어요')
  const member = d.members.find((m) => m.id === memberId)
  if (!member) throw new Error('존재하지 않는 멤버예요')
  member.name = trimmed
  commit()
  return structuredClone(member)
}

function addMemberJoinedNotification(d: MockDb, group: Group, member: Member): void {
  d.notifications.push({
    id: uid('n'),
    groupId: group.id,
    memberId: member.id,
    type: 'member_joined',
    title: `${memberDisplayName(member, usersById(d))}님이 [${group.name}] 그룹에 참여했어요`,
    createdAt: nowIso(),
    read: false,
  })
}

/** 신규 유저가 그룹에 실제로 참여했을 때의 알림(13 알림2). 참여 흐름(06/07)에서 호출. */
export async function notifyMemberJoined(groupId: string, memberId: string): Promise<void> {
  // Supabase 모드: 참여 알림은 join_group(DB 함수)이 참여할 때 이미 만든다
  if (USE_SUPABASE) return
  const d = getDb()
  const group = d.groups.find((g) => g.id === groupId)
  const member = d.members.find((m) => m.id === memberId && m.groupId === groupId)
  if (!group || !member) return // 13 §6: 가리키는 대상을 못 찾으면 알림을 만들지 않음
  addMemberJoinedNotification(d, group, member)
  commit()
}

export async function markNotificationRead(notificationId: string): Promise<void> {
  if (USE_SUPABASE) return remote.markNotificationRead(notificationId)
  const d = getDb()
  const n = d.notifications.find((x) => x.id === notificationId)
  if (!n) return
  n.read = true
  commit()
}

// --- 01/02 로그인·회원가입, 04 프로필 ---
// 이메일은 대소문자 구분 없이 다룬다(저장도 소문자). 비밀번호 길이·이메일 형식 정책은 스펙에서 미정이라
// 01 스펙대로 "이메일에 @가 있고 비밀번호가 비어 있지 않은지"만 본다.

const normalizeEmail = (email: string) => email.trim().toLowerCase()

function requireSessionUser(d: MockDb): User {
  const user = d.users.find((u) => u.id === d.session.userId)
  if (!user) throw new Error('로그인이 필요해요')
  return user
}

/** 회원가입 1단계에서 "다음" 누를 때 쓰는 이메일 중복 체크 (2단계 제출 때 signUp이 한 번 더 검사) */
export async function isEmailTaken(email: string): Promise<boolean> {
  // Supabase 모드: DB 함수 is_email_registered로 확인한다 (계정 존재 여부가 노출되는 트레이드오프는 수용)
  if (USE_SUPABASE) return remote.isEmailRegistered(email)
  return getDb().users.some((u) => u.email === normalizeEmail(email))
}

/** 로그인만 한다. 이름·계좌 등록을 마치지 않은 계정인지는 로그인 뒤 fetchSnapshot의 needsProfile로 알 수 있다. */
export async function signIn(email: string, password: string): Promise<void> {
  if (USE_SUPABASE) return remote.signIn(email, password)
  const d = getDb()
  const user = d.users.find((u) => u.email === normalizeEmail(email))
  // 미가입 이메일과 비밀번호 불일치를 구분하지 않는다 (01 예외처리: 계정 존재 여부 노출 방지)
  if (!user || d.credentials[user.id] !== password) {
    throw new Error('이메일 또는 비밀번호가 일치하지 않아요.')
  }
  d.session = { userId: user.id, viewAsMemberId: null }
  commit()
}

export interface SignUpInput {
  email: string
  password: string
  /**
   * 가입 확인 메일을 눌러 로그인된 뒤 이름·계좌 등록까지 마치고 돌아갈 앱 안 경로 (기본: 그룹 목록).
   * 게스트가 가입하면 자기 자리의 초대 링크를 넘겨, 메일을 다른 브라우저에서 열어도 그 자리가 새 계정에 연결되게 한다.
   */
  redirectPath?: string
}

/**
 * 회원가입 1단계 제출. 이메일·비밀번호로 계정만 만든다 — 이름·계좌는 이메일 확인 뒤 `completeProfile`로 받는다.
 * Supabase 모드에서 이메일 확인이 켜져 있으면 SignUpConfirmationRequired로 던진다(화면이 "메일을 확인하세요"를 보여줌).
 * 목업은 메일 확인이 없어서 바로 로그인 상태가 되고, 이름·계좌가 빈 "프로필 미완성" 유저가 된다.
 */
export async function signUp(input: SignUpInput): Promise<void> {
  if (USE_SUPABASE) return remote.signUp(input)
  const d = getDb()
  const email = normalizeEmail(input.email)
  if (!email.includes('@')) throw new Error('이메일 형식이 올바르지 않아요')
  if (!input.password) throw new Error('비밀번호를 입력해주세요')
  if (d.users.some((u) => u.email === email)) throw new Error('이미 가입된 이메일이에요. 로그인해주세요.')

  const user: User = {
    id: uid('u'),
    authProvider: 'email',
    email,
    emailVerified: false,
    name: '',
    bank: '',
    account: '',
    seenGroupCreateCoach: false,
  }
  d.users.push(user)
  d.credentials[user.id] = input.password
  d.session = { userId: user.id, viewAsMemberId: null }
  commit()
}

/** 가입 확인 메일 다시 보내기. 목업은 메일을 보내지 않아 할 일이 없다. */
export async function resendSignupEmail(email: string, redirectPath?: string): Promise<void> {
  if (USE_SUPABASE) return remote.resendSignupEmail(email, redirectPath)
}

/** 이메일 확인 뒤 이름·은행·계좌(프로필)를 처음 등록한다 (02). 로그인한 상태여야 한다. */
export async function completeProfile(input: ProfileInput): Promise<User> {
  assertNameLength(input.name)
  if (USE_SUPABASE) return remote.completeProfile(input)
  const d = getDb()
  const user = requireSessionUser(d)
  const name = input.name.trim()
  const account = input.account.trim()
  if (!name || !input.bank || !account) throw new Error('이름, 은행, 계좌번호를 모두 입력해주세요')
  Object.assign(user, { name, bank: input.bank, account })
  commit()
  return structuredClone(user)
}

/** 로그아웃. 로그인 없이 참여한 게스트가 그룹 화면에서 나갈 때도 똑같이 세션을 비운다. */
export async function signOut(): Promise<void> {
  if (USE_SUPABASE) return remote.signOut()
  const d = getDb()
  d.session = { userId: null, viewAsMemberId: null }
  commit()
}

/**
 * 회원 탈퇴. User와 로그인 정보를 지우고, 그 사람의 Member와 지출은 그대로 둔다.
 * 이름은 Member.name으로 옮겨서 "이름 있는 미가입 멤버"로 남긴다 (schema.md "삭제 시 동작", DB의 preserve_member_name 트리거와 같은 규칙).
 */
/**
 * 그룹장 넘기기: 지금 그룹장을 내리고, leavingUserId를 뺀 정식 회원 중 가장 먼저 들어온 사람을 그룹장으로.
 * 정식 회원이 없으면 그룹장 없는 그룹이 된다(정식 회원만 바로 참여). 승인을 기다리던 요청은 그대로 두고 새 그룹장이 처리한다.
 */
function handOverOwner(d: MockDb, groupId: string, leavingUserId: string | null): void {
  const members = d.members.filter((m) => m.groupId === groupId)
  const next = members
    .filter((m) => m.userId !== null && m.userId !== leavingUserId)
    .sort((a, b) => a.joinedAt.localeCompare(b.joinedAt))[0]
  for (const m of members) if (m.role === 'owner') m.role = 'member'
  if (next) next.role = 'owner'
}

export async function deleteAccount(): Promise<void> {
  if (USE_SUPABASE) return remote.deleteAccount()
  const d = getDb()
  const user = requireSessionUser(d)
  // 내가 그룹장인 그룹은 먼저 넘긴다 (DB의 delete_my_account → hand_over_owner와 같은 규칙)
  for (const member of d.members) {
    if (member.userId === user.id && member.role === 'owner') handOverOwner(d, member.groupId, user.id)
  }
  for (const member of d.members) {
    if (member.userId !== user.id) continue
    member.name = user.name
    member.userId = null
  }
  d.users = d.users.filter((u) => u.id !== user.id)
  delete d.credentials[user.id]
  d.passwordResets = d.passwordResets.filter((r) => r.userId !== user.id)
  d.joinRequests = d.joinRequests.filter((r) => r.userId !== user.id)
  d.session = { userId: null, viewAsMemberId: null }
  commit()
}

export interface ProfileInput {
  name: string
  bank: string
  account: string
}

/** 프로필 저장(04). 멤버 화면의 이름/계좌는 매번 User에서 읽으므로 모든 그룹에 바로 반영된다. */
export async function updateProfile(input: ProfileInput): Promise<User> {
  assertNameLength(input.name)
  if (USE_SUPABASE) return remote.updateProfile(input)
  const d = getDb()
  const user = requireSessionUser(d)
  const name = input.name.trim()
  const account = input.account.trim()
  if (!name || !input.bank || !account) throw new Error('이름, 은행, 계좌번호를 모두 입력해주세요')
  Object.assign(user, { name, bank: input.bank, account })
  commit()
  return structuredClone(user)
}

/** 03의 "그룹을 만들고 정산을 시작해요" 안내를 본 것으로 처리(유저당 1회) */
export async function markGroupCreateCoachSeen(): Promise<void> {
  if (USE_SUPABASE) return remote.markGroupCreateCoachSeen()
  const d = getDb()
  const user = requireSessionUser(d)
  if (user.seenGroupCreateCoach) return
  user.seenGroupCreateCoach = true
  commit()
}

// --- 05 그룹 생성 ---

/** 그룹 생성. 만든 사람은 owner 멤버로 자동 등록되고, 그룹은 빈 상태로 시작한다(05). 정식 회원만 가능. */
export async function createGroup(name: string): Promise<Group> {
  if (USE_SUPABASE) return remote.createGroup(name)
  const d = getDb()
  const user = requireSessionUser(d)
  const trimmed = name.trim()
  if (!trimmed) throw new Error('그룹 이름을 입력해주세요')

  let inviteCode = generateInviteCode()
  while (d.groups.some((g) => g.inviteCode === inviteCode)) inviteCode = generateInviteCode()

  const group: Group = { id: uid('g'), name: trimmed, inviteCode, currency: DEFAULT_CURRENCY }
  d.groups.push(group)
  d.members.push({
    id: uid('m'),
    userId: user.id,
    groupId: group.id,
    role: 'owner',
    name: null,
    joinedAt: nowIso(),
  })
  commit()
  return structuredClone(group)
}

/**
 * 그룹 통화 바꾸기 (KRW ↔ USD). 그룹 멤버 누구나 바꿀 수 있지만, 지출이 하나라도 있으면 바꿀 수 없다 —
 * 금액은 통화의 최소 단위 정수로 저장돼서(₩10,000 = 10000, $100.00 = 10000) 통화만 바꾸면 금액 뜻이 달라진다.
 */
export async function setGroupCurrency(groupId: string, currency: Currency): Promise<void> {
  if (USE_SUPABASE) return remote.setGroupCurrency(groupId, currency)
  const d = getDb()
  const group = d.groups.find((g) => g.id === groupId)
  if (!group) throw new Error('그룹을 찾을 수 없어요')
  const { userId, viewAsMemberId } = d.session
  const isMember = d.members.some(
    (m) => m.groupId === groupId && (userId !== null ? m.userId === userId : m.id === viewAsMemberId),
  )
  if (!isMember) throw new Error('그룹 멤버만 바꿀 수 있어요')
  if (d.expenses.some((e) => e.groupId === groupId)) throw new Error(CURRENCY_LOCKED_MESSAGE)
  group.currency = currency
  commit()
}

/**
 * 초대코드 재발급(12). 새 코드가 만들어지면 이전 코드와 그 코드로 만든 개인 초대 링크는 즉시 못 쓴다 —
 * 코드가 새어 나갔을 때 방장이 끊는 용도. 이미 참여한 멤버에게는 영향이 없다. 방장(정식 회원)만 가능.
 */
export async function rotateInviteCode(groupId: string): Promise<string> {
  if (USE_SUPABASE) return remote.rotateInviteCode(groupId)
  const d = getDb()
  const user = requireSessionUser(d)
  const group = d.groups.find((g) => g.id === groupId)
  if (!group) throw new Error('존재하지 않는 그룹이에요')
  const isOwner = d.members.some((m) => m.groupId === groupId && m.userId === user.id && m.role === 'owner')
  if (!isOwner) throw new Error('방장만 초대코드를 새로 만들 수 있어요')

  let inviteCode = generateInviteCode()
  while (d.groups.some((g) => g.inviteCode === inviteCode)) inviteCode = generateInviteCode()
  group.inviteCode = inviteCode
  commit()
  return inviteCode
}

// --- 06/07 초대코드로 참여 (방장 승인) ---
// fetchSnapshot은 "내가 속한 그룹"만 돌려주므로, 아직 멤버가 아닌 그룹은 이 함수들로만 다룬다.
// 참여는 바로 멤버가 되지 않고 "참여 요청"만 남긴다. 방장이 승인(approveJoinRequest)해야 실제 멤버가 된다 —
// 로그인·가입·게스트·개인 초대 링크 모두 같다. 이미 그 그룹 멤버인 계정(게스트는 이 브라우저)의 재입장만 승인 없이 들어간다.

/** 07 "나 고르기" 목록의 한 줄. hasAccount가 true면(이미 가입됨) 고를 수 없다. */
export interface JoinCandidate {
  id: string
  name: string
  hasAccount: boolean
}

export type JoinResolution =
  | { kind: 'not-found' }
  /** 이미 그 그룹 멤버(재입장) → 그룹 안으로 */
  | { kind: 'joined'; groupId: string }
  /** 참여 요청을 보냈고 방장 승인을 기다리는 중 */
  | { kind: 'requested'; groupId: string; groupName: string }
  /** 방장이 내 요청을 거절함. "다시 요청하기"를 누르면 retry(초대/멤버 고르기) 화면으로 */
  | { kind: 'rejected'; groupId: string; groupName: string; retry: JoinStart }
  | JoinStart

/** 아직 요청 전: 개인 초대 링크(invite) 또는 공용 코드(pick) */
export type JoinStart =
  /** 개인 초대 링크 → 그룹 이름과 "참여하기"를 보여주고, 누르면 그 자리(memberId)로 참여 요청 */
  | { kind: 'invite'; groupId: string; groupName: string; memberId: string; memberName: string }
  /** 공용 코드 → 07 화면에서 본인을 고르거나 새로 참여 */
  | { kind: 'pick'; groupId: string; groupName: string; candidates: JoinCandidate[] }

/** 승인 대기 화면이 확인하는 내 요청 상태. rejected: 방장이 거절, none: 요청이 없음(취소됨) */
export type JoinRequestStatus = 'joined' | 'pending' | 'rejected' | 'none'

/** 이 그룹에서 내 자리 — 정식 회원은 계정으로, 게스트는 지금 보는 자리 또는 이 브라우저가 승인받은 자리로 찾는다 */
function findMyMember(d: MockDb, groupId: string): Member | undefined {
  const { userId, viewAsMemberId } = d.session
  return d.members.find(
    (m) =>
      m.groupId === groupId &&
      (userId !== null
        ? m.userId === userId
        : m.id === viewAsMemberId || (d.guestKey !== null && d.guestSeats[m.id] === d.guestKey)),
  )
}

function isMyRequest(d: MockDb, r: MockJoinRequest): boolean {
  const { userId } = d.session
  return userId !== null ? r.userId === userId : d.guestKey !== null && r.guestKey === d.guestKey
}

/** 이 그룹에 내가 보낸 요청 (대기 중이든 거절됐든) */
function findMyRequest(d: MockDb, groupId: string): MockJoinRequest | undefined {
  return d.joinRequests.find((r) => r.groupId === groupId && isMyRequest(d, r))
}

const statusOf = (r: MockJoinRequest) => r.status ?? 'pending'

function isGroupOwner(d: MockDb, groupId: string): boolean {
  const { userId } = d.session
  return userId !== null && d.members.some((m) => m.groupId === groupId && m.userId === userId && m.role === 'owner')
}

/** 내가 보낸 요청 + 내가 방장인 그룹에 들어온 요청 (DB의 list_join_requests와 같은 범위) */
function visibleJoinRequests(d: MockDb): JoinRequest[] {
  const users = usersById(d)
  return d.joinRequests
    // 방장에게는 대기 중인 요청만 (거절한 요청은 요청한 사람에게만 남는다)
    .filter((r) => isMyRequest(d, r) || (isGroupOwner(d, r.groupId) && statusOf(r) === 'pending'))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
    .map((r) => {
      const slot = r.memberId ? d.members.find((m) => m.id === r.memberId) : undefined
      return {
        id: r.id,
        groupId: r.groupId,
        groupName: d.groups.find((g) => g.id === r.groupId)?.name ?? '',
        name: r.name,
        memberId: r.memberId,
        memberName: slot ? memberDisplayName(slot, users) : null,
        isGuest: r.guestKey !== null,
        mine: isMyRequest(d, r),
        status: statusOf(r),
        createdAt: r.createdAt,
      }
    })
}

/**
 * 참여 요청을 남긴다. 같은 사람이 다시 요청하면 이전 요청을 새 내용으로 바꾸고, 방장 알림은 처음 요청할 때만 만든다.
 * memberId가 있으면 그 자리(아직 계정이 연결되지 않은 자리)로 들어가겠다는 요청이다.
 */
function addJoinRequest(d: MockDb, group: Group, memberId: string | null, guestName: string | null): void {
  // 이미 이 그룹 멤버면 요청할 것이 없다 (DB의 request_join도 재입장은 요청 없이 끝낸다)
  if (findMyMember(d, group.id)) return
  const slot = memberId ? d.members.find((m) => m.id === memberId && m.groupId === group.id) : undefined
  if (memberId && !slot) throw new Error('존재하지 않는 멤버예요')
  if (slot && slot.userId !== null) throw new Error('이미 가입된 멤버예요')

  const { userId } = d.session
  let name: string
  if (userId !== null) {
    name = requireSessionUser(d).name
  } else {
    name = slot?.name ?? (guestName ?? '').trim()
    if (!name) throw new Error('이름을 입력해주세요')
    d.guestKey ??= uid('guest')
  }

  // 그룹장이 없는 그룹(그룹장이 탈퇴했고 남은 정식 회원도 없음): 승인할 사람이 없으니 **정식 회원**만 바로 참여하고 새 그룹장이 된다.
  // 게스트는 바로 들어올 수 없고(요청만 남김), 이미 게스트가 차지한 자리도 바로 가져갈 수 없다 (DB의 request_join과 같은 규칙)
  const seatTakenByGuest = slot !== undefined && d.guestSeats[slot.id] !== undefined
  if (userId !== null && !seatTakenByGuest && !d.members.some((m) => m.groupId === group.id && m.role === 'owner')) {
    d.joinRequests = d.joinRequests.filter((r) => !(r.groupId === group.id && isMyRequest(d, r)))
    let member = slot
    if (!member) {
      member = { id: uid('m'), userId: null, groupId: group.id, role: 'member', name, joinedAt: nowIso() }
      d.members.push(member)
    }
    member.userId = userId
    member.name = null
    handOverOwner(d, group.id, null)
    addMemberJoinedNotification(d, group, member)
    return
  }

  // 대기 중인 요청을 바꾸는 경우만 알림을 또 만들지 않는다 (거절된 뒤 다시 요청하면 방장에게 다시 알린다)
  const previous = findMyRequest(d, group.id)
  const hadRequest = previous !== undefined && statusOf(previous) === 'pending'
  d.joinRequests = d.joinRequests.filter((r) => !(r.groupId === group.id && isMyRequest(d, r)))
  d.joinRequests.push({
    id: uid('jr'),
    groupId: group.id,
    userId,
    guestKey: userId !== null ? null : d.guestKey,
    memberId,
    name,
    createdAt: nowIso(),
    status: 'pending',
  })
  if (!hadRequest) {
    d.notifications.push({
      id: uid('n'),
      groupId: group.id,
      memberId: null,
      type: 'join_request',
      title: joinRequestTitle(group.name, name),
      createdAt: nowIso(),
      read: false,
    })
  }
}

/** 대기 중 멤버 자리를 실제 계정으로 교체. id는 그대로라 그 자리를 가리키던 지출이 자동으로 이어진다. */
function claimMember(d: MockDb, group: Group, member: Member, userId: string): void {
  member.userId = userId
  member.name = null
  member.joinedAt = nowIso()
  addMemberJoinedNotification(d, group, member)
}

/** 06: 코드 확인. 재입장이면 바로 들어가고, 이미 보낸 요청이 있으면 대기, 개인 초대 링크면 그 자리로 요청, 아니면 07로 넘긴다. */
export async function resolveInviteCode(raw: string): Promise<JoinResolution> {
  if (USE_SUPABASE) return remote.resolveInviteCode(raw)
  const d = getDb()
  const { code, targetMemberId } = parseInviteCode(raw)
  const group = d.groups.find((g) => g.inviteCode === code)
  if (!group) return { kind: 'not-found' }

  const mine = findMyMember(d, group.id)
  if (mine) {
    // 게스트가 승인받은 자리로 처음 들어오는 경우 그 자리를 "지금 보는 자리"로
    if (d.session.userId === null && d.session.viewAsMemberId !== mine.id) {
      d.session.viewAsMemberId = mine.id
      commit()
    }
    return { kind: 'joined', groupId: group.id }
  }

  const request = findMyRequest(d, group.id)
  if (request && statusOf(request) === 'pending') return { kind: 'requested', groupId: group.id, groupName: group.name }

  const start = joinStart(d, group, targetMemberId)
  return request ? { kind: 'rejected', groupId: group.id, groupName: group.name, retry: start } : start
}

/** 요청 전 화면: 개인 초대 링크(invite) 또는 공용 코드의 멤버 고르기(pick) */
function joinStart(d: MockDb, group: Group, targetMemberId: string | null): JoinStart {
  const members = d.members.filter((m) => m.groupId === group.id)
  const users = usersById(d)
  // 개인 초대 링크: 그 자리가 아직 비어 있을 때만 그 자리로 참여를 권한다. 이미 누가 차지했으면 공용 코드처럼 07로 넘김(06 예외처리)
  const target = targetMemberId ? members.find((m) => m.id === targetMemberId && m.userId === null) : undefined
  if (target) {
    return {
      kind: 'invite',
      groupId: group.id,
      groupName: group.name,
      memberId: target.id,
      memberName: memberDisplayName(target, users),
    }
  }

  return {
    kind: 'pick',
    groupId: group.id,
    groupName: group.name,
    candidates: members.map((m) => ({
      id: m.id,
      name: memberDisplayName(m, users),
      hasAccount: m.userId !== null,
    })),
  }
}

function requireGroup(d: MockDb, groupId: string): Group {
  const group = d.groups.find((g) => g.id === groupId)
  if (!group) throw new Error('존재하지 않는 그룹이에요')
  return group
}

/** 07: 목록에서 "이게 나예요" → 그 자리로 참여 요청. */
export async function joinAsExistingMember(groupId: string, memberId: string): Promise<void> {
  if (USE_SUPABASE) return remote.joinAsExistingMember(groupId, memberId)
  const d = getDb()
  addJoinRequest(d, requireGroup(d, groupId), memberId, null)
  commit()
}

/** 07(로그인 안 함): 목록에 없으면 이름만으로 새로 참여 요청. 승인되면 계정 없는 멤버(게스트)가 만들어진다. */
export async function joinAsNewGuest(groupId: string, name: string): Promise<void> {
  assertNameLength(name)
  if (USE_SUPABASE) return remote.joinAsNewGuest(groupId, name)
  const d = getDb()
  const group = requireGroup(d, groupId)
  if (d.session.userId !== null) throw new Error('로그인한 상태에서는 이름만으로 참여할 수 없어요')
  if (!name.trim()) throw new Error('이름을 입력해주세요')
  addJoinRequest(d, group, null, name)
  commit()
}

/** 07(로그인 함): 목록에 없으면 내 계정으로 새 멤버 참여 요청 (이름은 계정 이름 그대로). */
export async function joinAsNewAccountMember(groupId: string): Promise<void> {
  if (USE_SUPABASE) return remote.joinAsNewAccountMember(groupId)
  const d = getDb()
  const group = requireGroup(d, groupId)
  requireSessionUser(d)
  addJoinRequest(d, group, null, null)
  commit()
}

/** 승인 대기 화면에서 주기적으로 확인: 승인돼 멤버가 됐는지, 아직 대기 중인지, 요청이 없어졌는지(거절·취소). */
export async function checkJoinRequest(groupId: string): Promise<JoinRequestStatus> {
  if (USE_SUPABASE) return remote.checkJoinRequest(groupId)
  const d = getDb()
  const mine = findMyMember(d, groupId)
  if (mine) {
    if (d.session.userId === null && d.session.viewAsMemberId !== mine.id) {
      d.session.viewAsMemberId = mine.id
      commit()
    }
    return 'joined'
  }
  const request = findMyRequest(d, groupId)
  return request ? statusOf(request) : 'none'
}

/** 요청한 사람이 참여 요청을 취소 */
export async function cancelJoinRequest(groupId: string): Promise<void> {
  if (USE_SUPABASE) return remote.cancelJoinRequest(groupId)
  const d = getDb()
  d.joinRequests = d.joinRequests.filter((r) => !(r.groupId === groupId && isMyRequest(d, r)))
  commit()
}

function requireReviewableRequest(d: MockDb, requestId: string): MockJoinRequest {
  const request = d.joinRequests.find((r) => r.id === requestId)
  if (!request || statusOf(request) !== 'pending') throw new Error('이미 처리된 요청이에요')
  requireSessionUser(d)
  if (!isGroupOwner(d, request.groupId)) throw new Error('방장만 참여 요청을 처리할 수 있어요')
  return request
}

const SLOT_TAKEN_MESSAGE = '그 자리는 이미 다른 사람이 차지했어요. 거절한 뒤 다시 요청해달라고 해주세요.'

/**
 * 방장 승인 → 이때 실제 멤버가 된다(DB의 approve_join_request). 참여 알림 규칙은 예전과 같다:
 * 새 멤버가 생기거나 정식 회원이 자리를 채우면 알림, 게스트가 기존 자리를 다시 고른 재입장은 알림 없음.
 */
export async function approveJoinRequest(requestId: string): Promise<void> {
  if (USE_SUPABASE) return remote.approveJoinRequest(requestId)
  const d = getDb()
  const request = requireReviewableRequest(d, requestId)
  const group = requireGroup(d, request.groupId)
  const members = d.members.filter((m) => m.groupId === group.id)
  const removeRequest = () => {
    d.joinRequests = d.joinRequests.filter((r) => r.id !== requestId)
  }

  // 요청한 뒤 이미 멤버가 됐으면 요청만 정리
  const already = members.find((m) =>
    request.userId !== null ? m.userId === request.userId : d.guestSeats[m.id] === request.guestKey,
  )
  if (already) {
    removeRequest()
    commit()
    return
  }

  const slot = request.memberId ? members.find((m) => m.id === request.memberId && m.userId === null) : undefined
  if (request.memberId && !slot) throw new Error(SLOT_TAKEN_MESSAGE)

  if (request.guestKey !== null) {
    if (slot) {
      d.guestSeats[slot.id] = request.guestKey
    } else {
      const member: Member = {
        id: uid('m'),
        userId: null,
        groupId: group.id,
        role: 'member',
        name: request.name,
        joinedAt: nowIso(),
      }
      d.members.push(member)
      d.guestSeats[member.id] = request.guestKey
      addMemberJoinedNotification(d, group, member)
    }
  } else if (request.userId !== null) {
    if (slot) {
      claimMember(d, group, slot, request.userId)
    } else {
      const member: Member = {
        id: uid('m'),
        userId: request.userId,
        groupId: group.id,
        role: 'member',
        name: null,
        joinedAt: nowIso(),
      }
      d.members.push(member)
      addMemberJoinedNotification(d, group, member)
    }
  }
  removeRequest()
  commit()
}

/**
 * 방장 거절 → 요청을 지우지 않고 "거절됨"으로 남긴다. 요청한 사람은 대기 화면이나 같은 링크에서 "거절됐어요"를 보고,
 * 다시 요청하면 새 요청으로 바뀐다. 방장 화면에서는 사라진다.
 */
export async function rejectJoinRequest(requestId: string): Promise<void> {
  if (USE_SUPABASE) return remote.rejectJoinRequest(requestId)
  const d = getDb()
  requireReviewableRequest(d, requestId).status = 'rejected'
  commit()
}

// --- 14 비밀번호 재설정 ---

/**
 * Supabase 모드에서 재설정 메일 링크로 들어왔는지. 목업은 링크에 `?token=`을 붙여 구분하지만,
 * Supabase는 주소의 `#...`로 돌아오므로 화면이 이 값으로 "새 비밀번호 설정" 단계를 보여준다.
 */
export const hasPasswordResetLink = (): boolean => USE_SUPABASE && openedFromRecoveryLink

/** Supabase 링크에는 화면이 넘겨줄 토큰이 없어서 쓰는 자리 채움 값 (isPasswordResetTokenValid/resetPassword가 무시함) */
export const RECOVERY_LINK_TOKEN = 'recovery-link'

/** 재설정 링크 유효 시간. 스펙(14)에서 정책 미정이라 흔히 권장하는 30분을 임시로 씀. */
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000

function findValidReset(d: MockDb, token: string) {
  const now = Date.now()
  return d.passwordResets.find((r) => r.token === token && !r.used && new Date(r.expiresAt).getTime() > now)
}

/**
 * 재설정 링크 요청. 가입된 이메일이든 아니든 똑같이 끝난다(14 예외처리: 계정 존재 여부 노출 방지).
 * 메일 발송이 없는 목업이라, 개발 중엔 콘솔에 링크를 찍어 준다.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  if (USE_SUPABASE) return remote.requestPasswordReset(email)
  const d = getDb()
  const user = d.users.find((u) => u.email === normalizeEmail(email))
  if (!user) return

  const token = crypto.randomUUID()
  d.passwordResets.push({
    token,
    userId: user.id,
    expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS).toISOString(),
    used: false,
  })
  commit()
  if (import.meta.env.DEV) {
    const origin = globalThis.location?.origin ?? ''
    console.info(`[목업] 비밀번호 재설정 링크: ${origin}${paths.passwordReset}?token=${token}`)
  }
}

export async function isPasswordResetTokenValid(token: string): Promise<boolean> {
  if (USE_SUPABASE) return remote.isPasswordResetTokenValid()
  return findValidReset(getDb(), token) !== undefined
}

/** 새 비밀번호 저장. 토큰은 1회용이라 성공하면 그 유저의 모든 재설정 링크가 무효가 된다. */
export async function resetPassword(token: string, newPassword: string): Promise<void> {
  if (USE_SUPABASE) return remote.resetPassword(newPassword)
  const d = getDb()
  const reset = findValidReset(d, token)
  if (!reset) throw new Error('링크가 만료되었거나 이미 사용됐어요. 재설정 링크를 다시 받아주세요.')
  if (!newPassword) throw new Error('새 비밀번호를 입력해주세요')

  d.credentials[reset.userId] = newPassword
  for (const r of d.passwordResets) if (r.userId === reset.userId) r.used = true
  commit()
}

/**
 * 04: 로그인한 회원이 프로필에서 비밀번호를 바꾼다. 현재 비밀번호가 맞아야 하고, 바꾼 뒤에도 로그인 상태는 그대로다.
 */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  if (USE_SUPABASE) return remote.changePassword(currentPassword, newPassword)
  const d = getDb()
  const user = requireSessionUser(d)
  if (d.credentials[user.id] !== currentPassword) throw new Error(CURRENT_PASSWORD_MISMATCH)
  if (!newPassword) throw new Error('새 비밀번호를 입력해주세요')
  if (newPassword === currentPassword) throw new Error('이전과 다른 비밀번호를 입력해주세요.')
  d.credentials[user.id] = newPassword
  commit()
}

/**
 * 개발용: 목업 데이터를 시드 상태로 되돌림 (브라우저 콘솔의 window.__resetMockData()로도 호출 가능).
 * 기본값은 테스트 계정으로 로그인된 상태(테스트가 전제), 실제 앱의 리셋은 signedIn: false로 인트로부터 시작한다.
 */
export async function resetMockData({ signedIn = true }: { signedIn?: boolean } = {}): Promise<void> {
  clearStoredDb()
  db = createSeed(Date.now(), { signedIn })
  commit()
}
