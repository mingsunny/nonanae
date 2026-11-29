// Supabase 연동 (1단계: 로그인·가입·프로필 / 2단계: 그룹 생성·초대코드 참여). api/index.ts가 VITE_USE_SUPABASE=true일 때만 여기로 넘겨준다.
// 로그인은 Supabase Auth, 이름·계좌 같은 프로필은 public.profiles 테이블이 맡는다 (docs/spec/schema.md "DB 구현").
// 게스트는 Supabase 익명 로그인 세션으로 표현한다 — User(프로필)는 없고, members.guest_uid로 자기 자리를 가리킨다.
import type { AuthError, PostgrestError, User as AuthUser } from '@supabase/supabase-js'
import { toCurrency } from '../domain/currency'
import type { Currency } from '../domain/currency'
import { parseInviteCode } from '../domain/inviteCode'
import type { ReceiptScan } from '../domain/receiptScan'
import { NAME_TOO_LONG_MESSAGE, assertNameLength } from '../domain/name'
import { PASSWORD_RULE_HINT } from '../domain/password'
import { PRIVACY_VERSION } from '../domain/privacyPolicy'
import { TERMS_VERSION } from '../domain/termsOfService'
import type {
  Category,
  Expense,
  ExpenseInput,
  ExpenseParticipant,
  ExpenseWithParticipants,
  Group,
  GroupDetail,
  JoinRequest,
  Member,
  Notification,
  NotificationType,
  SplitType,
  User,
} from '../domain/types'
import { CURRENCY_LOCKED_MESSAGE, CURRENT_PASSWORD_MISMATCH, RECEIPT_SCAN_FAILED, SignUpConfirmationRequired } from './errors'
import { CAPTCHA_FAILED_MESSAGE, captchaOptions, getCaptchaToken } from '../lib/captcha'
import { getSupabase, openedFromRecoveryLink } from '../lib/supabase'
import { paths } from '../routes/paths'
import type { JoinRequestStatus, JoinResolution, JoinStart, ProfileInput, SignUpInput, Snapshot } from './index'

/**
 * 다른 회원도 읽을 수 있는 프로필 컬럼 (DB는 snake_case). 은행·계좌번호는 일부러 뺐다 —
 * profiles 테이블에서 직접 읽지 못하게 막아 두었고(20261003000100_restrict_profile_columns.sql),
 * 내 것은 get_my_profile(), 돈을 받을 사람의 것은 get_payee_accounts() 함수로만 읽는다.
 */
interface PublicProfileRow {
  id: string
  name: string
  seen_group_create_coach: boolean
}

/** get_my_profile()이 돌려주는 내 프로필 (계좌 포함) */
interface MyProfileRow extends PublicProfileRow {
  bank: string
  account: string
}

/** get_payee_accounts()가 돌려주는 한 줄: 돈을 받을 수 있는(지출을 결제한) 회원의 계좌 */
interface PayeeAccountRow {
  user_id: string
  bank: string
  account: string
}

const PUBLIC_PROFILE_COLUMNS = 'id, name, seen_group_create_coach'

interface BankAccount {
  bank: string
  account: string
}

/** 프로필(이름)에 로그인 계정 정보(이메일·인증 여부)와, 볼 수 있는 경우의 계좌를 합쳐 앱의 User로 만든다. */
function toUser(
  profile: PublicProfileRow,
  account: { email: string; emailVerified: boolean },
  bankAccount: BankAccount | null,
): User {
  return {
    id: profile.id,
    authProvider: 'email',
    email: account.email,
    emailVerified: account.emailVerified,
    name: profile.name,
    bank: bankAccount?.bank ?? null,
    account: bankAccount?.account ?? null,
    seenGroupCreateCoach: profile.seen_group_create_coach,
  }
}

/** 내 로그인 계정에서 뽑은 이메일 정보 */
const accountOf = (authUser: AuthUser) => ({
  email: authUser.email ?? '',
  emailVerified: authUser.email_confirmed_at != null,
})

/** Supabase가 주는 영어 에러를 화면에 보여줄 한국어 문구로 바꾼다 (01/02 예외처리). */
export function authErrorMessage(error: AuthError): string {
  switch (error.code) {
    case 'invalid_credentials':
      // 미가입 이메일과 비밀번호 불일치를 구분하지 않는다 (계정 존재 여부 노출 방지)
      return '이메일 또는 비밀번호가 일치하지 않아요.'
    case 'user_already_exists':
    case 'email_exists':
      return '이미 가입된 이메일이에요. 로그인해주세요.'
    case 'weak_password':
      // 서버(Supabase Auth)의 비밀번호 규칙은 화면 규칙과 같다(domain/password.ts). 규칙을 그대로 알려준다.
      return `비밀번호는 ${PASSWORD_RULE_HINT}.`
    case 'same_password':
      return '이전과 다른 비밀번호를 입력해주세요.'
    case 'email_address_invalid':
    case 'validation_failed':
      return '이메일 형식이 올바르지 않아요'
    case 'anonymous_provider_disabled':
      return '지금은 로그인 없이 참여할 수 없어요. 로그인하거나 가입해주세요.'
    case 'captcha_failed':
      return CAPTCHA_FAILED_MESSAGE
    case 'over_request_rate_limit':
    case 'over_email_send_rate_limit':
      return '요청이 너무 많아요. 잠시 후 다시 시도해주세요.'
    default:
      console.error('[supabase auth]', error)
      return '요청을 처리하지 못했어요. 잠시 후 다시 시도해주세요.'
  }
}

async function requireAuthUserId(): Promise<string> {
  const { data } = await getSupabase().auth.getSession()
  const authUser = data.session?.user
  // 게스트(익명) 세션은 프로필이 없으므로 정식 회원 전용 기능에는 쓸 수 없다
  if (!authUser || authUser.is_anonymous) throw new Error('로그인이 필요해요')
  return authUser.id
}

/** 지금 로그인한 정식 회원. 로그인 안 했거나 게스트(익명)면 null. */
function loadSessionUser(): Promise<User | null> {
  return retryOnFutureJwt(readSessionUser)
}

async function readSessionUser(): Promise<User | null> {
  const supabase = getSupabase()
  const { data } = await supabase.auth.getSession()
  const authUser = data.session?.user
  if (!authUser || authUser.is_anonymous) return null

  // 내 계좌는 테이블에서 직접 읽을 수 없고 함수로만 읽는다
  const { data: profile, error } = await supabase.rpc('get_my_profile').maybeSingle<MyProfileRow>()
  if (error) throw new Error(`프로필을 불러오지 못했어요: ${error.message}`)
  // 세션은 남아 있는데 프로필이 없는 경우(탈퇴 직후 등)는 로그아웃 상태로 본다
  return profile ? toUser(profile, accountOf(authUser), { bank: profile.bank, account: profile.account }) : null
}

// --- 서버 행 → 앱 타입 (DB는 snake_case) ---

