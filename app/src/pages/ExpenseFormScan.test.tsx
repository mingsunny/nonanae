// @vitest-environment jsdom
// 11 지출 폼 — 영수증 사진 인식으로 칸 채우기. 인식 서버(scanReceipt)와 사진 줄이기는 가짜로 바꾼다.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetMockData, scanReceipt } from '../api'
import ToastHost from '../components/common/Toast'
import type { ScannedPayment } from '../domain/receiptScan'
import { useAppStore } from '../store/appStore'
import { useToastStore } from '../store/toastStore'
import ExpenseFormPage from './ExpenseFormPage'

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  scanReceipt: vi.fn(),
}))
vi.mock('../lib/compressImage', () => ({
  compressImage: vi.fn().mockResolvedValue('data:image/jpeg;base64,AAAA'),
  dataUrlBytes: () => 3,
}))

const scan = vi.mocked(scanReceipt)
const payment = (p: Partial<ScannedPayment>): ScannedPayment => ({
  merchant: '흑돼지집',
  amount: '48000',
  currency: 'KRW',
  date: '2026-11-20',
  category: '식비',
  confident: true,
  ...p,
})

function renderForm(url = '/groups/g_jeju/expenses/new') {
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="groups/:groupId/expenses/new" element={<ExpenseFormPage />} />
        <Route path="groups/:groupId/expenses/:expenseId" element={<ExpenseFormPage />} />
      </Routes>
      <ToastHost />
    </MemoryRouter>,
  )
}

const upload = () =>
  userEvent.upload(
    document.querySelector('input[type=file]') as HTMLInputElement,
    new File(['x'], 'r.jpg', { type: 'image/jpeg' }),
  )
const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value
const toast = () => useToastStore.getState().message
/** 지출이 하나도 없는 새 그룹 (KRW) */
const newEmptyGroup = async () => (await useAppStore.getState().createGroup('빈 그룹')).id
const currencyOf = (groupId: string) => useAppStore.getState().groups.find((g) => g.id === groupId)?.currency

beforeEach(async () => {
  scan.mockReset()
  useToastStore.setState({ message: null })
  await resetMockData()
  useAppStore.setState({ status: 'idle' })
  await useAppStore.getState().init()
})

afterEach(cleanup)

