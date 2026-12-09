// @vitest-environment jsdom
// 01~07, 14 화면 테스트: 실제 라우트 정의(routes)를 메모리 라우터에 올려서, 화면 이동과 로그인 가드까지 함께 확인한다.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  approveJoinRequest,
  completeProfile,
  createGroup,
  fetchSnapshot,
  joinAsExistingMember,
  joinAsNewAccountMember,
  joinAsNewGuest,
  requestPasswordReset,
  resetMockData,
  resolveInviteCode,
  signIn,
  signOut,
  signUp,
} from '../api'
import { SignUpConfirmationRequired } from '../api/errors'
import ToastHost from '../components/common/Toast'
import { routes } from '../routes/router'
import { useAppStore } from '../store/appStore'
import { useAuthFlowStore } from '../store/authFlowStore'
import { useToastStore } from '../store/toastStore'

/** 목업을 시드로 되돌리고 스토어를 다시 불러옴. loggedIn=false면 로그아웃 상태로 시작. */
async function boot({ loggedIn }: { loggedIn: boolean }) {
  await resetMockData()
  if (!loggedIn) await signOut()
  useAppStore.setState({ status: 'idle' })
  await useAppStore.getState().init()
}

function renderApp(url: string) {
  const router = createMemoryRouter(routes, { initialEntries: [url] })
  render(
    <>
      <RouterProvider router={router} />
      <ToastHost />
    </>,
  )
  return router
}

const click = (name: string | RegExp) => userEvent.click(screen.getByRole('button', { name }))
const fill = (label: string, value: string) => userEvent.type(screen.getByLabelText(label), value)
const pathOf = (router: ReturnType<typeof renderApp>) => router.state.location.pathname
const urlOf = (router: ReturnType<typeof renderApp>) => router.state.location.pathname + router.state.location.search

/** 새로고침: 화면을 내리고 지금 주소로 앱을 다시 띄운다 */
function reload(router: ReturnType<typeof renderApp>) {
  const url = urlOf(router)
  cleanup()
  return renderApp(url)
}
const state = () => useAppStore.getState()

/**
 * 방장데모(TEST42 '초대코드 테스트방'의 방장)로 로그인해 들어온 참여 요청을 모두 승인한다.
 * 목업은 세션이 하나뿐이라 승인한 뒤에는 요청한 사람의 세션으로 되돌려야 한다(as).
 */
async function approveAsOwner42(as: { email: string; password: string } | 'guest') {
  await signIn('owner.demo@example.com', 'owner1234')
  for (const r of (await fetchSnapshot()).joinRequests.filter((x) => !x.mine)) await approveJoinRequest(r.id)
  if (as === 'guest') await signOut()
  else await signIn(as.email, as.password)
}
const testAccount = { email: 'a@naver.com', password: 'aaaaaaaa' }

/** 로그인 없이 김민지 자리로 TEST42에 참여 요청 → 방장 승인까지 마친 게스트(이 브라우저)로 시작 */
async function bootApprovedGuest() {
  await boot({ loggedIn: false })
  await resolveInviteCode('TEST42-m_minji')
  await joinAsExistingMember('g_test42', 'm_minji')
  await approveAsOwner42('guest')
  useAppStore.setState({ status: 'idle' })
  await useAppStore.getState().init()
}

/** 목업은 메일을 못 보내서 개발 중엔 콘솔에 링크를 찍는다 — 거기서 토큰을 꺼냄 */
async function requestResetToken(email: string): Promise<string> {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {})
  await requestPasswordReset(email)
  return String(info.mock.calls[0][0]).match(/token=([\w-]+)/)![1]
}

beforeEach(async () => {
  // 첫 진입 가이드는 아래 '첫 진입 가이드' 묶음에서만 따로 확인한다
  localStorage.setItem('nonanae.onboardingSeen', '1')
  useToastStore.setState({ message: null })
  useAuthFlowStore.getState().reset()
  await boot({ loggedIn: true })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('01 인트로: 첫 진입 가이드', () => {
  it('처음 들어오면 카드 가이드가 뜨고, 다음으로 끝까지 넘긴 뒤 시작하기를 누르면 닫히고 다시 뜨지 않는다', async () => {
    localStorage.removeItem('nonanae.onboardingSeen')
    await boot({ loggedIn: false })
    const router = renderApp('/welcome')
    const dialog = await screen.findByRole('dialog', { name: '노나내 사용 가이드' })
    expect(dialog).toBeTruthy()
    expect(screen.getByText('1 / 7')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '이전' })).toBeNull()
    for (let i = 2; i <= 7; i++) {
      await click('다음')
      expect(screen.getByText(`${i} / 7`)).toBeTruthy()
    }
    expect(screen.queryByRole('button', { name: '다음' })).toBeNull()
    await click('이전')
    expect(screen.getByText('6 / 7')).toBeTruthy()
    await click('다음')
    await click('시작하기')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(localStorage.getItem('nonanae.onboardingSeen')).toBe('1')

    reload(router)
    expect(await screen.findByRole('button', { name: '로그인' })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('건너뛰기로 닫을 수 있고, "소개 보기"로 다시 열 수 있다', async () => {
    localStorage.removeItem('nonanae.onboardingSeen')
    await boot({ loggedIn: false })
    renderApp('/welcome')
    await screen.findByRole('dialog')
    await click('건너뛰기')
    expect(screen.queryByRole('dialog')).toBeNull()
    await click(/소개 보기/)
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText('1 / 7')).toBeTruthy()
  })
})

describe('01 인트로 / 로그인', () => {
  it('로그아웃 상태로 앱을 열면 인트로가 뜬다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/')
    expect(await screen.findByAltText('노나내')).toBeTruthy()
    expect(pathOf(router)).toBe('/welcome')
    for (const name of ['로그인', '회원가입', '초대코드로 가입하기']) {
      expect(screen.getByRole('button', { name })).toBeTruthy()
    }
  })

  it('로그인이 필요한 화면(그룹 목록/프로필/그룹 생성)은 로그아웃 상태면 인트로로 보낸다', async () => {
    await boot({ loggedIn: false })
    for (const url of ['/groups', '/profile', '/groups/new']) {
      const router = renderApp(url)
      expect(await screen.findByAltText('노나내')).toBeTruthy()
      expect(pathOf(router)).toBe('/welcome')
      cleanup()
    }
  })

  it('/login으로 바로 들어오면 인트로 없이 로그인 폼이 뜬다. 뒤로가기는 인트로로 간다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/login')
    expect(await screen.findByLabelText('비밀번호')).toBeTruthy()
    expect(screen.queryByText(/가장 간단하게 나눠 정산해요/)).toBeNull()
    await click('뒤로가기')
    expect(await screen.findByText(/가장 간단하게 나눠 정산해요/)).toBeTruthy()
    expect(pathOf(router)).toBe('/welcome')
  })

  it('인트로의 "로그인"은 /login으로 이동한다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/welcome')
    await click('로그인')
    expect(pathOf(router)).toBe('/login')
  })

  it('테스트 계정으로 로그인하면 그룹 목록으로 간다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/welcome')
    await click('로그인')
    await fill('이메일', 'a@naver.com')
    await fill('비밀번호', 'aaaaaaaa')
    await click('로그인')
    expect(await screen.findByText('테스트님의 그룹')).toBeTruthy()
    expect(pathOf(router)).toBe('/groups')
  })

  it('이메일에 @가 없거나 비밀번호가 비어 있으면 로그인 버튼이 비활성이다', async () => {
    await boot({ loggedIn: false })
    renderApp('/welcome')
    await click('로그인')
    const submit = screen.getByRole('button', { name: '로그인' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    await fill('이메일', 'not-an-email')
    await fill('비밀번호', 'x')
    expect(submit.disabled).toBe(true)
    await userEvent.type(screen.getByLabelText('이메일'), '@x.com')
    expect(submit.disabled).toBe(false)
  })

  it('비밀번호가 틀리면 에러를 보여주고 화면에 머문다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/welcome')
    await click('로그인')
    await fill('이메일', 'a@naver.com')
    await fill('비밀번호', 'wrong-password')
    await click('로그인')
    expect((await screen.findByRole('alert')).textContent).toBe('이메일 또는 비밀번호가 일치하지 않아요.')
    expect(pathOf(router)).toBe('/login')
  })

  it('"초대코드로 가입하기"는 초대코드 입력 화면으로, "비밀번호를 잊으셨나요?"는 재설정 화면으로 간다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/welcome')
    await click('초대코드로 가입하기')
    expect(pathOf(router)).toBe('/join')
    cleanup()

    const router2 = renderApp('/welcome')
    await click('로그인')
    await userEvent.click(screen.getByRole('link', { name: '비밀번호를 잊으셨나요?' }))
    expect(pathOf(router2)).toBe('/password-reset')
  })
})