interface GroupRow {
  id: string
  name: string
  invite_code: string
  /** 20261116100000_group_currency.sql 적용 전에는 컬럼이 없다 → KRW로 본다 */
  currency?: string | null
}
interface MemberRow {
  id: string
  group_id: string
  user_id: string | null
  guest_uid: string | null
  role: 'owner' | 'member'
  name: string | null
  joined_at: string
}
interface ExpenseRow {
  id: string
  group_id: string
  paid_by: string
  title: string
  amount: number
  category: Category
  receipt_image_url: string | null
  split_type: SplitType
  spent_at: string
  created_at: string
}
interface ParticipantRow {
  expense_id: string
  member_id: string
  share_amount: number | null
}
interface NotificationRow {
  id: string
  group_id: string
  member_id: string | null
  type: NotificationType
  title: string
  created_at: string
  read: boolean
}

const toGroup = (r: GroupRow): Group => ({
  id: r.id,
  name: r.name,
  inviteCode: r.invite_code,
  currency: toCurrency(r.currency),
})
const toMember = (r: MemberRow): Member => ({
  id: r.id,
  userId: r.user_id,
  groupId: r.group_id,
  role: r.role,
  name: r.name,
  joinedAt: r.joined_at,
  ...(r.guest_uid !== null ? { guestJoined: true } : {}),
})
const toNotification = (r: NotificationRow): Notification => ({
  id: r.id,
  groupId: r.group_id,
  memberId: r.member_id,
  type: r.type,
  title: r.title,
  createdAt: r.created_at,
  read: r.read,
})

const EXPENSE_COLUMNS =
  'id, group_id, paid_by, title, amount, category, receipt_image_url, split_type, spent_at, created_at'
const MEMBER_COLUMNS = 'id, group_id, user_id, guest_uid, role, name, joined_at'

const toExpense = (r: ExpenseRow): Expense => ({
  id: r.id,
  groupId: r.group_id,
  paidBy: r.paid_by,
  title: r.title,
  amount: r.amount,
  category: r.category,
  receiptImageUrl: r.receipt_image_url,
  splitType: r.split_type,
  spentAt: r.spent_at,
  createdAt: r.created_at,
})
const toParticipant = (p: ParticipantRow): ExpenseParticipant => ({
  expenseId: p.expense_id,
  memberId: p.member_id,
  shareAmount: p.share_amount,
})

/** 조회 결과의 error를 던지고, 행 배열로 돌려준다 */
function rowsOrThrow<T>(result: { data: unknown; error: PostgrestError | null }, what: string): T[] {
  if (result.error) throw new Error(`${what}을(를) 불러오지 못했어요: ${result.error.message}`)
  return (result.data ?? []) as T[]
}

// 게스트가 지금 보고 있는 자리 — 익명 세션 하나가 여러 그룹에 들어가 있어도 화면은 "그룹 하나"만 보여준다(conventions.md 게스트 세션 범위).
// 가장 최근에 참여/재입장한 자리를 기억해 두고, 없으면 가장 최근에 만들어진 자리를 쓴다.
const GUEST_MEMBER_KEY = 'nonanae:guest-member'

function readGuestHint(): string | null {
  try {
    return localStorage.getItem(GUEST_MEMBER_KEY)
  } catch {
    return null
  }
}

function writeGuestHint(memberId: string | null): void {
  try {
    if (memberId) localStorage.setItem(GUEST_MEMBER_KEY, memberId)
    else localStorage.removeItem(GUEST_MEMBER_KEY)
  } catch {
    // 저장 못 해도 동작에는 지장 없음(가장 최근 자리로 대체됨)
  }
}

/**
 * 내가 속한 그룹과 그 안의 멤버·지출·알림을 한 번에 읽는다. 어느 행이 보일지는 DB의 RLS가 정한다.
 * - 정식 회원: 내가 멤버인 모든 그룹
 * - 게스트(익명 세션): 지금 보고 있는 자리의 그룹 하나
 */
export function fetchSnapshot(): Promise<Snapshot> {
  return retryOnFutureJwt(readSnapshot)
}

/**
 * 방금 발급된 토큰(이메일 링크로 막 들어왔거나 방금 로그인한 직후)을 서버가 "미래에 발급된 토큰"이라며 거절하는 일이 있다.
 * 로그인 서버와 데이터 서버의 시계가 아주 조금 어긋나서 생기는 일시적인 오류라, 잠깐 기다렸다가 다시 시도하면 지나간다.
 * 이 오류를 그대로 던지면 첫 화면이 비어 버린 채 멈춘다(실제 서버에서 확인).
 */
const FUTURE_JWT_RETRIES = 4
const FUTURE_JWT_DELAY_MS = 700

async function retryOnFutureJwt<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (err) {
      const futureJwt = err instanceof Error && err.message.includes('JWT issued at future')
      if (!futureJwt || attempt >= FUTURE_JWT_RETRIES) throw err
      await new Promise((resolve) => setTimeout(resolve, FUTURE_JWT_DELAY_MS))
    }
  }
}

