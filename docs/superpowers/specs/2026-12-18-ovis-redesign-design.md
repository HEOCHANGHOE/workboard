# Work Board 개편과 Ovis 연결 설계 (2026-12-18)

## 1. 목적

- Work Board를 Ovis(herdr 기반 코딩 에이전트 화면) 안에서 쓴다. 에이전트 작업과 업무 관리를 한 화면에서 한다.
- 업무 입력과 정리를 최대한 Claude에게 맡긴다. 지금 앱 안의 AI 정리는 Claude API 키(구독과 별도 결제)가 있어야 돌아가는데, Ovis 안의 Claude Code는 구독으로 돌아가므로 이 경로를 주 경로로 삼는다.
- 기능과 디자인을 전반적으로 검토해 고친다. 11월에 미뤄 둔 시각 개선을 이번에 한다.

사용자가 승인한 안 (12/18 00:38):

1. Ovis 연결: Work Board를 Ovis의 에이전트 옆 패널에 띄우고, Ovis의 Claude Code에게 말하면 Work Board에 바로 반영. 새 업무는 바로 등록, 기존 업무 수정·삭제는 지금처럼 "반영"을 눌러야 적용.
2. 기능 검토: 탭을 직접 써 보며 겹치는 기능·버그·번거로운 입력을 표로 정리, 바로 고칠 수 있는 것은 수정.
3. 디자인: 홈을 "오늘 할 일 + 빠른 입력" 중심으로, 색·글꼴·간격 통일, Ovis와 어울리는 다크 모드, 데스크톱·패널·휴대폰 폭 확인.

작업은 `ovis-redesign` 브랜치에만 올린다. `main`(= 운영 주소 즉시 반영)은 건드리지 않는다.

## 2. 목표 / 비목표 / 실패 조건

목표

- Ovis의 Claude Code(또는 Codex)가 Work Board 데이터를 읽고, 업무·회의록·운영노트를 추가하거나 수정 제안을 남길 수 있다.
- Ovis 패널(좁은 폭, iframe)에서 Work Board가 보기 좋고 로그인도 된다.
- 다크 모드가 모든 탭에서 깨지지 않는다. 시스템 설정을 따르고 직접 바꿀 수도 있다.
- 홈 첫 화면에서 빠른 입력, Claude 제안, 오늘 할 일이 바로 보인다.

비목표

- 에이전트가 Work Board 화면을 마우스로 조작하는 방식.
- 데이터 저장 구조(스냅샷 동기화) 변경.
- Edge Function(API 키 경로) 제거. 남겨 두되 선택 사항으로 둔다.

실패 조건 (동작해도 실패로 본다)

- 에이전트가 사용자 확인 없이 기존 업무를 고치거나 지운다.
- 연결 키가 저장소, URL, 로그에 남는다.
- 기존 사용자의 동기화 데이터가 사라지거나 덮어써진다.
- 운영 중인 main이 사용자 확인 없이 바뀐다.

## 3. 제약

- 앱은 빌드 없는 정적 파일 (GitHub Pages). 새 의존성 없이 간다.
- 데이터는 사용자별 스냅샷 1행 + 8초 주기 동기화. 스냅샷을 서버에서 직접 고치면 동기화 병합 로직과 부딪친다.
- Ovis 패널은 "이 PC가 띄운 웹 페이지(localhost)"만 패널에 연다. 다른 사이트는 새 탭으로 열린다. 그래서 패널용으로는 localhost에서 Work Board를 띄워야 한다.
- 패널은 iframe일 가능성이 높다. Google 로그인 페이지는 iframe 안에서 열리지 않는다.
- Supabase SQL 실행, Redirect URL 추가는 사용자가 대시보드에서 해야 한다. 이 작업 환경에서는 Supabase에 접근할 수 없다.
- 모든 업무 변경은 `WorkBoardApp.addTasks / patchTask / removeTasks`를 거쳐야 변경 이력이 남는다.

## 4. 검토한 방식

### 4-1. 에이전트가 데이터를 쓰는 길

| 방식 | 장점 | 단점 |
|---|---|---|
| A. Supabase에 "받은 편지함" 테이블을 두고, 에이전트는 개인 연결 키로 RPC 호출. 앱이 받은 항목을 꺼내 적용 | 기존 동기화와 안 부딪침. 모든 변경이 앱의 기존 경로를 거쳐 이력이 남음. PC·휴대폰 어디서 열어도 반영. GitHub 피드 토큰과 같은 검증된 방식 | 사용자가 SQL을 한 번 실행해야 함 |
| B. 서버 RPC가 스냅샷을 직접 수정 | 앱이 꺼져 있어도 즉시 반영 | 8초 동기화와 충돌, 병합 보호 로직을 우회, 이력 누락 |
| C. 로컬 서버가 파일로 주고받음 | Supabase 변경 없음 | 그 PC에서 패널이 열려 있을 때만 동작 |

선택: A. 확인이 필요한 변경(수정·완료·삭제·운영노트)은 받은 편지함에 "제안"으로 남고, 앱의 홈 "Claude 제안" 카드에서 반영/무시를 누른다. 새 업무·새 회의록은 바로 적용하고 되돌리기를 준다 (v2.7.0 빠른 입력과 같은 규칙).

### 4-2. 패널에 띄우는 길

| 방식 | 장점 | 단점 |
|---|---|---|
| A. `wb serve`가 운영 사이트를 localhost:4173으로 그대로 중계 | 로컬 복제본 불필요, 항상 최신 | 처음 한 번 패널 안에서 로그인 필요 |
| B. 로컬 저장소 폴더를 띄움 | 오프라인 개발에 좋음 | 사용자가 저장소를 받아 둬야 함 |