describe('01·02 회원가입 (2단계)', () => {
  async function goToSignup() {
    await boot({ loggedIn: false })
    const router = renderApp('/welcome')
    await click('회원가입')
    return router
  }

  async function fillStep1(email = 'new@example.com', password = 'pw-12345') {
    await fill('이메일', email)
    await fill('비밀번호', password)
    await fill('비밀번호 확인', password)
  }

  /** 가입 1단계 입력 + 전체 동의 + "다음" */
  async function submitStep1(email = 'new@example.com', password = 'pw-12345') {
    await fillStep1(email, password)
    await userEvent.click(screen.getByLabelText('전체 동의'))
    await click('다음')
  }

  it('1단계(이메일·비밀번호) → 이름·계좌 등록을 마치면 정식 회원이 되어 그룹 목록에 들어간다. 첫 그룹 안내가 뜬다', async () => {
    const router = await goToSignup()
    expect(pathOf(router)).toBe('/signup')
    await submitStep1()
    // 목업은 이메일 확인이 없어 바로 계좌 등록으로 넘어간다 (실서버는 확인 메일 링크를 눌러 들어온 뒤 같은 화면)
    await waitFor(() => expect(pathOf(router)).toBe('/signup/account'))

    expect(await screen.findByText(/이름과 계좌 정보를 등록해주세요/)).toBeTruthy()
    await fill('이름', '신규')
    await userEvent.selectOptions(screen.getByLabelText('은행'), '토스뱅크')
    await fill('계좌번호', '1000-1234-5678')
    await click('가입 완료')

    expect(await screen.findByText('신규님의 그룹')).toBeTruthy()
    expect(pathOf(router)).toBe('/groups')
    expect(screen.getByText('그룹을 만들고 정산을 시작해요')).toBeTruthy()
    expect(state().usersById[state().currentUserId!]).toMatchObject({ email: 'new@example.com', bank: '토스뱅크' })
    // 가입을 마치면 1단계 입력값(비밀번호 포함)은 메모리에서 비워진다
    expect(useAuthFlowStore.getState().draft).toEqual({ email: '', password: '', passwordConfirm: '' })
  })

  it('로그인하지 않은 채 /signup/account로 바로 들어오면 1단계로 되돌린다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/signup/account')
    expect(await screen.findByLabelText('비밀번호 확인')).toBeTruthy()
    expect(pathOf(router)).toBe('/signup')
  })

  it('이미 이름·계좌까지 등록한 회원이 /signup/account로 들어오면 그룹 목록으로 보낸다', async () => {
    const router = renderApp('/signup/account')
    expect(await screen.findByText('테스트님의 그룹')).toBeTruthy()
    expect(pathOf(router)).toBe('/groups')
  })

  it('1단계 뒤로가기는 인트로로, "이미 계정이 있으신가요? 로그인"은 로그인 화면으로 간다', async () => {
    const router = await goToSignup()
    await click('로그인')
    expect(pathOf(router)).toBe('/login')
    cleanup()

    const router2 = await goToSignup()
    await click('뒤로가기')
    expect(pathOf(router2)).toBe('/welcome')
  })

  it('비밀번호 확인이 다르면 안내 문구가 뜨고 "다음"이 비활성이다', async () => {
    await goToSignup()
    await fill('이메일', 'new@example.com')
    await fill('비밀번호', 'pw-12345')
    await fill('비밀번호 확인', 'pw-99999')
    expect(screen.getByText('비밀번호가 일치하지 않아요.')).toBeTruthy()
    expect((screen.getByRole('button', { name: '다음' }) as HTMLButtonElement).disabled).toBe(true)

    await userEvent.clear(screen.getByLabelText('비밀번호 확인'))
    await fill('비밀번호 확인', 'pw-12345')
    expect(screen.getByText('비밀번호가 일치해요.')).toBeTruthy()
    await userEvent.click(screen.getByLabelText('전체 동의'))
    expect((screen.getByRole('button', { name: '다음' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('비밀번호가 8자 미만이거나 영문·숫자가 섞이지 않으면 안내 문구가 뜨고 "다음"이 비활성이다', async () => {
    await goToSignup()
    await fill('이메일', 'new@example.com')
    await fill('비밀번호', 'abc12')
    expect(screen.getByText('비밀번호는 8자 이상이어야 해요.')).toBeTruthy()
    await userEvent.clear(screen.getByLabelText('비밀번호'))
    await fill('비밀번호', 'abcdefgh')
    expect(screen.getByText('비밀번호에 영문과 숫자를 모두 넣어주세요.')).toBeTruthy()
    await fill('비밀번호 확인', 'abcdefgh')
    expect((screen.getByRole('button', { name: '다음' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('로고는 링크로 바로 들어오는 화면(로그인, 가입 확인 메일 뒤의 계좌 등록)에만 있고, 이어지는 가입 1단계에는 없다', async () => {
    await boot({ loggedIn: false })
    renderApp('/login')
    expect(await screen.findByAltText('노나내')).toBeTruthy()
    cleanup()
    await goToSignup()
    expect(screen.queryByAltText('노나내')).toBeNull()
    cleanup()

    await signOut()
    await signUp({ email: 'logo@example.com', password: 'pw-12345' })
    useAppStore.setState({ status: 'idle', needsProfile: false })
    await state().init()
    renderApp('/signup/account')
    expect(await screen.findByRole('button', { name: '가입 완료' })).toBeTruthy()
    expect(screen.getByAltText('노나내')).toBeTruthy()
  })

  it('눈 버튼으로 입력한 비밀번호를 보였다 숨길 수 있다', async () => {
    await goToSignup()
    const input = screen.getByLabelText('비밀번호') as HTMLInputElement
    expect(input.type).toBe('password')
    await userEvent.click(screen.getAllByRole('button', { name: '비밀번호 보기' })[0])
    expect(input.type).toBe('text')
    await userEvent.click(screen.getByRole('button', { name: '비밀번호 숨기기' }))
    expect(input.type).toBe('password')
  })

  it('이미 가입된 이메일이면 1단계에서 막는다', async () => {
    await goToSignup()
    await submitStep1('a@naver.com')
    expect((await screen.findByRole('alert')).textContent).toBe('이미 가입된 이메일이에요. 로그인해주세요.')
    expect(screen.queryByText(/이름과 계좌 정보를 등록해주세요/)).toBeNull()
  })

  it('1단계는 만 14세·이용약관·개인정보 동의를 모두 해야 "다음"이 활성화되고, 요약과 전체 보기 링크(새 탭)가 보인다', async () => {
    await goToSignup()
    await fillStep1()
    const next = screen.getByRole('button', { name: '다음' }) as HTMLButtonElement
    expect(next.disabled).toBe(true) // 동의 전
    expect(screen.getByText(/수집 항목: 이메일, 비밀번호, 이름, 은행·계좌번호/)).toBeTruthy()
    const links = screen.getAllByRole('link', { name: '전체 보기' })
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['/terms', '/privacy'])
    for (const link of links) {
      expect(link.getAttribute('target')).toBe('_blank')
      expect(link.getAttribute('rel')).toContain('noopener')
    }

    // 하나씩 동의: 셋 다 해야 열린다
    await userEvent.click(screen.getByLabelText(/개인정보 수집·이용에 동의합니다/))
    await userEvent.click(screen.getByLabelText(/이용약관에 동의합니다/))
    expect(next.disabled).toBe(true)
    await userEvent.click(screen.getByLabelText(/만 14세 이상입니다/))
    expect(next.disabled).toBe(false)
    expect((screen.getByLabelText('전체 동의') as HTMLInputElement).checked).toBe(true)

    // 전체 동의를 끄면 모두 풀리고, 다시 켜면 모두 체크된다
    await userEvent.click(screen.getByLabelText('전체 동의'))
    expect(next.disabled).toBe(true)
    expect((screen.getByLabelText(/이용약관에 동의합니다/) as HTMLInputElement).checked).toBe(false)
    await userEvent.click(screen.getByLabelText('전체 동의'))
    expect(next.disabled).toBe(false)
  })

  it('이메일 확인이 필요한 가입이면 "메일을 확인하세요" 화면으로 가고, 비밀번호는 메모리에서 비운다', async () => {
    const originalSignUp = useAppStore.getState().signUp
    useAppStore.setState({ signUp: vi.fn().mockRejectedValue(new SignUpConfirmationRequired()) })
    onTestFinished(() => useAppStore.setState({ signUp: originalSignUp }))
    const router = await goToSignup()
    await submitStep1()

    await waitFor(() => expect(pathOf(router)).toBe('/signup/confirm'))
    expect(await screen.findByText('new@example.com')).toBeTruthy()
    expect(screen.getByText(/메일의 링크를 누르면/)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(useAuthFlowStore.getState().draft).toMatchObject({ email: 'new@example.com', password: '', passwordConfirm: '' })
  })

  it('확인 화면: 메일 다시 보내기는 잠깐 기다려야 하고, 이메일 바꾸기 버튼은 없다', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    useAuthFlowStore.getState().patchDraft({ email: 'new@example.com' })
    renderApp('/signup/confirm')
    const resend = (await screen.findByRole('button', { name: /메일 다시 보내기/ })) as HTMLButtonElement
    expect(resend.disabled).toBe(true)
    expect(resend.textContent).toContain('60초')

    // 1초마다 한 번씩 다시 그려지므로 1초씩 나눠서 흘린다
    for (let i = 0; i < 61; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
    }
    expect((screen.getByRole('button', { name: '메일 다시 보내기' }) as HTMLButtonElement).disabled).toBe(false)

    expect(screen.queryByRole('button', { name: '이메일 바꾸기' })).toBeNull()
    expect(screen.getByRole('button', { name: '로그인' })).toBeTruthy()
  })

  it('확인 화면의 뒤로가기는 1단계(이메일 다시 입력)가 아니라 인트로로 간다', async () => {
    await boot({ loggedIn: false })
    useAuthFlowStore.getState().patchDraft({ email: 'new@example.com' })
    const router = renderApp('/signup/confirm')
    await screen.findByRole('button', { name: /메일 다시 보내기/ })
    await click('뒤로가기')
    expect(pathOf(router)).toBe('/welcome')
  })

  it('이메일 없이 /signup/confirm으로 들어오면 1단계로 돌려보낸다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/signup/confirm')
    expect(await screen.findByLabelText('비밀번호 확인')).toBeTruthy()
    expect(pathOf(router)).toBe('/signup')
  })

  it('이름 입력칸은 20자까지만 받는다 (계좌 등록 / 게스트 참여)', async () => {
    const router = await goToSignup()
    await submitStep1()
    await waitFor(() => expect(pathOf(router)).toBe('/signup/account'))
    expect((await screen.findByLabelText('이름') as HTMLInputElement).maxLength).toBe(20)
  })

  it('계좌 등록: 이름·은행·계좌번호를 모두 채워야 "가입 완료"가 활성화된다', async () => {
    const router = await goToSignup()
    await submitStep1()
    await waitFor(() => expect(pathOf(router)).toBe('/signup/account'))
    const submit = (await screen.findByRole('button', { name: '가입 완료' })) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    await fill('이름', '신규')
    await fill('계좌번호', '1000')
    expect(submit.disabled).toBe(true)
    await userEvent.selectOptions(screen.getByLabelText('은행'), '카카오뱅크')
    expect(submit.disabled).toBe(false)
  })

  it('계좌 등록 후 돌아갈 곳: 메일 링크의 next(앱 안 경로)를 따르고, 다른 사이트 주소는 무시한다', async () => {
    await resetMockData()
    await signOut()
    await signUp({ email: 'next@example.com', password: 'pw-12345' })
    useAppStore.setState({ status: 'idle' })
    await state().init()

    const router = renderApp('/signup/account?next=%2Fjoin%3Fcode%3DTEST42')
    await fill('이름', '신규')
    await userEvent.selectOptions(await screen.findByLabelText('은행'), '토스뱅크')
    await fill('계좌번호', '1000-1')
    await click('가입 완료')
    await waitFor(() => expect(pathOf(router)).toBe('/join'))
    cleanup()

    await resetMockData()
    await signOut()
    await signUp({ email: 'evil@example.com', password: 'pw-12345' })
    useAppStore.setState({ status: 'idle', needsProfile: false })
    await state().init()
    const router2 = renderApp('/signup/account?next=%2F%2Fevil.example.com')
    await fill('이름', '신규')
    await userEvent.selectOptions(await screen.findByLabelText('은행'), '토스뱅크')
    await fill('계좌번호', '1000-1')
    await click('가입 완료')
    await waitFor(() => expect(pathOf(router2)).toBe('/groups'))
  })

  it('이름·계좌를 등록하지 않고 로그아웃했다가 다시 로그인하면 계좌 등록으로 이어진다', async () => {
    await resetMockData()
    await signOut()
    await signUp({ email: 'half@example.com', password: 'pw-12345' })
    await signOut()
    useAppStore.setState({ status: 'idle', needsProfile: false })
    await state().init()

    const router = renderApp('/login')
    await fill('이메일', 'half@example.com')
    await fill('비밀번호', 'pw-12345')
    await click('로그인')
    await waitFor(() => expect(pathOf(router)).toBe('/signup/account'))
    expect(await screen.findByRole('button', { name: '가입 완료' })).toBeTruthy()
  })

  it('프로필이 없는 로그인 상태에서 로그인이 필요한 화면(/groups)에 가면 계좌 등록으로 보낸다', async () => {
    await resetMockData()
    await signOut()
    await signUp({ email: 'guard@example.com', password: 'pw-12345' })
    useAppStore.setState({ status: 'idle', needsProfile: false })
    await state().init()

    const router = renderApp('/groups')
    await waitFor(() => expect(pathOf(router)).toBe('/signup/account'))
  })

  it('개인정보 처리방침은 로그인 없이 볼 수 있다 (인트로에도 링크가 있다)', async () => {
    await boot({ loggedIn: false })
    renderApp('/welcome')
    expect(screen.getByRole('link', { name: '개인정보 처리방침' }).getAttribute('href')).toBe('/privacy')
    cleanup()
    const router = renderApp('/privacy')
    expect(await screen.findByRole('heading', { name: '개인정보 처리방침' })).toBeTruthy()
    expect(screen.getByText('1. 개인정보의 처리 목적과 근거')).toBeTruthy()
    expect(screen.getByText(/nonanae.info@gmail.com/)).toBeTruthy()
    expect(pathOf(router)).toBe('/privacy') // 로그아웃 상태여도 인트로로 튕기지 않는다
  })

  it('이용약관도 로그인 없이 볼 수 있다 (인트로에 링크가 있다)', async () => {
    await boot({ loggedIn: false })
    renderApp('/welcome')
    expect(screen.getByRole('link', { name: '이용약관' }).getAttribute('href')).toBe('/terms')
    cleanup()
    const router = renderApp('/terms')
    expect(await screen.findByRole('heading', { name: '이용약관' })).toBeTruthy()
    expect(screen.getByText('제6조 (서비스의 성격)')).toBeTruthy()
    expect(pathOf(router)).toBe('/terms')
  })

  it('로그인 화면에 입력해 둔 이메일이 회원가입 1단계로 이어진다', async () => {
    await boot({ loggedIn: false })
    renderApp('/welcome')
    await click('로그인')
    await fill('이메일', 'keep@example.com')
    await click('뒤로가기')
    await click('회원가입')
    expect((screen.getByLabelText('이메일') as HTMLInputElement).value).toBe('keep@example.com')
    expect((screen.getByLabelText('비밀번호') as HTMLInputElement).value).toBe('')
  })
})

describe('03 그룹 목록', () => {
  it('내 그룹과 멤버 수·총 지출을 보여주고, 그룹이 있으면 첫 그룹 안내는 뜨지 않는다', async () => {
    const router = renderApp('/groups')
    expect(await screen.findByText('테스트님의 그룹')).toBeTruthy()
    expect(screen.getByText('제주도 여행')).toBeTruthy()
    expect(screen.getByText('멤버 4명 · 총 ₩958,000')).toBeTruthy()
    expect(screen.queryByText('그룹을 만들고 정산을 시작해요')).toBeNull()

    await userEvent.click(screen.getByRole('link', { name: /제주도 여행/ }))
    expect(pathOf(router)).toBe('/groups/g_jeju/expenses')
  })

  it('가장 최근에 만들거나 참여한 그룹이 위에 나온다', async () => {
    await createGroup('부산 여행')
    await new Promise((resolve) => setTimeout(resolve, 5)) // 같은 밀리초에 들어온 것으로 겹치지 않게
    await joinAsNewAccountMember('g_test42')
    await approveAsOwner42(testAccount)
    await state().refresh()

    renderApp('/groups')
    await screen.findByText('테스트님의 그룹')

    // 만든 순서(제주도 → 부산)나 그룹 생성 순서가 아니라, 내가 가장 나중에 들어온 그룹(초대코드 테스트방)부터
    const names = screen.getAllByRole('link').map((l) => l.textContent ?? '')
    const order = ['초대코드 테스트방', '부산 여행', '제주도 여행'].map((n) => names.findIndex((t) => t.includes(n)))
    expect(order.every((i) => i >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('"초대코드 입력"은 초대코드 화면으로 간다', async () => {
    const router = renderApp('/groups')
    await click('초대코드 입력')
    expect(pathOf(router)).toBe('/join')
  })

  it('그룹이 없는 신규 회원에게 안내가 뜨고, "새 그룹 만들기"를 누르면 다시는 안 뜬다', async () => {
    await resetMockData()
    await signOut()
    await signUp({ email: 'new@example.com', password: 'pw' })
    await completeProfile({ name: '신규', bank: '토스뱅크', account: '1' })
    useAppStore.setState({ status: 'idle' })
    await state().init()

    const router = renderApp('/groups')
    expect(await screen.findByText('그룹을 만들고 정산을 시작해요')).toBeTruthy()

    await click('＋ 새 그룹 만들기')
    await waitFor(() => expect(pathOf(router)).toBe('/groups/new'))
    await router.navigate('/groups')
    expect(await screen.findByText('신규님의 그룹')).toBeTruthy()
    expect(screen.queryByText('그룹을 만들고 정산을 시작해요')).toBeNull()
  })

  it('하단 탭바로 프로필 탭에 갔다 올 수 있다', async () => {
    const router = renderApp('/groups')
    await userEvent.click(await screen.findByRole('link', { name: '프로필' }))
    expect(pathOf(router)).toBe('/profile')
    expect(screen.getByText('이메일 계정으로 로그인함')).toBeTruthy()
    await userEvent.click(screen.getByRole('link', { name: '홈' }))
    expect(pathOf(router)).toBe('/groups')
  })
})

describe('04 프로필', () => {
  it('현재 값이 채워져 있고, 값을 바꿔야 저장 버튼이 활성화된다. 저장하면 인사말도 바뀐다', async () => {
    renderApp('/profile')
    const name = (await screen.findByLabelText('이름')) as HTMLInputElement
    expect(name.value).toBe('테스트')
    expect((screen.getByLabelText('은행') as HTMLSelectElement).value).toBe('카카오뱅크')
    expect((screen.getByLabelText('계좌번호') as HTMLInputElement).value).toBe('3333-01-9999999')

    const save = screen.getByRole('button', { name: '저장하기' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    await userEvent.clear(name)
    expect(save.disabled).toBe(true) // 비어 있으면 저장 불가
    await userEvent.type(name, '새이름')
    expect(save.disabled).toBe(false)

    await userEvent.click(save)
    expect(await screen.findByText('프로필이 저장되었습니다')).toBeTruthy()
    expect(screen.getByText('새이름님의 그룹')).toBeTruthy()
    expect(save.disabled).toBe(true) // 저장 직후 다시 비활성
  })

  it('로그아웃하면 인트로가 아니라 로그인 화면으로 간다', async () => {
    const router = renderApp('/profile')
    await click('로그아웃')
    expect(await screen.findByLabelText('비밀번호')).toBeTruthy()
    expect(pathOf(router)).toBe('/login')
    expect(screen.queryByText(/가장 간단하게 나눠 정산해요/)).toBeNull()
    await waitFor(() => expect(state().currentUserId).toBeNull())
  })

  it('회원 탈퇴는 확인창에서 취소하면 아무 일도 없고, 확인하면 계정이 지워지고 로그인 화면으로 간다', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const router = renderApp('/profile')
    await click('회원 탈퇴')
    expect(confirm).toHaveBeenCalledWith('정말 탈퇴하시겠어요? 계정 정보가 삭제돼요.')
    expect(pathOf(router)).toBe('/profile')
    expect(state().currentUserId).toBe('u_test')

    confirm.mockReturnValue(true)
    await click('회원 탈퇴')
    expect(await screen.findByLabelText('비밀번호')).toBeTruthy()
    expect(pathOf(router)).toBe('/login')
    await waitFor(() => expect(state().currentUserId).toBeNull())
    await expect(signIn('a@naver.com', 'aaaaaaaa')).rejects.toThrow()
  })
})

describe('05 새 그룹 만들기', () => {
  it('이름이 비어 있으면 만들 수 없고, 만들면 멤버 초대(12) 화면으로 간다 (뒤로가기 없이 "그룹으로 가기"만)', async () => {
    const router = renderApp('/groups/new')
    const submit = (await screen.findByRole('button', { name: '그룹 만들기' })) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    await fill('그룹(여행) 이름', '   ')
    expect(submit.disabled).toBe(true)

    await fill('그룹(여행) 이름', '부산 여행')
    await userEvent.click(submit)

    expect(await screen.findByText('멤버 목록')).toBeTruthy()
    expect(pathOf(router)).toMatch(/^\/groups\/g_\w+\/members$/)
    expect(screen.queryByRole('link', { name: '그룹으로' })).toBeNull()
    const created = state().groups.find((g) => g.name === '부산 여행')!
    expect(created.members).toHaveLength(1)

    await click('그룹으로 가기')
    expect(pathOf(router)).toBe(`/groups/${created.id}/expenses`)
    expect(await screen.findByText('부산 여행')).toBeTruthy()
    expect(screen.getByText('정산할 친구를 초대해주세요.')).toBeTruthy()
  })

  it('뒤로가기는 그룹 목록으로 간다', async () => {
    const router = renderApp('/groups/new')
    await userEvent.click(await screen.findByRole('link', { name: '뒤로가기' }))
    expect(pathOf(router)).toBe('/groups')
  })
})

describe('06·07 초대코드로 참여', () => {
  it('4자 미만이면 다음 버튼이 비활성이고, 없는 코드는 에러를 보여준다', async () => {
    await boot({ loggedIn: false })
    renderApp('/join')
    const next = (await screen.findByRole('button', { name: '다음' })) as HTMLButtonElement
    await fill('초대코드', 'AB')
    expect(next.disabled).toBe(true)
    await fill('초대코드', 'CD99')
    expect(next.disabled).toBe(false)
    await userEvent.click(next)
    expect((await screen.findByRole('alert')).textContent).toBe('일치하는 그룹을 찾을 수 없어요. 코드를 다시 확인해주세요.')
  })

  it('없는 코드면 "초대코드가 바뀌었을 수 있다"는 안내를 더 보여준다 (참여 중인 그룹이 없으면 이동 버튼은 없다)', async () => {
    await boot({ loggedIn: false })
    renderApp('/join')
    await fill('초대코드', 'CD99')
    await userEvent.click(await screen.findByRole('button', { name: '다음' }))
    expect(await screen.findByText(/방장이 초대코드를 새로 만들었다면 이전 코드와 초대 링크는 더 이상 쓸 수 없어요/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /그룹으로 가기/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '내 그룹 목록으로 가기' })).toBeNull()
  })

  it('이미 참여 중인 게스트가 이전 코드로 오면, 자기 그룹으로 가는 버튼을 보여준다', async () => {
    await bootApprovedGuest()
    await resolveInviteCode('TEST42-m_minji') // 승인된 자리로 이미 한 번 들어온 게스트
    useAppStore.setState({ status: 'idle' })
    await useAppStore.getState().init()
    const router = renderApp('/join')
    await fill('초대코드', 'CD99')
    await userEvent.click(await screen.findByRole('button', { name: '다음' }))
    await userEvent.click(await screen.findByRole('button', { name: '이미 참여 중인 [초대코드 테스트방] 그룹으로 가기' }))
    await waitFor(() => expect(pathOf(router)).toBe('/groups/g_test42/expenses'))
  })

  it('로그인한 회원이 이전 코드로 오면, 내 그룹 목록으로 가는 버튼을 보여준다', async () => {
    const router = renderApp('/join')
    await fill('초대코드', 'CD99')
    await userEvent.click(await screen.findByRole('button', { name: '다음' }))
    await userEvent.click(await screen.findByRole('button', { name: '내 그룹 목록으로 가기' }))
    await waitFor(() => expect(pathOf(router)).toBe('/groups'))
  })

  it('공용 코드(비로그인)는 멤버 목록 없이 그룹 이름과 이름 입력만 보여주고, 이름으로 참여하면 승인을 기다린다. 승인되면 그 자리로 들어간다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/join')
    await fill('초대코드', 'test42')
    await click('다음')

    expect(await screen.findByText('초대코드 테스트방')).toBeTruthy()
    expect(screen.queryByText(/본인이 누구인지/)).toBeNull()
    expect(screen.queryByText('방장데모')).toBeNull()
    await fill('이름', '이서준')
    await click('이 이름으로 참여하기')
    expect(await screen.findByText(/그룹장에게 참여를 요청했어요/)).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('승인 요청중')
    expect(screen.getByText('승인이 완료되면 같은 초대 링크로 그룹에 참여할 수 있어요')).toBeTruthy()
    // 새로고침해도 이어서 확인할 수 있게 주소에 코드가 남는다
    expect(urlOf(router)).toBe('/join?code=test42')
    expect(state().groups).toEqual([]) // 승인 전에는 그룹이 보이지 않는다

    // 승인 전에 새로고침하면 그대로 승인 요청중
    let reloaded = reload(router)
    expect(await screen.findByText('승인 요청중')).toBeTruthy()

    await approveAsOwner42('guest')
    reloaded = reload(reloaded)
    await waitFor(() => expect(pathOf(reloaded)).toBe('/groups/g_test42/expenses'))
    const group = state().groups.find((g) => g.id === 'g_test42')!
    expect(group.members.find((m) => m.name === '이서준')).toMatchObject({ userId: null, role: 'member' })
    expect(state().currentUserId).toBeNull()
  })
  it('공용 코드(비로그인) 화면: 이름이 비면 참여할 수 없고, 저장·동의 안내와 약관·처리방침 링크, 로그인 / 회원가입이 보인다', async () => {
    await boot({ loggedIn: false })
    renderApp('/join?code=TEST42')
    const join = (await screen.findByRole('button', { name: '이 이름으로 참여하기' })) as HTMLButtonElement
    expect(join.disabled).toBe(true)
    expect(screen.getByText(/입력한 이름이 이 그룹 멤버로 저장되고/)).toBeTruthy()
    expect(screen.getByRole('link', { name: '이용약관' }).getAttribute('href')).toBe('/terms')
    expect(screen.getByRole('link', { name: '개인정보 처리방침' }).getAttribute('href')).toBe('/privacy')
    expect(screen.getByRole('button', { name: '로그인' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '회원가입' })).toBeTruthy()
  })
  it('공용 코드(로그인)는 "{내 이름}님으로 참여하기" → 승인되면 내 계정이 멤버가 된다. 기다리는 동안 그룹 목록에 대기 중으로 보인다', async () => {
    const router = renderApp('/join')
    await fill('초대코드', 'TEST42')
    await click('다음')
    expect(screen.queryByLabelText('이름')).toBeNull()
    await userEvent.click(await screen.findByRole('button', { name: '테스트님으로 참여하기' }))
    await screen.findByText(/그룹장에게 참여를 요청했어요/)

    await click('그룹 목록으로')
    expect(await screen.findByText('그룹장 승인을 기다리고 있어요')).toBeTruthy()

    await approveAsOwner42(testAccount)
    await act(() => state().refresh())
    expect(screen.queryByText('그룹장 승인을 기다리고 있어요')).toBeNull()
    expect(pathOf(router)).toBe('/groups')
    expect(state().groups.find((g) => g.id === 'g_test42')!.members.some((m) => m.userId === 'u_test')).toBe(true)
  })
  it('승인 대기 화면은 몇 초마다 저절로 확인해서, 승인되면 그룹으로 들어간다', async () => {
    await boot({ loggedIn: false })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const router = renderApp('/join?code=TEST42-m_minji')
    await userEvent.click(await screen.findByRole('button', { name: '김민지님으로 참여하기' }))
    await screen.findByText(/그룹장에게 참여를 요청했어요/)
    await approveAsOwner42('guest')
    await act(() => vi.advanceTimersByTimeAsync(5000))
    await waitFor(() => expect(pathOf(router)).toBe('/groups/g_test42/expenses'))
    expect(await screen.findByText('참여가 승인됐어요')).toBeTruthy()
  })

  it('개인 초대 링크(?code=코드-멤버ID)로 들어오면 긴 코드 대신 그룹 이름과 "참여하기"를 보여주고, 누르면 그 자리로 참여를 요청한다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/join?code=TEST42-m_minji')
    expect(await screen.findByText('초대코드 테스트방')).toBeTruthy()
    expect(screen.queryByLabelText('초대코드')).toBeNull()
    // 비로그인이면 아래에 로그인 / 회원가입 버튼만 (안내 카드 없이)
    expect(screen.getByRole('button', { name: '로그인' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '회원가입' })).toBeTruthy()
    expect(screen.queryByText('계정으로 더 편리하게 이용하세요')).toBeNull()
    expect((await fetchSnapshot()).joinRequests).toEqual([]) // 링크를 열기만 해서는 요청하지 않는다

    await click('김민지님으로 참여하기')
    expect(await screen.findByText(/\[초대코드 테스트방\] 그룹장에게 참여를 요청했어요/)).toBeTruthy()
    expect(screen.getByText('승인 요청중')).toBeTruthy()
    expect(urlOf(router)).toBe('/join?code=TEST42-m_minji')
    expect(state().viewAsMemberId).toBeNull()

    // 같은 링크를 다시 열면 승인 전엔 승인 요청중, 승인 뒤엔 바로 그룹으로
    cleanup()
    renderApp('/join?code=TEST42-m_minji')
    expect(await screen.findByText('승인 요청중')).toBeTruthy()
    await approveAsOwner42('guest')
    cleanup()
    const again = renderApp('/join?code=TEST42-m_minji')
    await waitFor(() => expect(pathOf(again)).toBe('/groups/g_test42/expenses'))
    expect(state().viewAsMemberId).toBe('m_minji')
  })

  it('개인 초대 링크 화면에는 "다른 이름으로 참여하기"가 없다', async () => {
    await boot({ loggedIn: false })
    renderApp('/join?code=TEST42-m_minji')
    await screen.findByRole('button', { name: '김민지님으로 참여하기' })
    expect(screen.queryByRole('button', { name: '다른 이름으로 참여하기' })).toBeNull()
  })

  it('개인 초대 링크 화면(비로그인)에서 로그인하면 같은 링크로 돌아와 내 계정으로 참여를 요청할 수 있다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/join?code=TEST42-m_minji')
    await screen.findByText('초대코드 테스트방')
    await click('로그인')
    await fill('이메일', 'a@naver.com')
    await fill('비밀번호', 'aaaaaaaa')
    await userEvent.click(screen.getByRole('button', { name: '로그인' }))

    // 로그인했으면 그 자리를 내 계정 이름으로 이어받는다. 로그인 / 회원가입은 사라짐
    expect(await screen.findByRole('button', { name: '테스트님으로 참여하기' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '회원가입' })).toBeNull()
    expect(screen.queryByRole('button', { name: '다른 이름으로 참여하기' })).toBeNull()
    await click('테스트님으로 참여하기')
    expect(await screen.findByText('승인 요청중')).toBeTruthy()
    expect(urlOf(router)).toBe('/join?code=TEST42-m_minji')
    expect((await fetchSnapshot()).joinRequests).toEqual([
      expect.objectContaining({ memberId: 'm_minji', isGuest: false, mine: true }),
    ])
    expect(screen.queryByText('계정으로 더 편리하게 이용하세요')).toBeNull()
  })

  it('승인 대기 화면에는 요청 취소가 없다. 뒤로 가면 요청은 남은 채 코드 입력으로, 방장이 거절하면 거절 안내가 뜬다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/join?code=TEST42-m_minji')
    await userEvent.click(await screen.findByRole('button', { name: '김민지님으로 참여하기' }))
    await screen.findByText(/그룹장에게 참여를 요청했어요/)
    expect(screen.queryByRole('button', { name: '요청 취소하기' })).toBeNull()
    await click('뒤로가기')
    // 코드 입력으로 돌아가면 긴 개인 링크 꼬리 없이 그룹 코드만 남는다
    expect(((await screen.findByLabelText('초대코드')) as HTMLInputElement).value).toBe('TEST42')
    expect(urlOf(router)).toBe('/join')
    expect((await fetchSnapshot()).joinRequests).toHaveLength(1)
    cleanup()

    await boot({ loggedIn: false })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    renderApp('/join?code=TEST42-m_minji')
    await userEvent.click(await screen.findByRole('button', { name: '김민지님으로 참여하기' }))
    await screen.findByText(/그룹장에게 참여를 요청했어요/)
    // 방장데모가 거절
    await signIn('owner.demo@example.com', 'owner1234')
    const { rejectJoinRequest } = await import('../api')
    await rejectJoinRequest((await fetchSnapshot()).joinRequests[0].id)
    await signOut()
    await act(() => vi.advanceTimersByTimeAsync(5000))
    expect(await screen.findByText(/그룹장이 참여 요청을 거절했어요/)).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('거절됨')
    cleanup()

    // 같은 링크를 다시 열어도 거절됨. "다시 요청하기" → 참여하기 → 다시 승인 요청중
    renderApp('/join?code=TEST42-m_minji')
    expect(await screen.findByText('거절됨')).toBeTruthy()
    await click('다시 요청하기')
    await userEvent.click(await screen.findByRole('button', { name: '김민지님으로 참여하기' }))
    expect(await screen.findByText('승인 요청중')).toBeTruthy()
  })

  it('공용 링크(?code=코드)로 들어오면 코드 입력 없이 바로 그룹 이름을 보여준다', async () => {
    await boot({ loggedIn: false })
    renderApp('/join?code=TEST42')
    expect(await screen.findByText('초대코드 테스트방')).toBeTruthy()
    expect(screen.queryByLabelText('초대코드')).toBeNull()
  })

  it('개인 초대 링크의 자리가 이미 가입돼 있고(승인 완료) 로그인하지 않았으면 로그인을 권한다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/join?code=TEST42-m_owner42')
    expect(await screen.findByText(/승인이 완료됐어요/)).toBeTruthy()
    expect(screen.getByText(/로그인하고 사용해요/)).toBeTruthy()
    expect(screen.queryByLabelText('이름')).toBeNull()
    await click('로그인')
    expect(pathOf(router)).toBe('/login')
  })
  it('링크의 코드가 잘못됐으면 코드를 채운 채로 에러를 보여준다', async () => {
    await boot({ loggedIn: false })
    renderApp('/join?code=NOPE99')
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '더 이상 쓸 수 없는 초대 링크예요.')
    expect((screen.getByLabelText('초대코드') as HTMLInputElement).value).toBe('NOPE99')
  })
  it('개인 초대 링크의 코드가 잘못됐어도 입력란에는 그룹 코드(6자리)만 채운다', async () => {
    await boot({ loggedIn: false })
    renderApp('/join?code=nope99-510d7818-21e4-4aeb-ac80-123456789abc')
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect((screen.getByLabelText('초대코드') as HTMLInputElement).value).toBe('NOPE99')
  })

  it('이미 멤버인 그룹의 코드는 승인 없이 바로 그룹으로 간다', async () => {
    const router = renderApp('/join?code=JEJU26')
    await waitFor(() => expect(pathOf(router)).toBe('/groups/g_jeju/expenses'))
  })

  it('참여 화면에서 뒤로 가면 코드 입력으로, 코드 입력에서 뒤로 가면 로그인 상태에 따라 목록/인트로로 간다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/join')
    await fill('초대코드', 'TEST42')
    await click('다음')
    await screen.findByText('초대코드 테스트방')
    await click('뒤로가기')
    expect(await screen.findByLabelText('초대코드')).toBeTruthy()
    await click('뒤로가기')
    expect(pathOf(router)).toBe('/welcome')
    cleanup()

    await boot({ loggedIn: true })
    const router2 = renderApp('/join')
    await click('뒤로가기')
    expect(pathOf(router2)).toBe('/groups')
  })
  it('비로그인으로 참여하다 "로그인"을 누르면, 로그인 후 같은 초대코드로 돌아와 내 계정으로 참여를 요청할 수 있다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/join?code=TEST42')
    await screen.findByText('초대코드 테스트방')
    await click('로그인')
    expect(pathOf(router)).toBe('/login')
    await fill('이메일', 'a@naver.com')
    await fill('비밀번호', 'aaaaaaaa')
    await userEvent.click(screen.getByRole('button', { name: '로그인' }))

    expect(await screen.findByRole('button', { name: '테스트님으로 참여하기' })).toBeTruthy()
    expect(router.state.location.pathname + router.state.location.search).toBe('/join?code=TEST42')
  })
  it('로그인 / 회원가입은 코드를 확인한 뒤에만 보이고, 코드 입력 화면에는 없다', async () => {
    await boot({ loggedIn: false })
    renderApp('/join')
    await screen.findByLabelText('초대코드')
    expect(screen.queryByRole('button', { name: '회원가입' })).toBeNull()
    await fill('초대코드', 'TEST42')
    await click('다음')
    expect(await screen.findByRole('button', { name: '회원가입' })).toBeTruthy()
  })
  it('로그인 상태에서는 참여 화면에 로그인 / 회원가입 안내가 없다', async () => {
    renderApp('/join')
    await screen.findByLabelText('초대코드')
    expect(screen.queryByText('계정으로 더 편리하게 이용하세요')).toBeNull()
  })

  it('게스트로 참여한 뒤 그룹 화면에서 "로그인"하면 그 자리로 내 계정 참여를 요청하고, 승인되면 연결된다', async () => {
    await bootApprovedGuest()
    const router = renderApp('/join?code=TEST42-m_minji')
    await waitFor(() => expect(pathOf(router)).toBe('/groups/g_test42/expenses'))
    expect(await screen.findByText('계정으로 더 편리하게 이용하세요')).toBeTruthy()

    await click('로그인')
    expect(pathOf(router)).toBe('/login')
    await fill('이메일', 'a@naver.com')
    await fill('비밀번호', 'aaaaaaaa')
    await userEvent.click(screen.getByRole('button', { name: '로그인' }))

    // 로그인한 계정은 아직 이 그룹 멤버가 아니므로 그 자리로 다시 승인을 받는다
    await userEvent.click(await screen.findByRole('button', { name: '테스트님으로 참여하기' }))
    expect(await screen.findByText(/그룹장에게 참여를 요청했어요/)).toBeTruthy()
    await approveAsOwner42(testAccount)
    const reloaded = reload(router)
    await waitFor(() => expect(pathOf(reloaded)).toBe('/groups/g_test42/expenses'))
    const minji = state().groups.find((g) => g.id === 'g_test42')!.members.find((m) => m.id === 'm_minji')!
    expect(minji.userId).toBe('u_test')
    expect(screen.queryByText('계정으로 더 편리하게 이용하세요')).toBeNull()
  })

  it('게스트로 참여한 뒤 그룹 화면에서 "회원가입"하면 가입을 마치고 그 자리로 참여를 요청한다', async () => {
    await bootApprovedGuest()
    const router = renderApp('/join?code=TEST42-m_minji')
    await waitFor(() => expect(pathOf(router)).toBe('/groups/g_test42/expenses'))
    await screen.findByText('계정으로 더 편리하게 이용하세요')
    await click('회원가입')
    expect(pathOf(router)).toBe('/signup')
    await fill('이메일', 'guest@example.com')
    await fill('비밀번호', 'pw-12345')
    await fill('비밀번호 확인', 'pw-12345')
    await userEvent.click(screen.getByLabelText('전체 동의'))
    await click('다음')
    // 가입 → (이메일 확인) → 이름·계좌 등록 → 자기 자리의 초대 링크로 돌아와 그 자리로 참여를 요청한다
    await waitFor(() => expect(pathOf(router)).toBe('/signup/account'))
    // 초대받은 자리의 이름이 기본값으로 들어가 있다
    await waitFor(() => expect((screen.getByLabelText('이름') as HTMLInputElement).value).toBe('김민지'))
    await userEvent.selectOptions(screen.getByLabelText('은행'), '토스뱅크')
    await fill('계좌번호', '1000-1234-5678')
    await click('가입 완료')

    await userEvent.click(await screen.findByRole('button', { name: '김민지님으로 참여하기' }))
    expect(await screen.findByText(/그룹장에게 참여를 요청했어요/)).toBeTruthy()
    await approveAsOwner42({ email: 'guest@example.com', password: 'pw-12345' })
    const reloaded = reload(router)
    await waitFor(() => expect(pathOf(reloaded)).toBe('/groups/g_test42/expenses'))
    const minji = state().groups.find((g) => g.id === 'g_test42')!.members.find((m) => m.id === 'm_minji')!
    expect(minji.userId).toBe(state().currentUserId)
  })

  it('개인 초대 링크에서 회원가입하면 이름에 초대받은 이름이 기본으로 들어가고, 바꾸면 그 이름으로 참여한다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/join?code=TEST42-m_minji')
    await screen.findByText('초대코드 테스트방')
    await click('회원가입')
    await fill('이메일', 'new@example.com')
    await fill('비밀번호', 'pw-12345')
    await fill('비밀번호 확인', 'pw-12345')
    await userEvent.click(screen.getByLabelText('전체 동의'))
    await click('다음')

    await waitFor(() => expect(pathOf(router)).toBe('/signup/account'))
    const nameInput = screen.getByLabelText('이름') as HTMLInputElement
    await waitFor(() => expect(nameInput.value).toBe('김민지'))
    await userEvent.clear(nameInput)
    await fill('이름', '민지킴')
    await userEvent.selectOptions(screen.getByLabelText('은행'), '토스뱅크')
    await fill('계좌번호', '1000-1234-5678')
    await click('가입 완료')

    // 같은 초대 링크로 돌아와, 바꾼 이름으로 그 자리에 참여한다
    await userEvent.click(await screen.findByRole('button', { name: '민지킴님으로 참여하기' }))
    expect(screen.queryByRole('button', { name: '다른 이름으로 참여하기' })).toBeNull()
    expect(await screen.findByText('승인 요청중')).toBeTruthy()
    expect((await fetchSnapshot()).joinRequests).toEqual([
      expect.objectContaining({ name: '민지킴', memberId: 'm_minji', isGuest: false, mine: true }),
    ])
  })

  it('가입 확인 메일을 거쳐 그룹 목록으로 들어와도, 저장해 둔 초대 링크로 이어간다', async () => {
    useAuthFlowStore.getState().setReturnTo('/join?code=TEST42-m_minji')
    const router = renderApp('/groups')
    expect(await screen.findByRole('button', { name: '테스트님으로 참여하기' })).toBeTruthy()
    expect(pathOf(router)).toBe('/join')
    expect(useAuthFlowStore.getState().returnTo).toBeNull()
  })

  it('로그인한 회원에게는 그룹 화면에 게스트 연결 안내가 없다', async () => {
    renderApp('/groups/g_jeju/expenses')
    await screen.findByRole('link', { name: '그룹 목록으로' })
    expect(screen.queryByText('계정으로 더 편리하게 이용하세요')).toBeNull()
  })

  it('게스트가 그룹에서 뒤로가기를 누르면 세션을 끝내고 인트로로 나간다', async () => {
    await bootApprovedGuest()
    const router = renderApp('/join?code=TEST42-m_minji')
    await waitFor(() => expect(pathOf(router)).toBe('/groups/g_test42/expenses'))
    await userEvent.click(await screen.findByRole('button', { name: '나가기' }))
    expect(await screen.findByAltText('노나내')).toBeTruthy()
    expect(pathOf(router)).toBe('/welcome')
    await waitFor(() => expect(state().viewAsMemberId).toBeNull())
  })
})

