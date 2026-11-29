// 영수증·결제 내역 사진 인식 결과(Edge Function scan-receipt)와, 그 결과를 지출 폼에 채우는 규칙.
// 인식은 제안일 뿐이다 — 사용자가 이미 손댄 칸은 덮어쓰지 않고, 저장은 사용자가 확인한 뒤에 한다.
import type { Currency } from './currency'
import { formatMoney, parseMoneyInput, toMoneyInput } from './currency'
import { CATEGORIES } from './types'
import type { Category } from './types'

/** 사진에서 읽은 결제 한 건 */
export interface ScannedPayment {
  merchant: string
  /** 숫자만 적힌 금액 글자 ("36.26", "39400") */
  amount: string
  currency: Currency | 'OTHER'
  /** YYYY-MM-DD, 사진에 없으면 null */
  date: string | null
  category: Category
  /** 금액·날짜를 확실히 읽었는지 */
  confident: boolean
}

export interface ReceiptScan {
  payments: ScannedPayment[]
}

/** 폼에서 사용자가 직접 바꾼 칸 */
export interface TouchedFields {
  amount: boolean
  title: boolean
  spentAt: boolean
  category: boolean
}

/** 폼에 채울 값. 없는 키는 그대로 둔다 */
export interface ScanFill {
  amountText?: string
  title?: string
  spentAt?: string
  category?: Category
  /** 결제 통화가 그룹 통화와 달라서 금액을 비워 둠 */
  currencyMismatch: boolean
  /** 사용자가 먼저 적은 금액이 사진 금액과 다를 때 사진 금액(최소 단위). 덮어쓰지 않고 알리기만 한다 */
  amountDiffers?: number
}

/** 네 칸을 모두 직접 입력했으면 인식할 필요가 없다 (사진만 첨부) */
export function allTouched(touched: TouchedFields): boolean {
  return touched.amount && touched.title && touched.spentAt && touched.category
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** 인식된 결제 한 건을 폼 값으로. 사용자가 손댄 칸과 그룹 통화와 다른 금액은 건너뛴다 */
/** currentAmount: 폼에 지금 적힌 금액(최소 단위) — 사용자가 먼저 적은 금액과 사진 금액을 비교하는 데 쓴다 */
export function fillFromPayment(
  payment: ScannedPayment,
  groupCurrency: Currency,
  touched: TouchedFields,
  currentAmount = 0,
): ScanFill {
  const fill: ScanFill = { currencyMismatch: false }

  const minor = payment.currency === groupCurrency ? parseMoneyInput(payment.amount, groupCurrency) : 0
  if (!touched.amount) {
    if (payment.currency !== groupCurrency) fill.currencyMismatch = true
    else if (minor > 0) fill.amountText = toMoneyInput(minor, groupCurrency)
  } else if (minor > 0 && currentAmount > 0 && minor !== currentAmount) {
    fill.amountDiffers = minor
  }
  const title = payment.merchant.trim()
  if (!touched.title && title) fill.title = title
  if (!touched.spentAt && payment.date && ISO_DATE.test(payment.date)) fill.spentAt = payment.date
  if (!touched.category && CATEGORIES.includes(payment.category)) fill.category = payment.category
  return fill
}

/** 문장에 넣는 통화 이름 ("달러로", "원화로") */
export const CURRENCY_NAME: Record<Currency, string> = { KRW: '원화', USD: '달러' }

/**
 * 사진의 결제 통화로 그룹 통화를 바꾸자고 물어볼지. 지출이 하나도 없을 때만 바꿀 수 있고(set_group_currency),
 * 앱이 다루는 통화(KRW·USD)여야 하며, 사용자가 금액을 먼저 적었으면 그 금액의 뜻이 바뀌므로 묻지 않는다.
 */
export function canSwitchToPaymentCurrency(
  payment: ScannedPayment,
  groupCurrency: Currency,
  expenseCount: number,
  touched: TouchedFields,
): payment is ScannedPayment & { currency: Currency } {
  return payment.currency !== 'OTHER' && payment.currency !== groupCurrency && expenseCount === 0 && !touched.amount
}

const FIELD_LABELS: [keyof ScanFill, string][] = [
  ['amountText', '금액'],
  ['title', '항목명'],
  ['spentAt', '날짜'],
  ['category', '카테고리'],
]

/**
 * 채운 결과를 알리는 토스트 문구. 토스트는 잠깐 떴다 사라지므로 가장 중요한 한 가지만 짧게 말한다:
 * 통화가 달라 비운 금액 > 입력한 금액과 다른 사진 금액 > 채운 칸
 */
export function scanMessage(fill: ScanFill, groupCurrency: Currency): string {
  if (fill.currencyMismatch) return `통화가 달라 금액은 비워뒀어요. ${CURRENCY_NAME[groupCurrency]}로 입력해주세요`
  if (fill.amountDiffers !== undefined) return `사진 금액(${formatMoney(fill.amountDiffers, groupCurrency)})이 입력한 금액과 달라요`
  const filled = FIELD_LABELS.filter(([key]) => fill[key] !== undefined).map(([, label]) => label)
  if (filled.length === 0) return '사진을 첨부했어요'
  if (filled.length === FIELD_LABELS.length) return '사진 내용을 채웠어요. 맞는지 확인해주세요'
  // 을/를: 마지막 칸 이름의 받침으로 (금액·항목명 → 을, 날짜·카테고리 → 를)
  const last = filled[filled.length - 1]
  return `${filled.join('·')}${last === '금액' || last === '항목명' ? '을' : '를'} 채웠어요. 맞는지 확인해주세요`
}

/** 결제가 여러 건일 때 고르는 목록에 보여줄 한 줄: "11/27 · Trader Joe's · $27.54" */
export function paymentLabel(payment: ScannedPayment): string {
  const date = payment.date && ISO_DATE.test(payment.date) ? `${Number(payment.date.slice(5, 7))}/${Number(payment.date.slice(8, 10))} · ` : ''
  const amount =
    payment.currency === 'KRW'
      ? `${Number(payment.amount).toLocaleString('en-US')}원`
      : payment.currency === 'USD'
        ? `$${payment.amount}`
        : payment.amount
  return `${date}${payment.merchant} · ${amount}`
}
