// 사진 → 결제 건 목록. Claude Haiku에 정해진 JSON 형식으로 받는다 (index.ts가 쓴다).
import Anthropic from 'npm:@anthropic-ai/sdk@1.14.0'
import { zodOutputFormat } from 'npm:@anthropic-ai/sdk@1.14.0/helpers/zod'
import { z } from 'npm:zod@4.6.7'

export const MODEL = 'claude-haiku-5-5'

const Payment = z.strictObject({
  merchant: z
    .string()
    .describe(
      '가게/상대방 이름을 사람이 부르는 대로 정리. 지점번호(#119)·도시·주(LOS ANGELES CA)·카드사 표기는 빼고, 대소문자와 아포스트로피를 바로잡기. 예: "TRADER JOE S #119 LOS ANGELES CA" → "Trader Joe\'s"',
    ),
  amount: z.string().describe('실제로 결제된 금액, 숫자와 소수점만 (예: "36.26", "39400"). 잔액·상품 단가 아님'),
  currency: z.enum(['KRW', 'USD', 'OTHER']),
  date: z.string().nullable().describe('YYYY-MM-DD. 화면에 날짜가 없으면 null'),
  category: z.enum(['숙소', '식비', '교통', '액티비티', '쇼핑', '기타']),
  confident: z.boolean().describe('금액·날짜를 확실히 읽었으면 true'),
})
export const Result = z.strictObject({ payments: z.array(Payment) })

export const prompt = (today: string) => `이 이미지는 여행 경비 정산 앱에 지출을 등록하려고 올린 영수증 또는 결제 내역(카드·은행 앱) 캡처입니다.
결제 건을 모두 뽑아 주세요. 영수증 한 장은 한 건입니다(품목별로 나누지 않음).
- amount는 실제로 결제된 금액. 카드/은행 내역의 잔액(보통 작은 회색 숫자), 주문 페이지의 상품 단가와 헷갈리지 마세요. 영수증은 최종 합계(취소된 항목 반영).
- 결제 금액이 화면에 없으면(주문 상세·장바구니 등) 그 건은 넣지 마세요.
- 연도가 안 보이면 오늘(${today}) 기준으로 가장 최근의 그 날짜. 날짜가 아예 없으면 null.
- category: 식당·카페·술집·마트·편의점·식료품 → 식비, 택시·버스·기차·항공·주유·주차·렌트 → 교통, 호텔·숙박 → 숙소, 투어·입장권·체험 → 액티비티, 옷·기념품·온라인 쇼핑 → 쇼핑, 그 외 → 기타.
- 영수증이나 결제 내역이 아니면 payments를 빈 배열로.`

export type ScanResult = z.infer<typeof Result>

/** 거절(refusal)이나 형식에 안 맞는 응답이면 빈 목록 */
export async function extractPayments(
  anthropic: Anthropic,
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif',
  base64: string,
  today: string,
): Promise<ScanResult> {
  const response = await anthropic.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    output_config: { format: zodOutputFormat(Result), effort: 'low' },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
          { type: 'text', text: prompt(today) },
        ],
      },
    ],
  })
  if (response.stop_reason === 'refusal' || !response.parsed_output) {
    console.warn('[scan-receipt] no result', response.stop_reason)
    return { payments: [] }
  }
  return response.parsed_output
}