describe('12 참여 요청 승인 (방장)', () => {
  /** 로그인 없이 이름만으로 제주도 여행(방장: 테스트 계정)에 참여 요청이 들어온 상태 */
  async function bootWithGuestRequest() {
    await signOut()
    await resolveInviteCode('JEJU26')
    await joinAsNewGuest('g_jeju', '이서준')
    await signIn('a@naver.com', 'aaaaaaaa')
    useAppStore.setState({ status: 'idle' })
    await useAppStore.getState().init()
  }

  it('방장은 멤버 화면에서 요청을 보고 승인할 수 있다 — 승인하면 멤버 목록에 들어온다', async () => {
    await bootWithGuestRequest()
    renderApp('/groups/g_jeju/members')
    expect(await screen.findByText('참여 요청 1')).toBeTruthy()
    expect(screen.getByText('로그인 없이 · 새로 참여')).toBeTruthy()
    await click('승인')
    expect(await screen.findByText('이서준님의 참여를 승인했어요')).toBeTruthy()
    expect(screen.queryByText('참여 요청 1')).toBeNull()
    expect(state().groups.find((g) => g.id === 'g_jeju')!.members.some((m) => m.name === '이서준')).toBe(true)
  })

  it('기존 자리로 들어온 참여 요청은 "참여 요청"에만 보이고, 멤버 목록에는 승인 전까지 그 자리가 빠진다', async () => {
    // 로그인 없이 TEST42의 김민지 자리로 요청 → 방장데모로 로그인
    await signOut()
    await resolveInviteCode('TEST42-m_minji')
    await joinAsExistingMember('g_test42', 'm_minji')
    await signIn('owner.demo@example.com', 'owner1234')
    useAppStore.setState({ status: 'idle' })
    await useAppStore.getState().init()

    renderApp('/groups/g_test42/members')
    expect(await screen.findByText('참여 요청 1')).toBeTruthy()
    expect(screen.getAllByText('김민지')).toHaveLength(1) // 요청에만 한 번
    await click('승인')
    await screen.findByText('김민지님의 참여를 승인했어요')
    expect(screen.getAllByText('김민지')).toHaveLength(1) // 이제 멤버 목록에 한 번
    // 게스트로 승인된 자리는 더 이상 초대 대기 중이 아니다
    expect(screen.queryByText('초대 대기 중')).toBeNull()
    expect(screen.queryByRole('button', { name: '초대 보내기' })).toBeNull()
    expect(screen.queryByText(/참여 요청 \d/)).toBeNull()
  })

  it('거절하면 요청만 사라지고 멤버는 그대로다', async () => {
    await bootWithGuestRequest()
    renderApp('/groups/g_jeju/members')
    await screen.findByText('참여 요청 1')
    await click('거절')
    expect(await screen.findByText('이서준님의 참여 요청을 거절했어요')).toBeTruthy()
    expect(state().joinRequests).toEqual([])
    expect(state().groups.find((g) => g.id === 'g_jeju')!.members).toHaveLength(4)
  })

  it('그룹장은 그룹 목록의 카드에서 "참여 요청 N" 배지를 본다', async () => {
    await bootWithGuestRequest()
    renderApp('/groups')
    const card = (await screen.findByText('제주도 여행')).closest('a')!
    expect(card.textContent).toContain('참여 요청 1')
  })

  it('그룹 화면 맨 위에 참여 요청 안내가 뜨고, "확인하기"를 누르면 승인할 수 있는 멤버 화면으로 간다. 승인하면 사라진다', async () => {
    await bootWithGuestRequest()
    const router = renderApp('/groups/g_jeju/expenses')
    await userEvent.click(await screen.findByRole('link', { name: /이서준님이 참여를 요청했어요/ }))
    expect(pathOf(router)).toBe('/groups/g_jeju/members')
    await click('승인')
    await screen.findByText('이서준님의 참여를 승인했어요')
    cleanup()

    renderApp('/groups/g_jeju/expenses')
    await screen.findByRole('link', { name: '그룹 목록으로' })
    expect(screen.queryByText(/참여를 요청했어요/)).toBeNull()
  })

  it('참여 요청 알림을 누르면 승인할 수 있는 멤버 화면으로 간다', async () => {
    await bootWithGuestRequest()
    const router = renderApp('/groups')
    await click('알림 열기')
    await userEvent.click(await screen.findByText('이서준님이 [제주도 여행] 그룹에 참여를 요청했어요'))
    await waitFor(() => expect(pathOf(router)).toBe('/groups/g_jeju/members'))
  })

  it('방장이 아닌 멤버에게는 참여 요청이 보이지 않는다', async () => {
    // 테스트 계정이 TEST42의 일반 멤버가 된 뒤, 다른 사람(게스트)이 TEST42에 참여를 요청한다
    await joinAsNewAccountMember('g_test42')
    await approveAsOwner42('guest')
    await resolveInviteCode('TEST42')
    await joinAsNewGuest('g_test42', '박지호')
    await signIn('a@naver.com', 'aaaaaaaa')
    useAppStore.setState({ status: 'idle' })
    await useAppStore.getState().init()

    renderApp('/groups/g_test42/members')
    await screen.findByText('멤버 목록')
    expect(screen.getByText('테스트 (나)')).toBeTruthy()
    expect(screen.queryByText(/참여 요청/)).toBeNull()
    cleanup()
    // 그룹 화면의 안내와 그룹 목록의 배지도 없다
    renderApp('/groups/g_test42/expenses')
    await screen.findByRole('link', { name: '그룹 목록으로' })
    expect(screen.queryByText(/참여를 요청했어요/)).toBeNull()
    cleanup()
    renderApp('/groups')
    await screen.findByText('초대코드 테스트방')
    expect(screen.queryByText(/참여 요청 \d/)).toBeNull()
    expect(state().joinRequests).toEqual([])
  })
})

