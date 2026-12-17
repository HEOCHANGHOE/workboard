# Work Board Ovis 연결·개편 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> 실행 방식: 사용자가 밤새 무인 진행을 승인했고 자리에 없으므로 Native(이 세션에서 직접 구현, 마지막에 전체 검토)로 진행한다.

**Goal:** Ovis 안의 Claude Code가 Work Board를 읽고 쓰게 하고, Ovis 패널·다크 모드·좁은 폭에 맞게 화면을 개편한다.

**Architecture:** Supabase에 받은 편지함 테이블과 토큰 검증 RPC를 추가하고, 의존성 없는 CLI(`tools/ovis/wb.mjs`)가 이를 호출한다. 앱은 새 모듈 `agent-inbox.js`로 받은 항목을 기존 `WorkBoardApp` 경로로 적용한다. 화면은 기존 CSS 토큰을 라이트/다크 두 벌로 정리하고 홈 순서를 바꾼다.

**Tech Stack:** 정적 HTML/CSS/JS, Supabase(Postgres RLS + RPC), Node 18+/Bun ESM CLI, jsdom 스모크 테스트, Playwright 화면 확인.

**Spec:** `docs/superpowers/specs/2026-12-18-ovis-redesign-design.md`

## Global Constraints

- 새 런타임 의존성 금지. 앱은 빌드 없는 정적 파일 유지.
- 작업은 `ovis-redesign` 브랜치에만 푸시. `main` 푸시 금지.
- 업무 변경은 반드시 `WorkBoardApp.addTasks / patchTask / removeTasks / appendProjectNote` 경유.
- 새 업무·새 회의록은 즉시 적용 + 되돌리기, 수정·완료·삭제·운영노트는 "반영" 클릭 후 적용.
- 연결 키 원문은 저장소·URL·서버에 남기지 않는다. 서버에는 SHA-256 hex만.
- CLI 설정 파일 `~/.workboard/agent.json`, 권한 600. `serve`는 127.0.0.1에만 바인딩, 기본 포트 4173.
- SQL은 여러 번 실행해도 안전해야 한다 (`if not exists`, `create or replace`, `drop policy if exists`).
- 받은 편지함 항목 종류: `create_task`, `update_task`, `complete_task`, `delete_task`, `add_note`, `create_meeting`. 한 번에 1~50개, 항목 payload 20,000바이트 이하.
- 화면 문구는 한국어, 기존 용어(업무, 운영노트, 반영, 되돌리기) 유지.
- 수정한 JS/CSS는 `index.html`의 `?v=` 값 갱신, `config.js` appVersion `2.9.0`.

## Review Focus

- SQL을 아직 실행하지 않았거나 로그인 안 한 상태: 앱은 오류 없이 받은 편지함 기능만 꺼지고, CLI는 "Supabase에 SQL을 먼저 실행하세요" 류의 한국어 안내를 낸다. → Task 5, Task 2 테스트.
- 잘못된 항목(모르는 종류, 빈 업무명, 잘못된 날짜, 너무 큰 payload): 서버가 거절하고, 서버를 우회해 들어와도 앱은 무시·기록만 한다. → Task 1, Task 5 테스트.
- 기기 두 대가 동시에 열려 있을 때 같은 항목이 두 번 적용되지 않는다. → Task 1(claim) 테스트, Task 5에서 claim 결과만 적용.
- 이미 지워진 업무에 대한 수정 제안: 반영 시 "업무를 찾을 수 없음"으로 무시 처리, 오류 없음. → Task 5 테스트.
- 기존 숨은 tweaks의 `dark: true`가 저장된 사용자: 새 테마 설정으로 넘어가 다크로 보인다. → Task 7 테스트.

---

### Task 1: Supabase 받은 편지함·연결 키·RPC

**Files:**
- Modify: `supabase-schema.sql` (끝에 "Agent bridge" 절 추가)
- Test: `tests/agent-sql.test.sh` (임베디드 Postgres가 있으면 실행, 없으면 건너뜀 표시)

**Interfaces:**
- Produces:
  - `work_board_agent_read(p_token text) returns jsonb` → `{ data, updated_at, inbox: [{id, kind, status, created_at}] }`
  - `work_board_agent_submit(p_token text, p_items jsonb) returns jsonb` → `{ accepted: n, ids: [uuid] }`
  - `work_board_create_agent_token(p_token_hash text, p_label text) returns void`
  - `work_board_revoke_agent_token(p_token_hash text) returns void`
  - `work_board_claim_agent_items() returns setof work_board_agent_inbox`
  - `work_board_resolve_agent_item(p_id uuid, p_status text, p_note text) returns void` (`applied`/`dismissed`/`pending`)
  - 토큰 오류 시 `errcode 28000`, 메시지 `invalid agent token`.