async function readSnapshot(): Promise<Snapshot> {
  const supabase = getSupabase()
  const empty: Snapshot = {
    session: { userId: null, viewAsMemberId: null },
    users: [],
    groups: [],
    notifications: [],
    joinRequests: [],
  }
  const { data: sessionData } = await supabase.auth.getSession()
  const authUser = sessionData.session?.user
  if (!authUser) return empty
  const isGuest = authUser.is_anonymous === true
  if (!isGuest) await dropAccountCopyIfPresent(authUser)

  // 서버 왕복을 한 번으로 끝내려고 모두 한꺼번에 요청한다. 프로필은 RLS가 "나 + 같은 그룹 멤버"만 돌려주므로
  // 멤버 목록을 먼저 받아 id로 거를 필요가 없다(아래에서 지금 보이는 그룹의 멤버로 한 번 더 거른다).
  const [
    groupsRes,
    membersRes,
    expensesRes,
    participantsRes,
    notificationsRes,
    joinRequests,
    profilesRes,
    myProfileRes,
    payeesRes,
  ] = await Promise.all([
    // 컬럼을 나열하지 않고 *로 읽는다 — 통화(currency) 컬럼을 추가하는 SQL이 아직 적용되지 않은 서버에서도 깨지지 않게
    supabase.from('groups').select('*'),
    supabase.from('members').select(MEMBER_COLUMNS).order('joined_at'),
    supabase.from('expenses').select(EXPENSE_COLUMNS).order('created_at'),
    supabase.from('expense_participants').select('expense_id, member_id, share_amount'),
    supabase
      .from('notifications')
      .select('id, group_id, member_id, type, title, created_at, read')
      .order('created_at', { ascending: false }),
    listJoinRequests(),
    supabase.from('profiles').select(PUBLIC_PROFILE_COLUMNS),
    isGuest ? Promise.resolve({ data: null, error: null }) : supabase.rpc('get_my_profile').maybeSingle<MyProfileRow>(),
    supabase.rpc('get_payee_accounts'),
  ])
  const allGroups = rowsOrThrow<GroupRow>(groupsRes, '그룹')
  const allMembers = rowsOrThrow<MemberRow>(membersRes, '멤버')
  const allExpenses = rowsOrThrow<ExpenseRow>(expensesRes, '지출')
  const allParticipants = rowsOrThrow<ParticipantRow>(participantsRes, '지출 참여자')
  const allNotifications = rowsOrThrow<NotificationRow>(notificationsRes, '알림')

  let userId: string | null = null
  let viewAsMemberId: string | null = null
  let visibleGroupIds = new Set(allGroups.map((g) => g.id))

  if (isGuest) {
    const mine = allMembers.filter((m) => m.guest_uid === authUser.id)
    const hint = readGuestHint()
    const current =
      mine.find((m) => m.id === hint) ?? [...mine].sort((a, b) => (a.joined_at < b.joined_at ? 1 : -1))[0]
    viewAsMemberId = current?.id ?? null
    visibleGroupIds = new Set(current ? [current.group_id] : [])
  } else {
    userId = authUser.id
  }

  // 멤버가 가리키는 정식 회원들의 프로필. 내 프로필이 없으면(탈퇴 직후 등) 로그아웃 상태로 본다.
  // 이름은 같은 그룹 멤버끼리 읽을 수 있지만, 계좌번호는 내 것(get_my_profile)과
  // "돈을 받을 수 있는 사람"의 것(get_payee_accounts)만 받는다 — 나머지 회원의 계좌는 서버가 내려주지 않는다.
  const members = allMembers.filter((m) => visibleGroupIds.has(m.group_id))
  const profileIds = new Set(members.flatMap((m) => (m.user_id ? [m.user_id] : [])))
  if (userId) profileIds.add(userId)
  const profiles = rowsOrThrow<PublicProfileRow>(profilesRes, '프로필').filter((p) => profileIds.has(p.id))
  if (myProfileRes.error) throw new Error(`프로필을 불러오지 못했어요: ${myProfileRes.error.message}`)
  const payees = rowsOrThrow<PayeeAccountRow>(payeesRes, '받을 사람 계좌')
  // 로그인은 됐는데 프로필이 없다: 가입 확인만 마치고 이름·계좌를 아직 등록하지 않았거나(또는 탈퇴 직후). 화면이 계좌 등록으로 보낸다.
  if (userId && !profiles.some((p) => p.id === userId)) {
    return { ...empty, session: { userId: null, viewAsMemberId: null, needsProfile: true } }
  }

  const payeeAccounts = new Map(payees.map((r) => [r.user_id, { bank: r.bank, account: r.account }]))
  const myProfile = myProfileRes.data
  // 다른 사람의 이메일은 화면에서 쓰지 않고 읽을 수도 없으므로 비워 둔다
  const users = profiles.map((p) =>
    p.id === userId
      ? toUser(p, accountOf(authUser), myProfile ? { bank: myProfile.bank, account: myProfile.account } : null)
      : toUser(p, { email: '', emailVerified: false }, payeeAccounts.get(p.id) ?? null),
  )

  const groups: GroupDetail[] = allGroups
    .filter((g) => visibleGroupIds.has(g.id))
    .map((g) => ({
      ...toGroup(g),
      members: members.filter((m) => m.group_id === g.id).map(toMember),
      expenses: allExpenses
        .filter((e) => e.group_id === g.id)
        .map(
          (e): ExpenseWithParticipants => ({
            ...toExpense(e),
            participants: allParticipants.filter((p) => p.expense_id === e.id).map(toParticipant),
          }),
        ),
    }))

  return {
    session: { userId, viewAsMemberId },
    users,
    groups,
    notifications: allNotifications.filter((n) => visibleGroupIds.has(n.group_id)).map(toNotification),
    joinRequests,
  }
}

/**
 * 로그인만 한다. 프로필(이름·계좌)은 따로 읽지 않는다 — 로그인 뒤 화면이 바로 부르는 fetchSnapshot이 함께 읽고,
 * 등록을 마치지 않은 계정이면 needsProfile로 알려 준다. 서버 왕복을 한 번 줄이려고 여기서는 다시 읽지 않는다.
 */
export async function signIn(email: string, password: string): Promise<void> {
  const supabase = getSupabase()
  const captchaToken = await getCaptchaToken()
  const { error } = await supabase.auth.signInWithPassword({
    email: email.trim(),
    password,
    options: captchaOptions(captchaToken),
  })
  if (error) throw new Error(authErrorMessage(error))
}

/**
 * 회원가입 1단계의 이메일 중복 확인. 이메일을 확인하고 이름·계좌를 입력하기 전에 알려주려고 쓴다.
 * DB 함수(20261010000000_email_registered_check.sql)가 아직 적용되지 않았거나 실패하면 false로 넘긴다 —
 * 그래도 가입 제출(signUp) 때 한 번 더 걸러지므로 가입이 막히지는 않는다.
 */
export async function isEmailRegistered(email: string): Promise<boolean> {
  const { data, error } = await getSupabase().rpc('is_email_registered', { p_email: email.trim() })
  if (error) {
    console.warn('[supabase] 이메일 중복 확인을 건너뜀', error.code)
    return false
  }
  return data === true
}

export const SIGNUP_RATE_LIMIT_MESSAGE =
  '이미 가입했거나 가입 확인 메일을 보낸 이메일일 수 있어요. 메일함을 확인하거나 로그인해주세요.'

/**
 * 확인 메일의 링크가 돌아올 곳. 항상 계좌 등록 화면이다 — 가입은 "이메일 확인 → 이름·계좌 등록" 순서라서
 * 링크로 로그인되면 이어서 이름과 계좌를 받는다. 초대 링크로 가입한 게스트는 마친 뒤 돌아갈 곳(`next`)을 주소에 실어 보낸다.
 * (메일을 다른 브라우저에서 열어도 이 기기의 저장값 없이 이어지도록 주소에 담는다. 대시보드 Redirect URLs에 등록된 주소여야 한다.)
 */
function signupConfirmRedirect(redirectPath?: string): string {
  const base = `${window.location.origin}${paths.signupAccount}`
  return redirectPath ? `${base}?next=${encodeURIComponent(redirectPath)}` : base
}

/**
 * 회원가입 1단계 제출. 이메일·비밀번호로 계정만 만들고, 이름·계좌는 이메일 확인 뒤 `completeProfile`로 받는다.
 * - 이메일 확인이 켜져 있으면(운영) 세션이 없어 SignUpConfirmationRequired로 던진다 — 화면은 "메일을 확인하세요"를 보여준다.
 * - 꺼져 있으면 바로 로그인 상태가 되어 그대로 돌아온다(화면이 계좌 등록으로 이어간다).
 */