describe('04 비밀번호 변경', () => {
  it('프로필의 "비밀번호 변경"에서 현재 비밀번호를 확인하고 바꾼다. 로그인 상태는 그대로이고 새 비밀번호로 로그인된다', async () => {
    const router = renderApp('/profile')
    await userEvent.click(await screen.findByRole('button', { name: '비밀번호 변경' }))
    expect(pathOf(router)).toBe('/profile/password')

    const submit = screen.getByRole('button', { name: '비밀번호 변경' }) as HTMLButtonElement
    await fill('현재 비밀번호', 'wrong-pw1')
    await fill('새 비밀번호', 'short')
    expect(submit.disabled).toBe(true) // 규칙에 안 맞음
    await userEvent.clear(screen.getByLabelText('새 비밀번호'))
    await fill('새 비밀번호', 'newpass12')
    await fill('새 비밀번호 확인', 'newpass12')
    expect(submit.disabled).toBe(false)

    await userEvent.click(submit)
    expect((await screen.findByRole('alert')).textContent).toBe('현재 비밀번호가 일치하지 않아요.')
    expect(pathOf(router)).toBe('/profile/password')

    await userEvent.clear(screen.getByLabelText('현재 비밀번호'))
    await fill('현재 비밀번호', 'aaaaaaaa')
    await userEvent.click(submit)
    expect(await screen.findByText('비밀번호가 변경되었습니다')).toBeTruthy()
    expect(pathOf(router)).toBe('/profile')
    expect(state().currentUserId).toBe('u_test')

    await signOut()
    await expect(signIn('a@naver.com', 'aaaaaaaa')).rejects.toThrow()
    await signIn('a@naver.com', 'newpass12')
  })

  it('로그아웃 상태로 들어오면 인트로로 보낸다', async () => {
    await boot({ loggedIn: false })
    const router = renderApp('/profile/password')
    expect(await screen.findByAltText('노나내')).toBeTruthy()
    expect(pathOf(router)).toBe('/welcome')
  })
})