- [ ] Step 1: 스텁 `auth.uid()`·`anon/authenticated` 역할로 스키마 전체를 적용하는 테스트 스크립트 작성 (토큰 생성 → submit 2건 → claim이 2건 반환 → 두 번째 claim은 0건 → read가 data 반환 → 잘못된 토큰 28000 → kind `drop_table` 거절 → 21KB payload 거절).
- [ ] Step 2: 실행해 실패 확인.
- [ ] Step 3: SQL 구현. 토큰 해시는 `encode(sha256(convert_to(p_token,'UTF8')),'hex')`, `last_used_at` 갱신, 철회된 토큰 거절.
- [ ] Step 4: 테스트 통과 확인.
- [ ] Step 5: 커밋.

### Task 2: CLI 기반과 읽기 명령

**Files:**
- Create: `tools/ovis/wb.mjs`, `tools/ovis/lib.mjs`
- Test: `tests/wb-cli.test.mjs` (`fetch`를 가짜로 바꿔 검증), `package.json` test에 추가

**Interfaces:**
- Produces (lib.mjs): `loadConfig(home): {token, supabaseUrl, anonKey}`, `saveConfig(home, cfg)`, `rpc(cfg, name, args, fetchImpl): Promise<any>`, `normalizeItem(kind, input, today): {kind, payload}` (검증 실패 시 `Error` 한국어 메시지), `priorityLabel(task, now)`, `formatTaskLine(task, now)`, `run(argv, io): Promise<number>` (io = `{stdin, stdout, stderr, home, fetch, now}`).
- 명령: `login`(stdin), `status`, `today`, `list [--project] [--status] [--json]`, `projects`, `show <id>`, `inbox`, `week`.

- [ ] Step 1: 테스트 작성 — `login`이 stdin 토큰을 600 권한 파일로 저장, `today`가 마감 지난 것·오늘 마감·진행중을 우선순위 순으로 출력, RPC 404(함수 없음) 시 "SQL을 먼저 실행" 안내와 종료코드 2, 잘못된 토큰 시 "연결 키가 올바르지 않습니다".
- [ ] Step 2: 실패 확인.
- [ ] Step 3: 구현. 우선순위는 앱 규칙과 같게: 점수 = 영향도·긴급도·연결도 + 마감 근접 가산.
- [ ] Step 4: 통과 확인. Step 5: 커밋.

### Task 3: CLI 쓰기 명령

**Files:**
- Modify: `tools/ovis/wb.mjs`, `tools/ovis/lib.mjs`
- Test: `tests/wb-cli.test.mjs`

**Interfaces:**
- Consumes: Task 2 `normalizeItem`, `rpc`.
- 명령: `add --name --project --due YYYY-MM-DD --time HH:MM --channel --impact 1-3 --urgency 1-3 --status --desc` 또는 `add --json <파일|->`(배열), `update <id> [필드]`, `done <id> [--outcome]`, `delete <id> --reason`, `note <프로젝트> [--progress --next --issue --memo --state 정상|주의|지연|보류]`, `meeting --json <파일|->`.
- payload 규칙: 날짜 `YYYY-MM-DD`, 시간 `HH:MM`, 채널은 앱 목록(`웍스, 메일, 전화, 회의, 구두, 기타`), 상태는 `미진행, 진행중, 대기, 완료`.

- [ ] Step 1: 테스트 — `add --json`으로 3건이 한 번의 submit으로 감, 잘못된 날짜는 전송 없이 종료코드 1, `done`은 `complete_task`로, `meeting`은 요약·결정·액션아이템 길이 제한 적용.
- [ ] Step 2~5: 실패 확인 → 구현 → 통과 → 커밋.

### Task 4: `serve`, 설치 스크립트, 스킬

**Files:**
- Modify: `tools/ovis/wb.mjs` (`serve`)
- Create: `tools/ovis/install.sh`, `tools/ovis/skill/SKILL.md`
- Test: `tests/wb-cli.test.mjs` (serve가 127.0.0.1에 뜨고 `--dir` 파일을 돌려주며 `..` 경로 탈출을 막는지)

- [ ] Step 1: 테스트 → Step 2: 실패 → Step 3: 구현 (중계 모드는 `https://heochanghoe.github.io/workboard/` 기준, 응답 캐시 5분, 실패 시 마지막 캐시) → Step 4: `sh -n install.sh`와 테스트 통과 → Step 5: 커밋.

