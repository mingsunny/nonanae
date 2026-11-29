-- 영수증 사진 인식(Edge Function scan-receipt)의 하루 사용 횟수 제한.
-- 인식은 유료 API(Anthropic)를 부르므로, 한 사람이 24시간에 쓸 수 있는 횟수를 막아 비용 남용을 막는다.
-- 남기는 것은 "누가 언제 인식을 썼는지"뿐이고(사진·결과는 저장하지 않음), 2일이 지난 기록은 누군가 다음에 인식을 쓸 때 함께 지운다. 탈퇴하면 바로 지워진다(on delete cascade).
--
-- 앱과의 순서: 이 SQL 전에 함수가 배포되면 함수가 "서버 준비 중"으로 거절한다(인식만 안 되고 지출 등록은 그대로).

create table if not exists public.receipt_scans (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists receipt_scans_user_time on public.receipt_scans (user_id, created_at);

-- 정책 없이 RLS만 켠다 → 앱에서 직접 읽거나 쓸 수 없고, 아래 함수로만 기록한다
alter table public.receipt_scans enable row level security;

-- 인식 한 번을 "사용"으로 기록한다. 24시간 안에 p_daily_limit번을 이미 썼으면 false (기록하지 않음).
-- 로그인 사용자(게스트 익명 세션 포함)만 부를 수 있다.
create or replace function public.claim_receipt_scan(p_daily_limit int) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  used int;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;

  -- 2일 지난 기록은 누구 것이든 정리한다 (횟수 계산에는 24시간만 필요)
  delete from public.receipt_scans where created_at < now() - interval '2 days';

  select count(*) into used from public.receipt_scans
   where user_id = auth.uid() and created_at > now() - interval '24 hours';
  if used >= p_daily_limit then return false; end if;

  insert into public.receipt_scans (user_id) values (auth.uid());
  return true;
end;
$$;

revoke all on function public.claim_receipt_scan(int) from public, anon;
grant execute on function public.claim_receipt_scan(int) to authenticated;