export async function signUp(input: SignUpInput): Promise<void> {
  const supabase = getSupabase()
  const captchaToken = await getCaptchaToken()
  const { data, error } = await supabase.auth.signUp({
    email: input.email.trim(),
    password: input.password,
    options: {
      emailRedirectTo: signupConfirmRedirect(input.redirectPath),
      // 가입 화면은 필수 동의를 모두 해야 제출된다. 가입 트리거가 이 값으로 동의 기록(user_consents)을 남긴다
      data: { consent: { terms: TERMS_VERSION, privacy: PRIVACY_VERSION, age14: true } },
      ...captchaOptions(captchaToken),
    },
  })
  if (error) {
    // 가입 확인을 아직 안 한 이메일로 다시 가입하면 Supabase가 확인 메일을 또 보내려다 발송 한도에 걸린다.
    // 가입 화면에서 "요청이 너무 많아요"만 보이면 이유를 알 수 없으므로, 이미 가입 요청된 이메일일 수 있다고 안내한다.
    if (error.code === 'over_email_send_rate_limit' || error.code === 'over_request_rate_limit') {
      throw new Error(SIGNUP_RATE_LIMIT_MESSAGE)
    }
    throw new Error(authErrorMessage(error))
  }
  // 이메일 확인이 켜져 있으면 이미 가입된 이메일도 에러 없이 돌아오는데, 그땐 identities가 비어 있다
  if (data.user?.identities?.length === 0) throw new Error('이미 가입된 이메일이에요. 로그인해주세요.')
  // 세션이 없다 = Supabase에서 "이메일 확인"이 켜져 있어 확인 메일을 눌러야 로그인됨
  if (!data.session) throw new SignUpConfirmationRequired()
}

/** 확인 메일을 못 받았을 때 다시 보낸다. 가입 요청과 같은 한도·봇 확인을 따른다. */
export async function resendSignupEmail(email: string, redirectPath?: string): Promise<void> {
  const captchaToken = await getCaptchaToken()
  const { error } = await getSupabase().auth.resend({
    type: 'signup',
    email: email.trim(),
    options: { emailRedirectTo: signupConfirmRedirect(redirectPath), ...captchaOptions(captchaToken) },
  })
  if (!error) return
  if (error.code === 'over_email_send_rate_limit' || error.code === 'over_request_rate_limit') {
    throw new Error('요청이 너무 많아요. 잠시 후 다시 시도해주세요.')
  }
  throw new Error(authErrorMessage(error))
}

/**
 * 이메일 확인 뒤 이름·은행·계좌(프로필)를 처음 등록한다. DB 함수 complete_profile이 본인 프로필을 한 번만 만든다.
 * 이미 있으면(두 번 눌렀거나 다른 탭에서 마친 경우) 에러로 보지 않고 그 프로필을 돌려준다.
 */
export async function completeProfile(input: ProfileInput): Promise<User> {
  const name = input.name.trim()
  const account = input.account.trim()
  if (!name || !input.bank || !account) throw new Error('이름, 은행, 계좌번호를 모두 입력해주세요')
  assertNameLength(name)
  await requireAuthUserId()

  const { error } = await getSupabase().rpc('complete_profile', { p_name: name, p_bank: input.bank, p_account: account })
  if (error && !/profile already exists/.test(error.message)) throw new Error(rpcErrorMessage(error))

  const user = await loadSessionUser()
  if (!user) throw new Error('프로필을 만들지 못했어요')
  return user
}


/**
 * 가입 요청에 실어 보낸 은행·계좌번호의 사본을 로그인 정보(메타데이터)와 토큰에서 지운다.
 * 계좌번호는 profiles에만 두면 되는데, 사본이 남으면 프로필에서 계좌를 고쳐도 옛 번호가 계속 남고 토큰에도 실려 다닌다.
 * DB 가입 트리거도 지우지만 로그인 서버가 가입 직후 사용자 정보를 다시 저장하면서 되돌려 버리므로(실제 서버에서 확인),
 * 가입이 끝난 뒤 여기서 한 번 더 지운다. 값을 null로 보내면 그 키가 지워진다.
 * 못 지워도 가입 자체는 성공이므로 에러로 던지지 않는다(콘솔에만 남김 — 값은 찍지 않음).
 */
// 이미 정리를 시도한 계정 (실패해도 스냅샷을 읽을 때마다 되풀이하지 않는다)
const accountCopyCleanupTried = new Set<string>()

/**
 * 이메일 확인을 켜 두면 가입 요청이 세션 없이 끝나서(signUp이 dropAccountFromLoginInfo까지 못 간다) 계좌 사본이 메타데이터에
 * 남은 채 확인 링크로 처음 로그인된다. 세션을 읽을 때 사본이 보이면 그 자리에서 지운다. 평소(사본 없음)에는 아무것도 안 한다.
 */
async function dropAccountCopyIfPresent(authUser: AuthUser): Promise<void> {
  const meta = authUser.user_metadata ?? {}
  if (accountCopyCleanupTried.has(authUser.id) || (meta.bank == null && meta.account == null)) return
  accountCopyCleanupTried.add(authUser.id)
  await dropAccountFromLoginInfo()
}

async function dropAccountFromLoginInfo(): Promise<void> {
  const supabase = getSupabase()
  const { error } = await supabase.auth.updateUser({ data: { bank: null, account: null } })
  if (error) {
    console.error('[supabase] 로그인 정보에서 계좌 사본을 지우지 못했어요', error.code ?? error.message)
    return
  }
  // 이미 발급된 토큰에는 옛 메타데이터가 실려 있으니 새로 받는다
  const refreshed = await supabase.auth.refreshSession()
  if (refreshed.error) console.error('[supabase] 세션을 새로 받지 못했어요', refreshed.error.code ?? refreshed.error.message)
}

export async function signOut(): Promise<void> {
  writeGuestHint(null)
  const { error } = await getSupabase().auth.signOut()
  if (error) throw new Error(authErrorMessage(error))
}

export async function updateProfile(input: ProfileInput): Promise<User> {
  const name = input.name.trim()
  const account = input.account.trim()
  if (!name || !input.bank || !account) throw new Error('이름, 은행, 계좌번호를 모두 입력해주세요')
  assertNameLength(name)

  const userId = await requireAuthUserId()
  const { error } = await getSupabase()
    .from('profiles')
    .update({ name, bank: input.bank, account })
    .eq('id', userId)
  if (isNameLengthViolation(error)) throw new Error(NAME_TOO_LONG_MESSAGE)
  if (error) throw new Error(`저장하지 못했어요: ${error.message}`)

  const user = await loadSessionUser()
  if (!user) throw new Error('프로필을 찾지 못했어요')
  return user
}

/** 03의 "그룹을 만들고 정산을 시작해요" 안내를 본 것으로 표시(유저당 1회) */
export async function markGroupCreateCoachSeen(): Promise<void> {
  const userId = await requireAuthUserId()
  const { error } = await getSupabase()
    .from('profiles')
    .update({ seen_group_create_coach: true })
    .eq('id', userId)
  if (error) throw new Error(`저장하지 못했어요: ${error.message}`)
}

// --- 05 그룹 생성 ---