### Task 5: 앱 받은 편지함 모듈

**Files:**
- Create: `agent-inbox.js`
- Modify: `meetings.js` (`window.WorkBoardMeetings.addMeeting(meeting) -> meeting|null` 공개), `index.html` (홈 "Claude 제안" 카드 자리, 스크립트 태그), `style.css`
- Test: `tests/smoke.js` (가짜 클라이언트로 claim 결과 주입)

**Interfaces:**
- Consumes: Task 1 RPC 이름, `WorkBoardApp.addTasks/patchTask/removeTasks/appendProjectNote`, `WorkBoardCloud.getClient/isReady`.
- Produces: `window.WorkBoardAgentInbox = { poll(): Promise<number>, pending(): Item[], apply(id), dismiss(id) }`.

- [ ] Step 1: 테스트 — create_task 2건은 바로 업무 목록에 생기고 토스트가 뜬다; 되돌리기가 두 건을 지운다; update_task는 카드에만 보이고 반영 전에는 업무가 안 바뀐다; 반영하면 바뀌고 resolve가 `applied`로 호출된다; 없는 업무 대상 제안은 "찾을 수 없음"과 함께 `dismissed`; 모르는 종류는 무시; 클라이언트 없음(로그인 전)이면 poll이 0을 반환하고 오류 없음.
- [ ] Step 2~5.

### Task 6: Ovis 연결 모달과 패널 로그인

**Files:**
- Create: `ovis-connect.js`
- Modify: `cloud-sync.js` (iframe이면 팝업 로그인, 팝업 복귀 페이지 처리), `index.html` (관리 메뉴에 "Ovis 연결")
- Test: `tests/smoke.js`

**Interfaces:**
- Produces: 키 생성 `crypto.getRandomValues` 32바이트 → base64url 43자, 해시는 `crypto.subtle.digest('SHA-256')` hex. 메시지 형식 `{type:'wb-auth', access_token, refresh_token}`, `event.origin === location.origin`만 수락.

- [ ] Step 1: 테스트 — 키 만들기가 해시만 RPC로 보내고 원문은 화면에 한 번 보임; 다른 origin의 wb-auth 메시지는 무시; 같은 origin 메시지는 `setSession` 호출.
- [ ] Step 2~5.

### Task 7: 디자인 — 테마 토큰, 다크 모드, 헤더·탭·홈

**Files:**
- Modify: `style.css`, `index.html`, `edit-mode.js`(→ 테마 설정 `wb_theme`: `system|light|dark`, 기존 `wb_tweaks_v22.dark` 이전), `app.js`(직접 입력 접기 상태)
- Test: `tests/smoke.js` + Playwright 캡처(데스크톱 1440, 패널 520, 휴대폰 390 × 라이트/다크)

- [ ] Step 1: 테스트 — 테마 선택이 `html[data-theme]`를 바꾸고 저장; 기존 dark tweak 사용자는 dark로 시작; 직접 입력 접기 상태 기억; 홈 섹션 순서(빠른 입력 → Claude 제안 → 오늘 할 일).
- [ ] Step 2~4: 구현 후 캡처를 직접 보고 깨진 곳 수정.
- [ ] Step 5: 커밋.

### Task 8: 기능 검토와 수정

**Files:**
- Create: `docs/review-2026-12.md`
- Modify: 발견된 버그가 있는 파일
- Test: 수정마다 `tests/smoke.js`에 재현 테스트

- [ ] Step 1: Playwright로 탭별 주요 흐름(등록·빠른수정·상태변경·필터·리포트 저장·회의록 저장·프로젝트 운영 추가·근무 기록) 실행, 콘솔 오류 수집.
- [ ] Step 2: 발견 사항 표 작성 (탭, 내용, 심각도, 조치).
- [ ] Step 3: 바로 고칠 것마다 실패 테스트 → 수정 → 통과 → 커밋.

### Task 9: 문서와 마무리

**Files:**
- Create: `OVIS.md` (설치·연결 키·Supabase 설정·패널 설정·사용 예)
- Modify: `README.md`, `DEPLOY.md`, `config.js`(2.9.0), `index.html`(`?v=`)

- [ ] Step 1: 문서 작성, `npm test` 전부 통과, 캡처 최종본 확인.
- [ ] Step 2: 전체 브랜치 검토(독립된 눈으로 diff 읽기), 지적 사항 수정.
- [ ] Step 3: `ovis-redesign` 브랜치 푸시.