선택: A를 기본으로, `--dir`로 B도 지원. 로그인은 iframe 안에서는 팝업 창으로 Google 로그인을 하고 결과를 `postMessage`로 패널에 넘긴다. 일반 탭에서는 지금 방식 그대로.

## 5. 설계

### 5-1. Supabase (supabase-schema.sql 끝에 추가, 여러 번 실행해도 안전)

- `work_board_agent_tokens(token_hash text pk, user_id uuid, label text, created_at, last_used_at, revoked_at)` — 해시만 저장. RLS로 본인 행만 조회 가능, 직접 쓰기 불가.
- `work_board_agent_inbox(id uuid pk, user_id, kind text, payload jsonb, status text, created_at, claimed_at, resolved_at, note text)` — status: `new` → `pending`(확인 대기) → `applied` / `dismissed`. RLS: 승인된 본인만 조회·수정·삭제.
- RPC (security definer, 토큰 해시로 사용자 확인)
  - `work_board_agent_read(p_token)` → 본인 스냅샷 data, updated_at, 아직 처리 안 된 받은 편지함 항목.
  - `work_board_agent_submit(p_token, p_items jsonb)` → 항목 1~50개 저장, 종류·크기 검사 (항목당 20KB, 회의록 원문 제외).
- RPC (로그인 사용자용)
  - `work_board_create_agent_token(p_token_hash, p_label)` / `work_board_revoke_agent_token(p_token_hash)` / 목록은 RLS select.
  - `work_board_claim_agent_items()` → `new` 항목을 원자적으로 `pending`으로 바꾸며 반환 (기기 두 대가 동시에 적용하지 않도록).
- 항목 종류: `create_task`, `update_task`, `complete_task`, `delete_task`, `add_note`, `create_meeting`.

### 5-2. CLI `tools/ovis/wb.mjs` (Node 18+ / Bun, 의존성 없음)

- 설정: `~/.workboard/agent.json` (권한 600) — 토큰, Supabase URL, anon key. 키는 표준입력으로 받는다 (`wb login` 실행 후 붙여넣기). 명령줄 인자로 받지 않는다 (셸 기록에 남음).
- 명령: `login`, `status`, `today`, `list`, `projects`, `show <id>`, `add`, `update`, `done`, `delete`, `note`, `meeting`, `inbox`, `week`, `serve`.
- 쓰기 명령은 `--json`으로 여러 건을 한 번에 받을 수 있다. 사람이 읽기 좋은 출력이 기본, `--json` 출력도 지원.
- `serve`: localhost 전용으로 4173 포트에 Work Board를 띄운다. 기본은 운영 사이트 중계, `--dir <폴더>`면 로컬 파일.

### 5-3. Claude Code 스킬 `tools/ovis/skill/SKILL.md`

- 언제 쓰는지: 사용자가 업무 등록·정리·완료·회의록·주간보고를 말할 때.
- 규칙: 먼저 `wb today`/`wb list`로 현재 상태를 읽고, 사용자의 말을 구조화해 `wb add` 등으로 보낸다. 날짜는 절대 날짜로. 기존 업무 변경은 "제안"으로 들어가며 Work Board에서 반영을 눌러야 한다고 알려 준다.
- 설치 스크립트 `tools/ovis/install.sh`가 `~/.workboard/`에 CLI를, `~/.claude/skills/workboard/`(있으면 `~/.codex/skills/workboard/`도)에 스킬을 놓는다.

### 5-4. 앱

- `agent-inbox.js` (신규): 로그인·동기화 때와 30초마다 `claim` → 항목 검증 → 새 업무/회의록은 즉시 적용(토스트 + 되돌리기), 나머지는 홈 "Claude 제안" 카드에 표시. 반영/무시 결과를 서버에 기록.
- `관리 > Ovis 연결` 모달: 연결 키 만들기(브라우저에서 랜덤 생성 → 해시만 서버 저장 → 원문은 한 번만 표시), 목록, 끊기, 설치 명령 안내.
- 로그인: iframe 안이면 팝업 로그인 + `postMessage`로 세션 전달 (`event.origin` 검사).
- 회의록 모듈에 외부에서 회의를 추가하는 함수 공개.

### 5-5. 디자인

- 토큰 정리: 라이트/다크 두 벌의 색 토큰. 하드코딩된 흰색·회색을 토큰으로 교체.
- 다크 모드: `시스템 / 라이트 / 다크` 선택 (헤더). 기본은 시스템. 기존 숨은 tweaks 패널의 다크 스위치를 이것으로 대체.
- 헤더: 근무 시간 막대를 한 줄로 줄이고, 좁은 폭에서는 출퇴근 버튼만 남긴다.
- 탭: 가로 스크롤 + 활성 탭 자동 보이기.
- 홈 순서: 빠른 입력 → Claude 제안 → 오늘 할 일 → 마감 임박/지연 → 현황(지표·차트). 직접 입력 폼은 접어 둔다(한 번 펼치면 기억).
- 패널 폭(≤600px): 한 열, 행 간격 축소, 마감 임박/지연 세로 배치.

### 5-6. 기능 검토

- 결과는 `docs/review-2026-12.md`: 탭별 발견 사항, 심각도, 조치(이번에 고침/제안), 근거.

## 6. 남은 것 (사용자 확인 필요)

- Supabase SQL 실행, Redirect URL에 `http://localhost:4173/**` 추가.
- 브랜치 확인 후 main 합치기.
- Ovis 설정에서 웹 링크를 패널로 열도록 지정 (Settings → File viewer → Web links).

## 7. 빌더가 판단할 것

- 세부 마크업·CSS 수치, CLI 출력 형식, 테스트 구성.