/** DB 함수(RPC)가 raise한 영어 메시지를 화면 문구로 바꾼다. 모르는 메시지는 콘솔에만 남기고 일반 문구를 보여준다. */
function rpcErrorMessage(error: PostgrestError): string {
  const message = error.message
  if (isNameLengthViolation(error)) return NAME_TOO_LONG_MESSAGE
  if (message.includes('group name required')) return '그룹 이름을 입력해주세요'
  if (message.includes('guests cannot create groups')) return '로그인한 회원만 그룹을 만들 수 있어요'
  if (message.includes('invalid invite code')) return '존재하지 않는 그룹이에요'
  if (message.includes('member not available')) return '이미 가입된 멤버예요'
  if (message.includes('name required')) return '이름을 입력해주세요'
  if (message.includes('only guests can rename')) return '게스트만 이름을 수정할 수 있어요'
  if (message.includes('rename target not available')) return '본인 자리만 이름을 수정할 수 있어요'
  if (message.includes('guests cannot rotate invite codes')) return '로그인한 회원만 초대코드를 새로 만들 수 있어요'
  if (message.includes('only the owner can rotate')) return '방장만 초대코드를 새로 만들 수 있어요'
  if (message.includes('request not found')) return '이미 처리된 요청이에요'
  if (message.includes('only the owner can review join requests')) return '방장만 참여 요청을 처리할 수 있어요'
  if (message.includes('profile required')) return '이름·계좌 등록을 먼저 마쳐주세요'
  if (message.includes('not authenticated')) return '로그인이 필요해요'
  if (message.includes('guests cannot delete accounts')) return '로그인한 회원만 탈퇴할 수 있어요'
  console.error('[supabase rpc]', error)
  return '요청을 처리하지 못했어요. 잠시 후 다시 시도해주세요.'
}

/** 그룹 생성. 그룹과 "내가 방장인 멤버"는 DB 함수(create_group)가 한 번에 만든다. 정식 회원만 가능. */
export async function createGroup(name: string): Promise<Group> {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('그룹 이름을 입력해주세요')
  await requireAuthUserId()

  const supabase = getSupabase()
  const { data: groupId, error } = await supabase.rpc('create_group', { p_name: trimmed })
  if (error) throw new Error(rpcErrorMessage(error))

  const { data: row, error: readError } = await supabase
    .from('groups')
    .select('*')
    .eq('id', groupId)
    .single<GroupRow>()
  if (readError) throw new Error(`그룹을 불러오지 못했어요: ${readError.message}`)
  return toGroup(row)
}

/** 그룹 통화 바꾸기. 멤버만, 지출이 없을 때만 (DB 함수 set_group_currency가 확인) */
export async function setGroupCurrency(groupId: string, currency: Currency): Promise<void> {
  const { error } = await getSupabase().rpc('set_group_currency', { p_group_id: groupId, p_currency: currency })
  if (!error) return
  // 함수가 아직 서버에 없음(20261116100000_group_currency.sql 미적용)
  if (error.code === 'PGRST202') throw new Error('통화 선택은 서버 업데이트 뒤에 쓸 수 있어요')
  if (error.message.includes('group has expenses')) throw new Error(CURRENCY_LOCKED_MESSAGE)
  if (error.message.includes('not a group member')) throw new Error('그룹 멤버만 바꿀 수 있어요')
  throw new Error(rpcErrorMessage(error))
}

/**
 * 초대코드 재발급(12). 새 코드가 만들어지면 이전 코드와 그 코드로 만든 개인 초대 링크는 즉시 못 쓴다 —
 * 코드가 새어 나갔을 때 방장이 끊는 용도. 이미 참여한 멤버에게는 영향이 없다. 방장만 가능(서버가 확인).
 */
export async function rotateInviteCode(groupId: string): Promise<string> {
  await requireAuthUserId()
  const { data, error } = await getSupabase().rpc('rotate_invite_code', { p_group_id: groupId })
  if (error) throw new Error(rpcErrorMessage(error))
  inviteCodeByGroupId.delete(groupId)
  return data as string
}

// --- 06/07 초대코드로 참여 ---

/** lookup_group_by_code가 돌려주는 값 (참여 전이라 "나 고르기"에 필요한 최소 정보만 있다) */
interface LookupResult {
  id: string
  name: string
  members: { id: string; name: string | null; claimed: boolean }[]
}

// 07의 참여 함수들은 그룹 id만 받는데, DB의 join_group은 초대코드를 요구한다. 06에서 확인한 코드를 그룹별로 기억해 둔다.
// (새로고침하면 06부터 다시 시작하므로 메모리에만 둔다)
const inviteCodeByGroupId = new Map<string, string>()

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 로그인도 게스트 세션도 없으면 익명 로그인을 만든다. 초대코드 조회·참여는 로그인된 세션이 있어야 DB가 받아주기 때문에,
 * "로그인 없이 참여"는 이 익명 세션으로 처리한다.
 */
async function ensureSession(): Promise<AuthUser> {
  const supabase = getSupabase()
  const { data } = await supabase.auth.getSession()
  if (data.session) return data.session.user
  const captchaToken = await getCaptchaToken()
  const { data: created, error } = await supabase.auth.signInAnonymously({ options: captchaOptions(captchaToken) })
  if (error || !created.user) throw new Error(error ? authErrorMessage(error) : '참여를 시작하지 못했어요')
  return created.user
}

/** 내가 이 그룹의 멤버라면 그 멤버 id. (RLS 때문에 멤버가 아니면 행이 아예 안 보인다) */
async function findMyMemberId(groupId: string, authUserId: string): Promise<string | null> {
  const { data, error } = await getSupabase()
    .from('members')
    .select('id')
    .eq('group_id', groupId)
    .or(`user_id.eq.${authUserId},guest_uid.eq.${authUserId}`)
    .limit(1)
  if (error) throw new Error(`멤버를 확인하지 못했어요: ${error.message}`)
  return (data as { id: string }[] | null)?.[0]?.id ?? null
}

/**
 * request_join 호출 — 참여 요청을 남긴다(방장이 승인해야 멤버가 됨). 정식 회원/게스트에 따라 하는 일은 DB 함수가 나눈다.
 * 이미 이 그룹 멤버면 DB가 그 멤버 id를 돌려준다(재입장). 요청을 남겼으면 null.
 */
async function requestJoin(code: string, memberId: string | null, name: string | null): Promise<string | null> {
  const { data, error } = await getSupabase().rpc('request_join', {
    p_code: code,
    p_member_id: memberId,
    p_name: name,
  })
  if (error) throw new Error(rpcErrorMessage(error))
  return (data as string | null) ?? null
}

/** 게스트가 참여/재입장한 자리를 "지금 보는 자리"로 기억 (fetchSnapshot이 이 그룹만 보여준다) */
function rememberIfGuest(authUser: AuthUser, memberId: string): void {
  if (authUser.is_anonymous) writeGuestHint(memberId)
}

/** list_join_requests가 돌려주는 행 */
interface JoinRequestRow {
  id: string
  group_id: string
  group_name: string
  name: string
  member_id: string | null
  member_name: string | null
  is_guest: boolean
  mine: boolean
  created_at: string
  /** 20261017000000_join_request_status.sql 적용 전에는 없다 → pending으로 본다 */
  status?: 'pending' | 'rejected'
}

/**
 * 내가 보낸 참여 요청 + 내가 방장인 그룹에 들어온 요청. 승인 기능 SQL(20261011000100_join_approval.sql)이 아직
 * 적용되지 않았거나 실패하면 빈 목록으로 넘긴다 — 그룹·지출 화면까지 같이 멈추지 않게.
 */
