import { useMemo, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom'
import Button from '../components/common/Button'
import ConfirmSheet from '../components/common/ConfirmSheet'
import fields from '../components/common/Field.module.css'
import { BackIcon, CameraIcon, CheckIcon } from '../components/common/icons'
import { CATEGORY_COLORS } from '../domain/constants'
import { checkSplit, customSharesFromExpense, finalizeParticipants, prefillShares } from '../domain/expenseForm'
import { splitEqual } from '../domain/settlement'
import { CATEGORIES, SPLIT_TYPES } from '../domain/types'
import type {
  AmountByMember,
  Category,
  ExpenseInput,
  ExpenseWithParticipants,
  GroupDetail,
  SplitType,
} from '../domain/types'
import type { Currency } from '../domain/currency'
import { allowsDecimals, formatMoney, parseMoneyInput, toMoneyInput, UNIT_LABEL } from '../domain/currency'
import { allTouched, canSwitchToPaymentCurrency, CURRENCY_NAME, fillFromPayment, paymentLabel, scanMessage } from '../domain/receiptScan'
import type { ScannedPayment, TouchedFields } from '../domain/receiptScan'
import { scanReceipt } from '../api'
import { RECEIPT_SCAN_FAILED } from '../api/errors'
import { compressImage, dataUrlBytes } from '../lib/compressImage'
import { todayIso } from '../lib/format'
import { paths } from '../routes/paths'
import { useAppStore } from '../store/appStore'
import { useCurrentGroup, useGroupView } from '../store/hooks'
import { showToast } from '../store/toastStore'
import styles from './ExpenseFormPage.module.css'

const SPLIT_LABELS: Record<SplitType, string> = { equal: '균등', ratio: '비율', amount: '금액' }
/** 영수증 사진 용량 제한 (사진은 줄여서 저장하지만, 줄이지 못한 원본은 이 크기까지만. 목업은 localStorage에 저장하므로 작게 제한) */
const MAX_RECEIPT_BYTES = 2 * 1024 * 1024

/** 11. 지출 추가 / 수정 — 같은 화면을 재사용하며 :expenseId가 있으면 수정 모드. */
export default function ExpenseFormPage() {
  const { groupId = '', expenseId } = useParams()
  const group = useCurrentGroup()

  if (!group) return <Navigate to={paths.groups} replace />
  const editing = expenseId ? group.expenses.find((e) => e.id === expenseId) : undefined
  // 이미 삭제됐거나 없는 지출을 수정하려는 경우
  if (expenseId && !editing) return <Navigate to={paths.groupExpenses(groupId)} replace />

  return <ExpenseForm key={editing?.id ?? 'new'} group={group} editing={editing} />
}

function ExpenseForm({ group, editing }: { group: GroupDetail; editing: ExpenseWithParticipants | undefined }) {
  // 금액 표시는 그룹 통화로 (₩12,000 / $12.34)
  const money = (minor: number) => formatMoney(minor, group.currency)
  const navigate = useNavigate()
  const addExpense = useAppStore((s) => s.addExpense)
  const editExpense = useAppStore((s) => s.editExpense)
  const removeExpense = useAppStore((s) => s.removeExpense)
  const setGroupCurrency = useAppStore((s) => s.setGroupCurrency)
  const { nameOf, me, isMe, isPending } = useGroupView(group)

  const currency = group.currency
  const [amountText, setAmountText] = useState(editing ? toMoneyInput(editing.amount, currency) : '')
  const [title, setTitle] = useState(editing?.title ?? '')
  const [spentAt, setSpentAt] = useState(editing?.spentAt ?? todayIso())
  const [category, setCategory] = useState<Category>(editing?.category ?? '식비')
  const [receipt, setReceipt] = useState<string | null>(editing?.receiptImageUrl ?? null)
  const [paidBy, setPaidBy] = useState(editing?.paidBy ?? me?.id ?? group.members[0].id)
  const [splitType, setSplitType] = useState<SplitType>(editing?.splitType ?? 'equal')
  const [participantIds, setParticipantIds] = useState<string[]>(
    editing ? editing.participants.map((p) => p.memberId) : group.members.map((m) => m.id),
  )
  // 비율/금액 입력칸의 원문. 숫자로 바로 바꾸면 입력 중에 칸을 비울 수 없어서 문자열로 들고 있음
  const [shareTexts, setShareTexts] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      Object.entries(editing ? customSharesFromExpense(editing) : {}).map(([id, v]) => [
        id,
        editing?.splitType === 'amount' ? toMoneyInput(v, currency) : String(v),
      ]),
    ),
  )
  const [submitting, setSubmitting] = useState(false)
  // 영수증 인식: 읽는 중 표시, 결제가 여러 건이면 고를 목록. 사용자가 직접 바꾼 칸은 인식 결과로 덮어쓰지 않는다
  const [scanning, setScanning] = useState(false)
  const [scanChoices, setScanChoices] = useState<ScannedPayment[]>([])
  const touched = useRef<TouchedFields>({ amount: false, title: false, spentAt: false, category: false })
  // 읽는 중에 사진을 다시 고르면 앞선 결과는 버린다
  const scanSeq = useRef(0)

  // 입력칸은 사람이 읽는 금액(12.34), 계산·저장은 최소 단위 정수(1234센트). KRW는 둘이 같다
  const amount = parseMoneyInput(amountText, currency)

  // 입력 원문 → 숫자. 금액은 최소 단위 정수로 바꾸고(KRW 원, USD 센트), 비율(%)은 소수 허용.
  const customShares = useMemo<AmountByMember>(
    () =>
      Object.fromEntries(
        participantIds.map((id) => {
          const text = shareTexts[id] ?? ''
          return [id, splitType === 'amount' ? parseMoneyInput(text, currency) : parseFloat(text) || 0]
        }),
      ),
    [participantIds, shareTexts, splitType, currency],
  )

  const equalShares = useMemo(() => splitEqual(amount, participantIds), [amount, participantIds])
  const split = checkSplit(splitType, amount, participantIds, customShares)
  const canSubmit = amount > 0 && title.trim().length > 0 && spentAt !== '' && participantIds.length > 0 && split.ok

  function fillShares(mode: SplitType, ids: string[]) {
    if (mode === 'equal') return
    const prefilled = prefillShares(mode, amount, ids)
    setShareTexts(
      Object.fromEntries(
        Object.entries(prefilled).map(([id, v]) => [id, mode === 'amount' ? toMoneyInput(v, currency) : String(v)]),
      ),
    )
  }

  function pickSplitType(mode: SplitType) {
    setSplitType(mode)
    fillShares(mode, participantIds)
  }

  function toggleParticipant(memberId: string) {
    const selected = participantIds.includes(memberId)
    if (selected && participantIds.length === 1) {
      showToast('최소 1명은 선택되어야 해요')
      return
    }
    // 그룹 멤버 순서를 유지해서 저장 순서가 일정하게
    const next = group.members
      .map((m) => m.id)
      .filter((id) => (id === memberId ? !selected : participantIds.includes(id)))
    setParticipantIds(next)
    fillShares(splitType, next)
  }

  async function onReceiptChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    // 휴대폰 사진은 줄여서 쓴다. 줄이지 못하면(지원 안 되는 형식) 원본을 2MB까지만 받는다
    const image = (await compressImage(file)) ?? (await readAsDataUrl(file))
    if (!image) {
      showToast('사진을 불러오지 못했어요. 다시 시도해주세요')
      return
    }
    if (dataUrlBytes(image) > MAX_RECEIPT_BYTES) {
      showToast('사진 용량이 너무 커요. 2MB 이하로 골라주세요')
      return
    }
    setReceipt(image)
    setScanChoices([])
    // 새 지출일 때만 사진을 읽어 칸을 채운다 (수정할 때는 이미 채워져 있으므로 사진만 바꾼다).
    // 네 칸을 모두 직접 입력했으면 채울 게 없으므로 부르지 않는다 (비용·하루 횟수 아끼기)
    if (!editing && !allTouched(touched.current)) void scan(image)
    else {
      scanSeq.current++ // 진행 중이던 이전 사진의 인식 결과는 버린다
      setScanning(false)
    }
  }

  async function scan(image: string) {
    const seq = ++scanSeq.current
    setScanning(true)
    try {
      const { payments } = await scanReceipt(group.id, image, todayIso())
      if (seq !== scanSeq.current) return
      if (payments.length === 0) showToast('사진에서 결제 금액을 찾지 못했어요. 직접 입력해주세요')
      else if (payments.length === 1) applyPayment(payments[0])
      else setScanChoices(payments)
    } catch (error) {
      if (seq !== scanSeq.current) return
      showToast(error instanceof Error ? error.message : RECEIPT_SCAN_FAILED)
    } finally {
      if (seq === scanSeq.current) setScanning(false)
    }
  }

  // 결제 통화가 그룹 통화와 다를 때: 아직 지출이 없는 그룹이면 그룹 통화를 사진 통화로 바꿀지 시트로 묻는다.
  // 지출이 있으면 통화를 바꿀 수 없으니 금액을 비워 두고 그룹 통화로 적어 달라고 한다 (scanMessage)
  const [currencyAsk, setCurrencyAsk] = useState<(ScannedPayment & { currency: Currency }) | null>(null)

  function applyPayment(payment: ScannedPayment) {
    setScanChoices([])
    if (canSwitchToPaymentCurrency(payment, currency, group.expenses.length, touched.current)) setCurrencyAsk(payment)
    else fillForm(payment, currency)
  }

  async function switchCurrency(payment: ScannedPayment & { currency: Currency }) {
    setCurrencyAsk(null)
    try {
      await setGroupCurrency(group.id, payment.currency)
    } catch {
      // 그 사이 다른 사람이 지출을 추가한 경우 등 — 바꾸지 못했으면 금액을 비워 두는 쪽으로
      fillForm(payment, currency)
      return
    }
    fillForm(payment, payment.currency)
    showToast(`통화를 ${CURRENCY_NAME[payment.currency]}로 바꾸고 채웠어요`)
  }

  function keepCurrency(payment: ScannedPayment) {
    setCurrencyAsk(null)
    fillForm(payment, currency)
  }

  function fillForm(payment: ScannedPayment, fillCurrency: Currency) {
    const fill = fillFromPayment(payment, fillCurrency, touched.current, amount)
    if (fill.amountText !== undefined) setAmountText(fill.amountText)
    if (fill.title !== undefined) setTitle(fill.title)
    if (fill.spentAt !== undefined) setSpentAt(fill.spentAt)
    if (fill.category !== undefined) setCategory(fill.category)
    showToast(scanMessage(fill, fillCurrency))
  }

  async function submit() {
    if (!canSubmit || submitting) return
    setSubmitting(true)
    const input: ExpenseInput = {
      groupId: group.id,
      paidBy,
      title: title.trim(),
      amount,
      category,
      receiptImageUrl: receipt,
      splitType,
      spentAt,
      participants: finalizeParticipants(splitType, amount, participantIds, customShares),
    }
    try {
      if (editing) await editExpense(editing.id, input)
      else await addExpense(input)
      showToast(editing ? '지출이 수정되었습니다' : '지출이 등록되었습니다')
      navigate(paths.groupExpenses(group.id))
    } catch (error) {
      showToast(error instanceof Error ? error.message : '저장하지 못했어요')
      setSubmitting(false)
    }
  }

  async function remove() {
    if (!editing) return
    if (!window.confirm('이 지출을 삭제할까요?')) return
    try {
      await removeExpense(editing.id)
      showToast('지출이 삭제되었습니다')
      navigate(paths.groupExpenses(group.id))
    } catch (error) {
      showToast(error instanceof Error ? error.message : '삭제하지 못했어요')
    }
  }

  const memberLabel = (memberId: string) => {
    const member = group.members.find((m) => m.id === memberId)!
    return `${nameOf(memberId)}${isMe(memberId) ? ' (나)' : ''}${isPending(member) ? ' (대기중)' : ''}`
  }

  // 새 지출: 사진 칸을 맨 위에 둔다 — 사진부터 올리면 아래 칸이 채워지고, 안 쓰면 그냥 아래 칸을 입력한다.
  // 수정: 칸이 이미 채워져 있으므로 사진은 첨부일 뿐 → 카테고리 아래에 둔다
  const scanChoiceList = scanChoices.length > 0 && (
    <div className={styles.scanChoices} role="group" aria-label="사진에서 찾은 결제">
      <p className={styles.scanHint}>결제가 {scanChoices.length}건 보여요. 이번에 넣을 하나를 골라주세요</p>
      {scanChoices.map((p, i) => (
        <button key={i} type="button" className={styles.scanChoice} onClick={() => applyPayment(p)}>
          {paymentLabel(p)}
        </button>
      ))}
    </div>
  )

  // 새 지출: 화면 맨 위의 "사진으로 채우기" 카드 — 사진부터 올리면 아래 칸이 채워지고, 안 쓰면 그냥 아래 칸을 입력한다
  const scanCard = (
    <div className={styles.scanArea}>
      <label className={receipt && !scanning ? `${styles.scanCard} ${styles.scanCardDone}` : styles.scanCard}>
        {receipt ? (
          <img src={receipt} alt="영수증 미리보기" className={styles.scanThumb} />
        ) : (
          <span className={styles.scanIcon}>
            <CameraIcon size={22} />
          </span>
        )}
        <span className={styles.scanText} aria-live="polite">
          <strong>{scanning ? '사진을 읽는 중이에요…' : receipt ? '사진 첨부됨' : '사진으로 채우기'}</strong>
          <span>
            {scanning
              ? '금액·날짜를 찾고 있어요'
              : receipt
                ? '다른 사진으로 바꾸려면 누르세요'
                : '영수증·결제 내역 사진을 올리면 금액·날짜를 채워드려요'}
          </span>
        </span>
        <input type="file" accept="image/*" onChange={onReceiptChange} />
      </label>
      {scanChoiceList}
    </div>
  )

  // 수정: 칸이 이미 채워져 있으므로 사진은 첨부일 뿐 → 카테고리 아래에 둔다
  const receiptField = (
    <>
      <div className={fields.label}>영수증 사진 (선택)</div>
      <label className={styles.upload}>
        {receipt && <img src={receipt} alt="영수증 미리보기" className={styles.preview} />}
        <span>{receipt ? '사진이 첨부되었어요 · 다시 선택하려면 누르세요' : '눌러서 사진 첨부하기'}</span>
        <input type="file" accept="image/*" onChange={onReceiptChange} />
      </label>
    </>
  )

  return (
    <div className={styles.page}>
      {/* 헤더 back: 입력 중인 내용은 저장하지 않고 08로 복귀 */}
      <div className={styles.topbar}>
        <Link to={paths.groupExpenses(group.id)} className={styles.back} aria-label="지출 내역으로">
          <BackIcon size={14} />
        </Link>
        <h1 className={styles.title}>{editing ? '지출 수정' : '지출 추가'}</h1>
      </div>

      <div className={styles.body}>
        {!editing && scanCard}

        <label className={`${fields.label} ${fields.required}`} htmlFor="ex-amount">
          사용 금액
        </label>
        <input
          id="ex-amount"
          aria-required="true"
          className={`${fields.input} num`}
          type="number"
          inputMode={allowsDecimals(currency) ? 'decimal' : 'numeric'}
          min={0}
          step={allowsDecimals(currency) ? '0.01' : '1'}
          placeholder={allowsDecimals(currency) ? '0.00' : '0'}
          value={amountText}
          onChange={(e) => {
            touched.current.amount = true
            setAmountText(e.target.value)
          }}
        />

        <label className={`${fields.label} ${fields.required}`} htmlFor="ex-title">
          항목명
        </label>
        <input
          id="ex-title"
          aria-required="true"
          className={fields.input}
          type="text"
          placeholder="예) 흑돼지 저녁식사"
          value={title}
          onChange={(e) => {
            touched.current.title = true
            setTitle(e.target.value)
          }}
        />

        <label className={`${fields.label} ${fields.required}`} htmlFor="ex-date">
          사용 날짜
        </label>
        <input
          id="ex-date"
          aria-required="true"
          className={fields.input}
          type="date"
          value={spentAt}
          onChange={(e) => {
            touched.current.spentAt = true
            setSpentAt(e.target.value)
          }}
        />

        <div className={fields.label}>카테고리</div>
        <div className={styles.chips} role="radiogroup" aria-label="카테고리">
          {CATEGORIES.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={c === category}
              className={c === category ? `${styles.chip} ${styles.chipOn}` : styles.chip}
              style={c === category ? { background: CATEGORY_COLORS[c], borderColor: CATEGORY_COLORS[c] } : undefined}
              onClick={() => {
                touched.current.category = true
                setCategory(c)
              }}
            >
              {c}
            </button>
          ))}
        </div>

        {editing && receiptField}

        <label className={fields.label} htmlFor="ex-payer">
          결제자
        </label>
        <select id="ex-payer" className={fields.select} value={paidBy} onChange={(e) => setPaidBy(e.target.value)}>
          {group.members.map((m) => (
            <option key={m.id} value={m.id}>
              {memberLabel(m.id)}
            </option>
          ))}
        </select>

        <div className={fields.label}>나누기 방식</div>
        <div className={styles.toggle} role="radiogroup" aria-label="나누기 방식">
          {SPLIT_TYPES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={mode === splitType}
              className={mode === splitType ? `${styles.opt} ${styles.optOn}` : styles.opt}
              onClick={() => pickSplitType(mode)}
            >
              {SPLIT_LABELS[mode]}
            </button>
          ))}
        </div>

        <div className={fields.label}>
          <span className={fields.required}>함께 사용한 인원</span> <span className={fields.hint}>(일부만 선택 가능)</span>
        </div>
        <div className={styles.people}>
          {group.members.map((m) => {
            const on = participantIds.includes(m.id)
            return (
              <div key={m.id} className={styles.person}>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  className={styles.check}
                  onClick={() => toggleParticipant(m.id)}
                >
                  <span className={on ? `${styles.box} ${styles.boxOn}` : styles.box}>
                    {on && <CheckIcon size={11} stroke="#fff" />}
                  </span>
                  <span className={styles.personName}>{memberLabel(m.id)}</span>
                </button>
                <div className={styles.share}>
                  {splitType === 'equal' ? (
                    <span className={on ? `${styles.readonly} num` : `${styles.readonly} ${styles.off}`}>
                      {on ? money(equalShares[m.id] ?? 0) : '—'}
                    </span>
                  ) : (
                    <span className={styles.shareInput}>
                      <input
                        className={`${styles.shareField} num`}
                        type="number"
                        inputMode="decimal"
                        aria-label={`${nameOf(m.id)} ${splitType === 'ratio' ? '비율' : '금액'}`}
                        disabled={!on}
                        value={on ? (shareTexts[m.id] ?? '0') : '0'}
                        onChange={(e) => setShareTexts((prev) => ({ ...prev, [m.id]: e.target.value }))}
                      />
                      <span className={styles.unit}>{splitType === 'ratio' ? '%' : UNIT_LABEL[currency]}</span>
                    </span>
                  )}
                </div>
              </div>
            )
          })}
        </div>

        {/* 비율/금액 모드: 합계가 목표값과 맞는지 실시간 안내 (일치=초록, 불일치=붉은색) */}
        {splitType !== 'equal' && (
          <div className={split.ok ? `${styles.summary} ${styles.ok}` : `${styles.summary} ${styles.bad}`} role="status">
            합계 {splitType === 'ratio' ? `${split.sum}%` : money(split.sum)} /{' '}
            {splitType === 'ratio' ? `${split.target}%` : money(split.target)}
          </div>
        )}

        <div className={styles.actions}>
          <Button disabled={!canSubmit || submitting} onClick={submit}>
            {editing ? '저장하기' : '지출 등록하기'}
          </Button>
        </div>

        {editing && (
          <div className={styles.remove}>
            <button type="button" className={styles.removeLink} onClick={remove}>
              이 지출 삭제하기
            </button>
          </div>
        )}
      </div>
      {currencyAsk && (
        <ConfirmSheet
          title={`${CURRENCY_NAME[currencyAsk.currency]} 결제예요`}
          message={`이 그룹의 통화를 ${CURRENCY_NAME[currencyAsk.currency]}로 바꿀까요?\n지출이 생기면 통화는 다시 바꿀 수 없어요.`}
          confirmLabel={`${CURRENCY_NAME[currencyAsk.currency]}로 바꾸기`}
          cancelLabel="그대로 두기"
          onConfirm={() => void switchCurrency(currencyAsk)}
          onCancel={() => keepCurrency(currencyAsk)}
        />
      )}
    </div>
  )
}

function readAsDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}
