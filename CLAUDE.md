# 노나내 (nonanae)

여행·모임 비용을 나누는 웹앱. 웹 링크로 배포 (토스 미니앱은 보류).

- `app/` — React 19 + Vite + TypeScript. `npm test`, `npm run lint`, `npm run build` (모두 `app/`에서)
- `supabase/migrations/` — DB SQL, `supabase/functions/` — Edge Functions
- `docs/spec/` — 화면별 명세, `PLAN-*.md` — 기획 문서
- 앱은 `main`에 머지되면 Vercel이 자동 배포한다. **Supabase는 자동 배포되지 않는다** (SQL·함수·설정을 손으로 적용).

## Supabase 작업을 맡았다면

**`docs/supabase-todo.md`를 처음부터 순서대로 따른다.** 그 문서가 기준이다. 지켜야 할 것:

- 먼저 1번 확인 SQL(읽기만 함)로 무엇이 적용됐는지 보고, `false`인 것만 표 순서대로 실행한다. 순서가 정해진 것(4는 3 다음, 7은 6 다음, 9는 7 다음)을 지킨다.
- 읽기만 하는 SQL이 아니면 실행 전에 사람에게 무엇을 하는지 말하고 확인을 받는다. 운영 DB다.
- `scan-receipt` 함수는 SQL 11과 API 키 등록을 마친 뒤 바로 배포해도 된다. 처리방침의 Anthropic 국외 이전 조항 시행일은 2026-12-05지만, 아직 실제 사용자가 없어 그 전에 배포해도 된다고 기획자가 결정했다(2026-11-28).
- `ANTHROPIC_API_KEY`는 Supabase secret에만 넣는다. 채팅·터미널 출력·커밋·`VITE_` 환경변수에 키 값을 남기지 않는다. 키는 사람이 직접 입력하게 한다.
- 함수는 `--no-verify-jwt` 없이 배포한다 (로그인한 사람만 부를 수 있어야 함).
- 끝나면 `docs/supabase-todo.md`의 확인 항목대로 점검하고, 적용한 것을 그 문서에 반영한다.