describe('14 비밀번호 재설정', () => {
  const linkSentGuide = '입력하신 이메일로 재설정 링크를 보냈어요. 메일함을 확인해주세요.'

  it('링크를 보내면 로그인 화면으로 돌아가 안내를 띄운다. 가입된 이메일이든 아니든 같은 안내다', async () => {
    for (const email of ['a@naver.com', 'nobody@example.com']) {
      vi.spyOn(console, 'info').mockImplementation(() => {})
      const router = renderApp('/password-reset')
      await fill('이메일', email)
      await click('재설정 링크 보내기')
      expect(await screen.findByText(linkSentGuide)).toBeTruthy()
      expect(pathOf(router)).toBe('/login')
      expect(screen.getByLabelText('비밀번호')).toBeTruthy() // 인트로가 아니라 로그인 화면
      cleanup()
    }
  })

  it('로그인 화면의 재설정 안내는 화면을 벗어났다 돌아오면 사라진다', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {})
    renderApp('/password-reset')
    await fill('이메일', 'a@naver.com')
    await click('재설정 링크 보내기')
    await screen.findByText(linkSentGuide)
    await click('뒤로가기')
    await click('로그인')
    expect(screen.queryByText(linkSentGuide)).toBeNull()
  })

  it('링크로 들어와 새 비밀번호를 정하면 로그인 화면으로 가고, 새 비밀번호로 로그인된다', async () => {
    const token = await requestResetToken('a@naver.com')
    const router = renderApp(`/password-reset?token=${token}`)

    const change = (await screen.findByRole('button', { name: '비밀번호 변경' })) as HTMLButtonElement
    expect(change.disabled).toBe(true)
    await fill('새 비밀번호', 'brand-new1')
    await fill('비밀번호 확인', 'brand-new1')
    expect(screen.getByText('비밀번호가 일치해요.')).toBeTruthy()
    await userEvent.click(change)

    expect(await screen.findByText('비밀번호가 변경되었습니다. 새 비밀번호로 로그인해주세요.')).toBeTruthy()
    expect(pathOf(router)).toBe('/login')
    expect(await screen.findByLabelText('비밀번호')).toBeTruthy()
    await signOut()
    await expect(signIn('a@naver.com', 'brand-new1')).resolves.toBeUndefined() // 새 비밀번호로 로그인된다
  })

  it('확인 값이 다르면 변경할 수 없다', async () => {
    const token = await requestResetToken('a@naver.com')
    renderApp(`/password-reset?token=${token}`)
    const change = (await screen.findByRole('button', { name: '비밀번호 변경' })) as HTMLButtonElement
    await fill('새 비밀번호', 'one')
    await fill('비밀번호 확인', 'two')
    expect(screen.getByText('비밀번호가 일치하지 않아요.')).toBeTruthy()
    expect(change.disabled).toBe(true)
  })

  it('만료되었거나 이미 쓴 링크는 안내하고, 다시 받기를 누르면 이메일 입력으로 돌아간다', async () => {
    const router = renderApp('/password-reset?token=expired-token')
    expect(await screen.findByText(/링크가 만료되었거나 이미 사용됐어요/)).toBeTruthy()
    await click('재설정 링크 다시 받기')
    expect(await screen.findByRole('button', { name: '재설정 링크 보내기' })).toBeTruthy()
    expect(router.state.location.search).toBe('')
  })
})