async function listJoinRequests(): Promise<JoinRequest[]> {
  const { data, error } = await getSupabase().rpc('list_join_requests')
  if (error) {
    // 화면은 "요청 없음"으로 계속 쓰되, 원인은 콘솔에 남긴다 (그룹장 화면에서 요청이 안 보일 때 이걸 확인)
    console.error('[supabase] 참여 요청을 불러오지 못함', error.code, error.message)
    return []
  }
  return ((data as JoinRequestRow[] | null) ?? []).map((r) => ({
    id: r.id,
    groupId: r.group_id,
    groupName: r.group_name,
    name: r.name,
    memberId: r.member_id,
    memberName: r.member_name,
    isGuest: r.is_guest,
    mine: r.mine,
    status: r.status ?? 'pending',
    createdAt: r.created_at,
  }))
}

/** 이 그룹에 내가 보낸 요청 (대기 중이든 거절됐든) */
async function findMyJoinRequest(groupId: string): Promise<JoinRequest | undefined> {
  return (await listJoinRequests()).find((r) => r.mine && r.groupId === groupId)
}

/** 06: 코드 확인. 재입장이면 바로 들어가고, 이미 보낸 요청이 있으면 대기, 개인 초대 링크면 그 자리로 요청, 아니면 07로 넘긴다. */
export async function resolveInviteCode(raw: string): Promise<JoinResolution> {
  const parsed = parseInviteCode(raw)
  // 개인 초대 링크의 멤버 id는 uuid여야 한다. 아니면 공용 코드로 취급한다
  const targetMemberId = parsed.targetMemberId && UUID_PATTERN.test(parsed.targetMemberId) ? parsed.targetMemberId : null

  const authUser = await ensureSession()
  const { data, error } = await getSupabase().rpc('lookup_group_by_code', { p_code: parsed.code })
  if (error) throw new Error(rpcErrorMessage(error))
  if (!data) return { kind: 'not-found' }
  const group = data as LookupResult
  inviteCodeByGroupId.set(group.id, parsed.code)

  // 이미 이 그룹 멤버(재입장 — 방장이 승인한 뒤 처음 들어오는 경우 포함)
  const myMemberId = await findMyMemberId(group.id, authUser.id)
  if (myMemberId) {
    rememberIfGuest(authUser, myMemberId)
    return { kind: 'joined', groupId: group.id }
  }

  const request = await findMyJoinRequest(group.id)
  if (request?.status === 'pending') return { kind: 'requested', groupId: group.id, groupName: group.name }

  const start = joinStart(group, targetMemberId)
  return request ? { kind: 'rejected', groupId: group.id, groupName: group.name, retry: start } : start
}

/** 요청 전 화면: 개인 초대 링크(invite) 또는 공용 코드의 멤버 고르기(pick) */
function joinStart(group: LookupResult, targetMemberId: string | null): JoinStart {
  // 개인 초대 링크: 그 자리가 아직 비어 있을 때만 그 자리로 참여를 권한다. 이미 누가 차지했으면 공용 코드처럼 07로 넘김(06 예외처리)
  const target = targetMemberId ? group.members.find((m) => m.id === targetMemberId && !m.claimed) : undefined
  if (target) {
    return { kind: 'invite', groupId: group.id, groupName: group.name, memberId: target.id, memberName: target.name ?? '' }
  }

  return {
    kind: 'pick',
    groupId: group.id,
    groupName: group.name,
    candidates: group.members.map((m) => ({ id: m.id, name: m.name ?? '', hasAccount: m.claimed })),
  }
}

function requireInviteCode(groupId: string): string {
  const code = inviteCodeByGroupId.get(groupId)
  if (!code) throw new Error('초대코드를 다시 입력해주세요')
  return code
}

/**
 * 게스트가 참여할 때 이용약관·처리방침 동의를 남긴다(참여 화면의 안내 문구가 동의 고지다).
 * 기록 함수(record_consents)가 아직 서버에 없거나 실패해도 참여는 막지 않는다 — 콘솔에만 남긴다.
 */
async function recordGuestConsents(authUser: AuthUser): Promise<void> {
  if (!authUser.is_anonymous) return
  const { error } = await getSupabase().rpc('record_consents', { p_terms: TERMS_VERSION, p_privacy: PRIVACY_VERSION })
  if (error) console.warn('[supabase] 동의 기록을 건너뜀', error.code)
}

/** 07: 목록에서 "이게 나예요" → 그 자리로 참여 요청. */
export async function joinAsExistingMember(groupId: string, memberId: string): Promise<void> {
  const authUser = await ensureSession()
  await recordGuestConsents(authUser)
  const joinedId = await requestJoin(requireInviteCode(groupId), memberId, null)
  if (joinedId) rememberIfGuest(authUser, joinedId)
}

/** 07(로그인 안 함): 목록에 없으면 이름만으로 새로 참여 요청. 승인되면 계정 없는 멤버(게스트)가 만들어진다. */
export async function joinAsNewGuest(groupId: string, name: string): Promise<void> {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('이름을 입력해주세요')
  assertNameLength(trimmed)
  const authUser = await ensureSession()
  if (!authUser.is_anonymous) throw new Error('로그인한 상태에서는 이름만으로 참여할 수 없어요')
  await recordGuestConsents(authUser)

  const joinedId = await requestJoin(requireInviteCode(groupId), null, trimmed)
  if (joinedId) rememberIfGuest(authUser, joinedId)
}

/** 07(로그인 함): 목록에 없으면 내 계정으로 새 멤버 참여 요청 (이름은 계정 이름 그대로). */
export async function joinAsNewAccountMember(groupId: string): Promise<void> {
  await requireAuthUserId()
  await requestJoin(requireInviteCode(groupId), null, null)
}

/** 승인 대기 화면에서 주기적으로 확인: 승인돼 멤버가 됐는지, 아직 대기 중인지, 요청이 없어졌는지(거절·취소). */
export async function checkJoinRequest(groupId: string): Promise<JoinRequestStatus> {
  const { data } = await getSupabase().auth.getSession()
  const authUser = data.session?.user
  if (!authUser) return 'none'
  const myMemberId = await findMyMemberId(groupId, authUser.id)
  if (myMemberId) {
    rememberIfGuest(authUser, myMemberId)
    return 'joined'
  }
  return (await findMyJoinRequest(groupId))?.status ?? 'none'
}

/** 요청한 사람이 참여 요청을 취소 */
export async function cancelJoinRequest(groupId: string): Promise<void> {
  const { error } = await getSupabase().rpc('cancel_join_request', { p_group_id: groupId })
  if (error) throw new Error(rpcErrorMessage(error))
}

/** 방장 승인 → 이때 실제 멤버가 된다. 참여 알림도 DB 함수가 만든다. */
export async function approveJoinRequest(requestId: string): Promise<void> {
  await requireAuthUserId()
  const { error } = await getSupabase().rpc('approve_join_request', { p_request_id: requestId })
  if (error) {
    // 요청한 자리를 그 사이 다른 사람이 차지함 — 방장이 거절하고 다시 요청받아야 한다
    if (error.message.includes('member not available')) {
      throw new Error('그 자리는 이미 다른 사람이 차지했어요. 거절한 뒤 다시 요청해달라고 해주세요.')
    }
    throw new Error(rpcErrorMessage(error))
  }
}

