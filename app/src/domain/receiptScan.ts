// 영수증·결제 내역 사진 인식 결과(Edge Function scan-receipt)와, 그 결과를 지출 폼에 채우는 규칙.
// 인식은 제안일 뿐이다 — 사용자가 이미 손댄 칸은 덮어쓰지 않고, 저장은 사용자가 확인한 뒤에 한다.
import type { Currency } from './currency'
import { parseMoneyInput, toMoneyInput } from './currency'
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
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** 인식된 결제 한 건을 폼 값으로. 사용자가 손댄 칸과 그룹 통화와 다른 금액은 건너뛴다 */
export function fillFromPayment(payment: ScannedPayment, groupCurrency: Currency, touched: TouchedFields): ScanFill {
  const fill: ScanFill = { currencyMismatch: false }

  if (!touched.amount) {
    if (payment.currency !== groupCurrency) {
      fill.currencyMismatch = true
    } else {
      const minor = parseMoneyInput(payment.amount, groupCurrency)
      if (minor > 0) fill.amountText = toMoneyInput(minor, groupCurrency)
    }
  }
  const title = payment.merchant.trim()
  if (!touched.title && title) fill.title = title
  if (!touched.spentAt && payment.date && ISO_DATE.test(payment.date)) fill.spentAt = payment.date
  if (!touched.category && CATEGORIES.includes(payment.category)) fill.category = payment.category
  return fill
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