describe('11 지출 폼: 영수증 인식', () => {
  it('결제 1건이면 금액·항목명·날짜·카테고리를 채우고 확인을 부탁한다', async () => {
    scan.mockResolvedValue({ payments: [payment({ category: '액티비티' })] })
    renderForm()
    await upload()
    await waitFor(() => expect(value('사용 금액')).toBe('48000'))
    expect(value('항목명')).toBe('흑돼지집')
    expect(value('사용 날짜')).toBe('2026-11-20')
    expect(screen.getByRole('radio', { name: '액티비티' }).getAttribute('aria-checked')).toBe('true')
    expect(toast()).toContain('맞는지 확인해주세요')
  })

  it('먼저 입력한 칸은 덮어쓰지 않는다', async () => {
    scan.mockResolvedValue({ payments: [payment({})] })
    renderForm()
    await userEvent.type(screen.getByLabelText('항목명'), '저녁')
    await upload()
    await waitFor(() => expect(value('사용 금액')).toBe('48000'))
    expect(value('항목명')).toBe('저녁')
  })

  it('결제가 여러 건이면 목록에서 고른 것으로 채운다', async () => {
    scan.mockResolvedValue({
      payments: [payment({ merchant: '편의점', amount: '3500' }), payment({ merchant: '주유소', amount: '60000', category: '교통' })],
    })
    renderForm()
    await upload()
    await userEvent.click(await screen.findByRole('button', { name: /주유소/ }))
    expect(value('사용 금액')).toBe('60000')
    expect(value('항목명')).toBe('주유소')
    expect(screen.queryByRole('button', { name: /편의점/ })).toBeNull()
  })

  it('지출이 있는 그룹에서 통화가 다르면 묻지 않고, 금액을 비워 두고 그룹 통화로 적어 달라고 한다', async () => {
    scan.mockResolvedValue({ payments: [payment({ merchant: 'Ralphs', amount: '14.59', currency: 'USD' })] })
    renderForm()
    await upload()
    await waitFor(() => expect(value('항목명')).toBe('Ralphs'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(value('사용 금액')).toBe('')
    expect(toast()).toBe('통화가 달라 금액은 비워뒀어요. 원화로 입력해주세요')
  })

  it('지출이 없는 그룹에서 통화가 다르면 그룹 통화를 바꿀지 묻고, 바꾸면 금액까지 채운다', async () => {
    scan.mockResolvedValue({ payments: [payment({ merchant: 'Ralphs', amount: '14.59', currency: 'USD' })] })
    const groupId = await newEmptyGroup()
    renderForm(`/groups/${groupId}/expenses/new`)
    await upload()
    const dialog = await screen.findByRole('dialog', { name: '달러 결제예요' })
    expect(dialog.textContent).toContain('달러로 바꿀까요')
    await userEvent.click(screen.getByRole('button', { name: '달러로 바꾸기' }))
    await waitFor(() => expect(value('사용 금액')).toBe('14.59'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(currencyOf(groupId)).toBe('USD')
    expect(toast()).toBe('통화를 달러로 바꾸고 채웠어요')
  })

  it('통화를 바꾸지 않기로 하면 그대로 두고 금액은 비운다', async () => {
    scan.mockResolvedValue({ payments: [payment({ merchant: 'Ralphs', amount: '14.59', currency: 'USD' })] })
    const groupId = await newEmptyGroup()
    renderForm(`/groups/${groupId}/expenses/new`)
    await upload()
    await userEvent.click(await screen.findByRole('button', { name: '그대로 두기' }))
    await waitFor(() => expect(value('항목명')).toBe('Ralphs'))
    expect(value('사용 금액')).toBe('')
    expect(currencyOf(groupId)).toBe('KRW')
    expect(toast()).toBe('통화가 달라 금액은 비워뒀어요. 원화로 입력해주세요')
  })

  it('찾은 결제가 없거나 실패해도 사진은 첨부되고, 직접 입력을 안내한다', async () => {
    scan.mockResolvedValue({ payments: [] })
    renderForm()
    await upload()
    await waitFor(() => expect(toast()).toContain('직접 입력해주세요'))
    expect(screen.getByAltText('영수증 미리보기')).toBeTruthy()

    scan.mockRejectedValue(new Error('오늘은 사진 인식을 더 쓸 수 없어요'))
    await upload()
    await waitFor(() => expect(toast()).toBe('오늘은 사진 인식을 더 쓸 수 없어요'))
  })

  it('사진 칸이 금액보다 위에 있다', () => {
    renderForm()
    const fileInput = document.querySelector('input[type=file]')!
    const amount = screen.getByLabelText('사용 금액')
    expect(fileInput.compareDocumentPosition(amount) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('먼저 적은 금액과 사진 금액이 다르면 금액은 그대로 두고 알린다', async () => {
    scan.mockResolvedValue({ payments: [payment({})] })
    renderForm()
    await userEvent.type(screen.getByLabelText('사용 금액'), '45000')
    await upload()
    await waitFor(() => expect(value('항목명')).toBe('흑돼지집'))
    expect(value('사용 금액')).toBe('45000')
    expect(toast()).toContain('사진 금액(₩48,000)이 입력한 금액과 달라요')
  })

  it('네 칸을 모두 직접 입력했으면 인식하지 않고 사진만 첨부한다', async () => {
    renderForm()
    await userEvent.type(screen.getByLabelText('사용 금액'), '45000')
    await userEvent.type(screen.getByLabelText('항목명'), '저녁')
    await userEvent.clear(screen.getByLabelText('사용 날짜'))
    await userEvent.type(screen.getByLabelText('사용 날짜'), '2026-11-20')
    await userEvent.click(screen.getByRole('radio', { name: '식비' }))
    await upload()
    await waitFor(() => expect(screen.getByAltText('영수증 미리보기')).toBeTruthy())
    expect(scan).not.toHaveBeenCalled()
  })

  it('지출 수정 화면에서는 사진만 바꾸고 인식하지 않는다', async () => {
    const expenseId = useAppStore.getState().groups.find((g) => g.id === 'g_jeju')!.expenses[0].id
    renderForm(`/groups/g_jeju/expenses/${expenseId}`)
    await upload()
    await waitFor(() => expect(screen.getByAltText('영수증 미리보기')).toBeTruthy())
    expect(scan).not.toHaveBeenCalled()
  })
})