/** 방장 거절 → 요청 삭제 */
export async function rejectJoinRequest(requestId: string): Promise<void> {
  await requireAuthUserId()
  const { error } = await getSupabase().rpc('reject_join_request', { p_request_id: requestId })
  if (error) throw new Error(rpcErrorMessage(error))
}

/**
 * 12: 게스트가 참여할 때 입력한 이름을 나중에 고침. DB 함수가 "지금 이 익명 세션이 차지한 자리"인지 확인하므로,
 * 다른 사람의 멤버 행은 memberId를 안다고 해도 바꿀 수 없다.
 */
export async function renameGuestMember(memberId: string, name: string): Promise<Member> {
  assertNameLength(name)
  const { error } = await getSupabase().rpc('rename_guest_member', { p_member_id: memberId, p_name: name })
  if (error) throw new Error(rpcErrorMessage(error))

  const { data: row, error: readError } = await getSupabase()
    .from('members')
    .select(MEMBER_COLUMNS)
    .eq('id', memberId)
    .single<MemberRow>()
  if (readError) throw new Error(`멤버를 불러오지 못했어요: ${readError.message}`)
  return toMember(row)
}

// --- 08~11 지출 · 12 멤버 추가 · 13 알림 ---

/** 조회·쓰기 실패(PostgREST 에러)를 화면 문구로 바꾼다. 모르는 에러는 콘솔에만 남긴다. */
/** 이름이 DB의 길이 제한(profiles_name_len, members_name_len, join_requests_name_len)에 걸렸는지 */
function isNameLengthViolation(error: PostgrestError | null): boolean {
  return error !== null && error.code === '23514' && error.message.includes('_name_len')
}

function dbErrorMessage(error: PostgrestError, foreignKeyMessage = '그룹 멤버가 아닌 사람이 포함돼 있어요'): string {
  if (isNameLengthViolation(error)) return NAME_TOO_LONG_MESSAGE
  if (error.code === '23503') return foreignKeyMessage // 존재하지 않는 그룹/멤버를 가리킴
  if (error.code === '42501') return '이 작업을 할 권한이 없어요' // RLS: 내 그룹이 아님
  console.error('[supabase db]', error)
  return '요청을 처리하지 못했어요. 잠시 후 다시 시도해주세요.'
}

/**
 * 지출 입력 검증(목업과 같은 규칙) + 결제자·참여자가 모두 이 그룹의 멤버인지 확인.
 * 여러 테이블에 나눠 쓰기 전에 미리 걸러서, 쓰다가 중간에 실패하는 경우를 줄인다.
 */
async function validateExpenseInput(input: ExpenseInput): Promise<void> {
  if (!Number.isInteger(input.amount) || input.amount <= 0) throw new Error('금액은 0보다 큰 정수여야 해요')
  if (!input.title.trim()) throw new Error('항목명을 입력해주세요')
  if (input.participants.length === 0) throw new Error('참여자는 최소 1명이어야 해요')
  const seen = new Set<string>()
  for (const p of input.participants) {
    if (seen.has(p.memberId)) throw new Error('같은 참여자가 두 번 들어갈 수 없어요')
    seen.add(p.memberId)
  }

  const { data, error } = await getSupabase().from('members').select('id').eq('group_id', input.groupId)
  if (error) throw new Error(dbErrorMessage(error))
  const memberIds = new Set(((data ?? []) as { id: string }[]).map((m) => m.id))
  // RLS 때문에 내가 속하지 않은(또는 없는) 그룹은 멤버가 하나도 안 보인다
  if (memberIds.size === 0) throw new Error('존재하지 않는 그룹이에요')
  for (const id of [input.paidBy, ...seen]) {
    if (!memberIds.has(id)) throw new Error('그룹 멤버가 아닌 사람이 포함돼 있어요')
  }
}

const expenseFields = (input: ExpenseInput) => ({
  paid_by: input.paidBy,
  title: input.title.trim(),
  amount: input.amount,
  category: input.category,
  receipt_image_url: input.receiptImageUrl,
  split_type: input.splitType,
  spent_at: input.spentAt,
})

/** expense_participants 행. group_id는 DB가 "같은 그룹의 멤버만" 가리키는지 검사하려고 요구한다(schema.md). */
const participantRows = (expenseId: string, input: ExpenseInput) =>
  input.participants.map((p) => ({
    expense_id: expenseId,
    member_id: p.memberId,
    group_id: input.groupId,
    share_amount: p.shareAmount,
  }))

const withParticipants = (row: ExpenseRow, input: ExpenseInput): ExpenseWithParticipants => ({
  ...toExpense(row),
  participants: input.participants.map((p) => ({ expenseId: row.id, memberId: p.memberId, shareAmount: p.shareAmount })),
})

/**
 * 지출 등록. 지출 → 참여자 순으로 쓰고, 참여자를 못 넣으면 지출도 되돌려 "참여자 없는 지출"이 남지 않게 한다.
 * 등록 알림은 앱이 만들지 않는다 — 지출이 들어오면 DB 트리거가 문구까지 직접 만든다(위조 방지, schema.md).
 */
export async function createExpense(input: ExpenseInput): Promise<ExpenseWithParticipants> {
  await validateExpenseInput(input)
  const supabase = getSupabase()

  const { data: row, error } = await supabase
    .from('expenses')
    .insert({ group_id: input.groupId, ...expenseFields(input) })
    .select(EXPENSE_COLUMNS)
    .single<ExpenseRow>()
  if (error) throw new Error(dbErrorMessage(error))

  const { error: participantsError } = await supabase.from('expense_participants').insert(participantRows(row.id, input))
  if (participantsError) {
    await supabase.from('expenses').delete().eq('id', row.id)
    throw new Error(dbErrorMessage(participantsError))
  }

  return withParticipants(row, input)
}

/**
 * 지출 수정. 수정은 알림을 만들지 않는다(13 알림1). 소속 그룹은 바꿀 수 없다.
 * 순서: 검증 → 지출 본문 → 참여자 추가·수정(upsert) → 빠진 참여자 삭제.
 * 중간에 실패하면 에러로 끝나 화면의 폼이 그대로 남으므로 다시 저장하면 이어서 맞춰진다.
 */
export async function updateExpense(expenseId: string, input: ExpenseInput): Promise<ExpenseWithParticipants> {
  const supabase = getSupabase()
  const { data: existing, error: findError } = await supabase
    .from('expenses')
    .select('id, group_id')
    .eq('id', expenseId)
    .maybeSingle<{ id: string; group_id: string }>()
  if (findError) throw new Error(dbErrorMessage(findError))
  if (!existing) throw new Error('존재하지 않는 지출이에요')
  if (existing.group_id !== input.groupId) throw new Error('지출의 그룹은 바꿀 수 없어요')
  await validateExpenseInput(input)

  const { data: row, error } = await supabase
    .from('expenses')
    .update(expenseFields(input))
    .eq('id', expenseId)
    .select(EXPENSE_COLUMNS)
    .single<ExpenseRow>()
  if (error) throw new Error(dbErrorMessage(error))

  const { error: upsertError } = await supabase
    .from('expense_participants')
    .upsert(participantRows(expenseId, input), { onConflict: 'expense_id,member_id' })
  if (upsertError) throw new Error(dbErrorMessage(upsertError))

  // 위 검증을 통과한 id는 DB에서 읽은 멤버 uuid뿐이라 필터 문자열에 그대로 넣어도 안전하다
  const kept = input.participants.map((p) => p.memberId).join(',')
  const { error: deleteError } = await supabase
    .from('expense_participants')
    .delete()
    .eq('expense_id', expenseId)
    .not('member_id', 'in', `(${kept})`)
  if (deleteError) throw new Error(dbErrorMessage(deleteError))

  return withParticipants(row, input)
}

