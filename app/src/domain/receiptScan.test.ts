import { describe, expect, it } from 'vitest'
import { allTouched, canSwitchToPaymentCurrency, fillFromPayment, paymentLabel, scanMessage } from './receiptScan'
import type { ScannedPayment, TouchedFields } from './receiptScan'

const untouched: TouchedFields = { amount: false, title: false, spentAt: false, category: false }
const bristol: ScannedPayment = {
  merchant: 'Bristol Farms',
  amount: '36.26',
  currency: 'USD',
  date: '2026-11-16',
  category: '식비',
  confident: true,
}

describe('fillFromPayment', () => {
  it('손대지 않은 칸을 모두 채운다 (USD는 소수 그대로)', () => {
    expect(fillFromPayment(bristol, 'USD', untouched)).toEqual({
      amountText: '36.26',
      title: 'Bristol Farms',
      spentAt: '2026-11-16',
      category: '식비',
      currencyMismatch: false,
    })
  })

  it('KRW 금액', () => {
    const coupang: ScannedPayment = { ...bristol, merchant: '쿠팡', amount: '39400', currency: 'KRW', category: '쇼핑' }
    expect(fillFromPayment(coupang, 'KRW', untouched).amountText).toBe('39400')
  })

  it('사용자가 바꾼 칸은 덮어쓰지 않는다', () => {
    const fill = fillFromPayment(bristol, 'USD', { amount: true, title: true, spentAt: false, category: false })
    expect(fill.amountText).toBeUndefined()
    expect(fill.title).toBeUndefined()
    expect(fill.spentAt).toBe('2026-11-16')
  })

  it('그룹 통화와 다르면 금액은 비우고 알린다. 나머지는 채운다', () => {
    const fill = fillFromPayment(bristol, 'KRW', untouched)
    expect(fill.amountText).toBeUndefined()
    expect(fill.currencyMismatch).toBe(true)
    expect(fill.title).toBe('Bristol Farms')
  })

  it('알 수 없는 통화도 금액을 채우지 않는다', () => {
    expect(fillFromPayment({ ...bristol, currency: 'OTHER' }, 'USD', untouched).currencyMismatch).toBe(true)
  })

  it('날짜가 없거나 형식이 틀리면 날짜는 그대로', () => {
    expect(fillFromPayment({ ...bristol, date: null }, 'USD', untouched).spentAt).toBeUndefined()
    expect(fillFromPayment({ ...bristol, date: '11/16/26' }, 'USD', untouched).spentAt).toBeUndefined()
  })

  it('금액을 못 읽었으면(0, 글자) 채우지 않는다', () => {
    expect(fillFromPayment({ ...bristol, amount: '' }, 'USD', untouched).amountText).toBeUndefined()
    expect(fillFromPayment({ ...bristol, amount: 'abc' }, 'USD', untouched).amountText).toBeUndefined()
  })
})

describe('먼저 직접 입력한 뒤 사진을 올릴 때', () => {
  const all: TouchedFields = { amount: true, title: true, spentAt: true, category: true }

  it('네 칸을 모두 입력했으면 인식하지 않는다', () => {
    expect(allTouched(all)).toBe(true)
    expect(allTouched({ ...all, category: false })).toBe(false)
  })

  it('입력한 금액이 사진 금액과 다르면 덮어쓰지 않고 사진 금액을 알려준다', () => {
    const fill = fillFromPayment(bristol, 'USD', { ...untouched, amount: true }, 3000)
    expect(fill.amountText).toBeUndefined()
    expect(fill.amountDiffers).toBe(3626)
    expect(fillFromPayment(bristol, 'USD', { ...untouched, amount: true }, 3626).amountDiffers).toBeUndefined()
  })
})

describe('scanMessage', () => {
  it('네 칸을 다 채우면 "사진 내용을 채웠어요"', () => {
    expect(scanMessage(fillFromPayment(bristol, 'USD', untouched), 'USD')).toBe('사진 내용을 채웠어요. 맞는지 확인해주세요')
  })

  it('일부만 채우면 채운 칸 이름을 말한다 (을/를)', () => {
    const titleTyped = fillFromPayment(bristol, 'USD', { ...untouched, title: true, category: true })
    expect(scanMessage(titleTyped, 'USD')).toBe('금액·날짜를 채웠어요. 맞는지 확인해주세요')
    const onlyTitle = fillFromPayment(bristol, 'USD', { amount: true, title: false, spentAt: true, category: true })
    expect(scanMessage(onlyTitle, 'USD')).toBe('항목명을 채웠어요. 맞는지 확인해주세요')
  })

  it('금액이 다르면 함께 알린다', () => {
    const fill = fillFromPayment(bristol, 'USD', { ...untouched, amount: true, title: true, category: true }, 3000)
    expect(scanMessage(fill, 'USD')).toBe('날짜를 채웠어요. 사진 금액($36.26)이 입력한 금액과 달라요. 맞는지 확인해주세요')
  })

  it('통화가 다르면 그룹 통화로 바꾼 금액을 적어 달라고 한다', () => {
    expect(scanMessage(fillFromPayment(bristol, 'KRW', untouched), 'KRW')).toBe(
      '항목명·날짜·카테고리를 채웠어요. 결제 통화(달러)가 그룹 통화(원화)와 달라 금액은 비워뒀어요. 원화로 바꾼 금액을 입력해주세요',
    )
    expect(scanMessage(fillFromPayment({ ...bristol, currency: 'OTHER' }, 'USD', { ...untouched, title: true, spentAt: true, category: true }), 'USD')).toBe(
      '결제 통화가 그룹 통화(달러)와 달라 금액은 비워뒀어요. 달러로 바꾼 금액을 입력해주세요',
    )
  })

  it('채운 게 없으면 첨부만 알린다', () => {
    expect(scanMessage({ currencyMismatch: false }, 'USD')).toBe('사진을 첨부했어요. 채울 빈 칸은 없었어요')
  })
})

describe('paymentLabel', () => {
  it('날짜 · 가게 · 금액', () => {
    expect(paymentLabel({ ...bristol, merchant: "Trader Joe's", amount: '27.54', date: '2026-11-27' })).toBe(
      "11/27 · Trader Joe's · $27.54",
    )
    expect(paymentLabel({ ...bristol, merchant: '쿠팡', amount: '39400', currency: 'KRW', date: null })).toBe('쿠팡 · 39,400원')
  })
})

describe('canSwitchToPaymentCurrency', () => {
  it('지출이 없는 그룹에서 통화가 다를 때만 묻는다', () => {
    expect(canSwitchToPaymentCurrency(bristol, 'KRW', 0, untouched)).toBe(true)
    expect(canSwitchToPaymentCurrency(bristol, 'KRW', 1, untouched)).toBe(false)
    expect(canSwitchToPaymentCurrency(bristol, 'USD', 0, untouched)).toBe(false)
    expect(canSwitchToPaymentCurrency({ ...bristol, currency: 'OTHER' }, 'KRW', 0, untouched)).toBe(false)
    // 금액을 먼저 적었으면 그 금액의 뜻이 바뀌므로 묻지 않는다
    expect(canSwitchToPaymentCurrency(bristol, 'KRW', 0, { ...untouched, amount: true })).toBe(false)
  })
})
