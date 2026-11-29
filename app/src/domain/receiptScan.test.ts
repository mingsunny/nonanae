import { describe, expect, it } from 'vitest'
import { fillFromPayment, paymentLabel } from './receiptScan'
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

describe('paymentLabel', () => {
  it('날짜 · 가게 · 금액', () => {
    expect(paymentLabel({ ...bristol, merchant: "Trader Joe's", amount: '27.54', date: '2026-11-27' })).toBe(
      "11/27 · Trader Joe's · $27.54",
    )
    expect(paymentLabel({ ...bristol, merchant: '쿠팡', amount: '39400', currency: 'KRW', date: null })).toBe('쿠팡 · 39,400원')
  })
})