/** 지출 삭제. 참여자 행은 DB가 함께 지우고, 이미 만들어진 알림은 그대로 둔다(13 §5). */
export async function deleteExpense(expenseId: string): Promise<void> {
  const { data, error } = await getSupabase().from('expenses').delete().eq('id', expenseId).select('id')
  if (error) throw new Error(dbErrorMessage(error))
  // RLS 때문에 내 그룹의 지출이 아니면 "0건 삭제"로 끝나므로 없는 지출로 본다
  if (!data || data.length === 0) throw new Error('존재하지 않는 지출이에요')
}

/**
 * 영수증·결제 내역 사진 인식 (Edge Function scan-receipt). 사진은 인식에만 쓰고 함수는 저장하지 않는다.
 * 함수가 돌려준 안내 문구(하루 횟수 초과 등)가 있으면 그대로 보여준다.
 */
export async function scanReceipt(groupId: string, image: string, today: string): Promise<ReceiptScan> {
  const { data, error } = await getSupabase().functions.invoke<ReceiptScan>('scan-receipt', {
    body: { groupId, image, today },
  })
  if (error || !data) {
    const context = (error as { context?: unknown } | null)?.context
    const body = context instanceof Response ? await context.json().catch(() => null) : null
    const message = typeof body?.error === 'string' ? body.error : null
    console.warn('[supabase] 영수증 인식 실패', error?.message)
    throw new Error(message ?? RECEIPT_SCAN_FAILED)
  }
  return data
}

/** 앱 미가입 친구를 이름만으로 추가(12). userId는 null이고 알림은 만들지 않는다(13 알림2). */
export async function addPendingMember(groupId: string, name: string): Promise<Member> {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('이름을 입력해주세요')
  assertNameLength(trimmed)
  const { data, error } = await getSupabase()
    .from('members')
    .insert({ group_id: groupId, name: trimmed })
    .select(MEMBER_COLUMNS)
    .single<MemberRow>()
  if (error) throw new Error(dbErrorMessage(error, '존재하지 않는 그룹이에요'))
  return toMember(data)
}

export async function markNotificationRead(notificationId: string): Promise<void> {
  const { error } = await getSupabase().from('notifications').update({ read: true }).eq('id', notificationId)
  if (error) throw new Error(dbErrorMessage(error))
}

// --- 04 회원 탈퇴 · 14 비밀번호 재설정 ---

/**
 * 회원 탈퇴. 계정 삭제는 DB 함수(delete_my_account)가 한다 — 이름은 멤버 자리에 남고 지출 기록은 유지된다(schema.md "삭제 시 동작").
 * 서버에서 계정이 사라졌으므로 로그아웃 요청 없이 이 기기의 로그인 정보만 지운다.
 */
export async function deleteAccount(): Promise<void> {
  await requireAuthUserId()
  const supabase = getSupabase()
  const { error } = await supabase.rpc('delete_my_account')
  if (error) throw new Error(rpcErrorMessage(error))
  writeGuestHint(null)
  await supabase.auth.signOut({ scope: 'local' })
}

const RESET_LINK_EXPIRED = '링크가 만료되었거나 이미 사용됐어요. 재설정 링크를 다시 받아주세요.'

/**
 * 재설정 링크 메일 요청. 가입된 이메일이든 아니든 똑같이 끝난다(14 예외처리: 계정 존재 여부 노출 방지) —
 * 그래서 서버 에러도 삼키고 콘솔에만 남긴다. 요청이 너무 잦다는 안내와 봇 확인 실패 안내만 보여준다(계정 존재 여부와 무관).
 * 메일 속 링크는 이 앱의 `/password-reset`으로 돌아온다(Supabase 대시보드 URL Configuration에 등록되어 있어야 함).
 */
export async function requestPasswordReset(email: string): Promise<void> {
  const captchaToken = await getCaptchaToken()
  const { error } = await getSupabase().auth.resetPasswordForEmail(email.trim(), {
    redirectTo: `${window.location.origin}${paths.passwordReset}`,
    ...captchaOptions(captchaToken),
  })
  if (!error) return
  if (error.code === 'over_email_send_rate_limit' || error.code === 'over_request_rate_limit' || error.code === 'captcha_failed') {
    throw new Error(authErrorMessage(error))
  }
  console.error('[supabase] 비밀번호 재설정 메일 요청 실패', error)
}

/** 재설정 링크로 들어왔고, 그 링크가 로그인 가능한 세션으로 바뀌었는지(=만료·사용 전인지). token 값은 쓰지 않는다. */
export async function isPasswordResetTokenValid(): Promise<boolean> {
  if (!openedFromRecoveryLink) return false
  const { data } = await getSupabase().auth.getSession()
  const user = data.session?.user
  return !!user && !user.is_anonymous
}

/** 새 비밀번호 저장. 끝나면 재설정용 세션을 정리해서, 새 비밀번호로 다시 로그인하게 한다. */
/**
 * 04: 로그인한 회원의 비밀번호 변경. 현재 비밀번호로 한 번 더 로그인해 본인인지 확인한 뒤 바꾼다
 * (잠금이 풀린 폰을 남이 집어 들어도 바꾸지 못하게). 로그인 상태는 그대로 유지된다.
 */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  if (!newPassword) throw new Error('새 비밀번호를 입력해주세요')
  await requireAuthUserId()
  const supabase = getSupabase()
  const { data } = await supabase.auth.getSession()
  const email = data.session?.user.email
  if (!email) throw new Error('로그인이 필요해요')

  const captchaToken = await getCaptchaToken()
  const { error: checkError } = await supabase.auth.signInWithPassword({
    email,
    password: currentPassword,
    options: captchaOptions(captchaToken),
  })
  if (checkError) {
    throw new Error(checkError.code === 'invalid_credentials' ? CURRENT_PASSWORD_MISMATCH : authErrorMessage(checkError))
  }
  const { error } = await supabase.auth.updateUser({ password: newPassword })
  if (error) throw new Error(authErrorMessage(error))
}

export async function resetPassword(newPassword: string): Promise<void> {
  if (!newPassword) throw new Error('새 비밀번호를 입력해주세요')
  if (!(await isPasswordResetTokenValid())) throw new Error(RESET_LINK_EXPIRED)
  const supabase = getSupabase()
  const { error } = await supabase.auth.updateUser({ password: newPassword })
  if (error) throw new Error(authErrorMessage(error))
  await supabase.auth.signOut()
}
