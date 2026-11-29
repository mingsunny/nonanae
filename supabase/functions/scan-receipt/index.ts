// 영수증·결제 내역 사진 → 결제 건 목록 (가게명, 금액, 통화, 날짜, 카테고리). 지출 폼(11)이 칸을 채우는 데 쓴다.
//   1) 로그인 사용자(게스트 포함)이고 그 그룹의 멤버인지 확인
//   2) 하루 사용 횟수 확인 (claim_receipt_scan, 20261128000000_receipt_scan_limit.sql)
//   3) Claude Haiku에 사진을 보내 정해진 JSON 형식으로 받는다 (extract.ts)
// 사진과 인식 결과는 저장하지 않는다 (사진 첨부 저장은 지출 등록이 따로 한다).
//
// 배포: supabase functions deploy scan-receipt        (JWT 확인 켠 채로 — 로그인한 사람만 부른다)
// 비밀값: supabase secrets set ANTHROPIC_API_KEY=...    SUPABASE_URL·SUPABASE_ANON_KEY는 기본 제공
import Anthropic from 'npm:@anthropic-ai/sdk@1.14.0'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { extractPayments } from './extract.ts'
/** 한 사람이 24시간에 쓸 수 있는 인식 횟수 */
const DAILY_LIMIT = 30
/** 앱이 긴 변 1600px JPEG로 줄여 보내므로 보통 수백 KB. 그보다 훨씬 크면 거절 */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024
const IMAGE_DATA_URL = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json(405, { error: 'method not allowed' })

  const authorization = req.headers.get('Authorization')
  if (!authorization) return json(401, { error: '로그인이 필요해요' })

  let body: { groupId?: unknown; image?: unknown; today?: unknown }
  try {
    body = await req.json()
  } catch {
    return json(400, { error: '요청 형식이 올바르지 않아요' })
  }
  const { groupId, image } = body
  if (typeof groupId !== 'string' || typeof image !== 'string') return json(400, { error: '요청 형식이 올바르지 않아요' })
  const match = image.match(IMAGE_DATA_URL)
  if (!match) return json(400, { error: '사진 형식을 읽을 수 없어요 (JPG·PNG만 돼요)' })
  const [, mediaType, base64] = match
  if ((base64.length * 3) / 4 > MAX_IMAGE_BYTES) return json(413, { error: '사진 용량이 너무 커요' })
  const today =
    typeof body.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.today) ? body.today : new Date().toISOString().slice(0, 10)

  // 요청한 사람의 권한(RLS)으로 DB를 본다
  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  })

  // 그룹 멤버만 그 그룹의 행을 읽을 수 있다(groups_select 정책) → 읽히면 멤버
  const { data: group, error: groupError } = await supabase.from('groups').select('id').eq('id', groupId).maybeSingle()
  if (groupError) {
    console.error('[scan-receipt] group check', groupError.code, groupError.message)
    return json(500, { error: '영수증을 읽지 못했어요. 직접 입력해주세요' })
  }
  if (!group) return json(403, { error: '이 그룹의 멤버만 쓸 수 있어요' })

  const { data: allowed, error: claimError } = await supabase.rpc('claim_receipt_scan', { p_daily_limit: DAILY_LIMIT })
  if (claimError) {
    // SQL(20261128000000_receipt_scan_limit.sql)을 아직 실행하지 않은 경우 포함 — 횟수를 셀 수 없으면 부르지 않는다
    console.error('[scan-receipt] claim', claimError.code, claimError.message)
    return json(503, { error: '사진 인식은 서버 준비 중이에요. 직접 입력해주세요' })
  }
  if (!allowed) return json(429, { error: '오늘은 사진 인식을 더 쓸 수 없어요. 직접 입력해주세요' })

  try {
    const anthropic = new Anthropic() // ANTHROPIC_API_KEY (Supabase secret)
    const result = await extractPayments(anthropic, mediaType as 'image/jpeg', base64, today)
    return json(200, result)
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) {
      return json(503, { error: '지금 사진 인식이 몰려 있어요. 잠시 후 다시 시도하거나 직접 입력해주세요' })
    }
    if (err instanceof Anthropic.APIError) console.error('[scan-receipt] anthropic', err.status, err.message)
    else console.error('[scan-receipt]', err instanceof Error ? err.message : err)
    return json(502, { error: '영수증을 읽지 못했어요. 직접 입력해주세요' })
  }
})
