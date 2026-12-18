# Ovis 연결 안내 (v2.9.0)

Ovis에서 돌아가는 Claude Code·Codex가 Work Board를 읽고, 업무·회의록·운영노트를 보내게 하는 방법입니다.
Ovis는 herdr 위에서 코딩 에이전트를 채팅처럼 보여 주는 앱이고, 기본 주소는 `http://127.0.0.1:7317`입니다.

## 동작 방식

```
Ovis의 Claude Code ──(wb 명령, 연결 키)──▶ Supabase 받은 편지함 ──▶ Work Board 앱
                    ◀──────── 업무 데이터 읽기 ────────
```

- 새 업무, 새 회의록: Work Board가 열려 있는 기기에서 바로 등록됩니다. 홈의 "Claude 제안"에 알림이 뜨고 되돌릴 수 있습니다.
- 업무 수정·완료·삭제, 운영노트 추가: 홈의 "Claude 제안"에 제안으로 쌓이고, **반영**을 눌러야 적용됩니다.
- 모든 변경은 앱의 기존 저장 경로를 거치므로 변경 이력이 그대로 남습니다.
- Claude API 키가 필요 없습니다. 정리는 Ovis의 Claude Code(구독)가 합니다.

## 1. Supabase 준비 (한 번만)

1. Supabase 대시보드 > SQL Editor에서 `supabase-schema.sql` 전체를 실행합니다. 여러 번 실행해도 안전합니다.
   - 새로 생기는 것: `work_board_agent_tokens`(연결 키 해시), `work_board_agent_inbox`(받은 편지함), 함수 7개.
2. Authentication > URL Configuration > Redirect URLs에 아래를 추가합니다. Ovis 패널에서 로그인할 때 필요합니다.

```text
http://localhost:4173/**
```

## 2. 에이전트를 쓰는 컴퓨터(Mac)에 설치

Ovis를 설치한 컴퓨터의 터미널에서 실행합니다. Node 18 이상 또는 Bun이 필요합니다 (Ovis 설치 때 Bun이 함께 설치됩니다).

```bash
curl -fsSL https://raw.githubusercontent.com/HEOCHANGHOE/workboard/main/tools/ovis/install.sh | sh
```

`main`에 합치기 전이라면 브랜치를 지정합니다.

```bash
curl -fsSL https://raw.githubusercontent.com/HEOCHANGHOE/workboard/ovis-redesign/tools/ovis/install.sh | WB_REF=ovis-redesign sh
```

설치되는 것:

| 무엇 | 위치 |
|---|---|
| `wb` 명령 | `~/.workboard/bin/` (`~/.local/bin/wb`로 연결) |
| Claude Code 스킬 | `~/.claude/skills/workboard/SKILL.md` |
| Codex 스킬 (Codex가 있을 때) | `~/.codex/skills/workboard/SKILL.md` |

설치 스크립트는 자기가 설치하지 않은 파일을 덮어쓰지 않습니다. 같은 이름의 다른 `wb`, 직접 만들거나 고친 `workboard` 스킬, 심볼릭 링크가 있으면 아무것도 바꾸지 않고 멈추고 그 경로를 알려 줍니다. 설치한 파일 목록은 `~/.workboard/installed.txt`에 남고, 다시 실행하면 이 목록에 있고 바뀌지 않은 파일만 새 버전으로 바꿉니다.

`~/.local/bin`이 PATH에 없다고 나오면 `~/.zshrc`에 `export PATH="$HOME/.local/bin:$PATH"`를 넣고 새 터미널을 엽니다.

## 3. 연결 키 등록

1. Work Board에서 Google 로그인 → 관리 > **Ovis 연결** > 키 이름 입력 > **연결 키 만들기**
2. 나타난 키를 복사합니다. 창을 닫으면 다시 볼 수 없습니다.
3. 터미널에서 `wb login`을 실행하고 키를 붙여넣은 뒤 Enter를 누릅니다. 화면에는 표시되지 않습니다.
4. `wb status`로 확인합니다.

키는 `~/.workboard/agent.json`에 본인만 읽을 수 있게 저장됩니다. Supabase에는 키의 SHA-256 해시만 저장됩니다.
키를 잃어버렸거나 컴퓨터를 바꾸면 같은 화면에서 **끊기**를 누르고 새로 만드세요.

## 4. Ovis 패널에 띄우기

```bash
wb serve
```

- `http://localhost:4173`에 Work Board가 열립니다. 운영 사이트를 그대로 중계하므로 따로 받아 둘 파일이 없습니다. 로컬 저장소 폴더를 띄우려면 `wb serve --dir ~/workboard`를 씁니다.
- 이 컴퓨터 이름(`localhost`, `127.0.0.1`)으로 들어온 요청에만 답합니다. 점으로 시작하는 경로(`.git`, `.env` 등)는 내보내지 않고, `--dir`에서는 폴더 맨 위의 앱 파일(html·js·css·json·svg·png·ico·webmanifest)만 내보냅니다.
- Ovis의 Settings → File viewer → Web links를 **panel**로 두면, 채팅에 나온 링크가 에이전트 옆 패널에 열립니다. Ovis는 이 PC의 localhost 페이지만 패널에 엽니다.
- 패널에서 처음 Google 로그인을 누르면 로그인 창이 따로 뜹니다. 로그인하면 창이 닫히고 패널에 반영됩니다.
- 패널은 일반 브라우저와 저장 공간이 따로라서, 처음 한 번은 로그인해야 데이터가 보입니다.
- 화면 테마는 컴퓨터 설정을 따릅니다. 강제로 바꾸려면 주소 끝에 `?theme=dark` 또는 `?theme=light`를 붙입니다.

## 5. 이렇게 말하면 됩니다

Ovis의 Claude Code 채팅에서:

- "오늘 할 일 정리해 줘" → `wb today`로 읽고 우선순위를 정리
- "내일 오후 3시까지 VAMS 보완자료 회신, 메일로 왔고 급해" → 업무 등록
- "ResQ 도면 검토 끝났어" → 완료 제안 (Work Board에서 반영)
- "이 회의 녹취 정리해서 올려 줘" + 텍스트 → 요약·결정·액션아이템으로 회의록 등록, 내 액션아이템은 업무로
- "이번 주 주간보고 초안 써 줘" → `wb week`로 읽고 채팅에 초안 작성

## 명령 요약

| 명령 | 하는 일 |
|---|---|
| `wb today` | 지연·오늘 마감·3일 내 마감·진행중 업무 |
| `wb list [--project P] [--status 진행중\|all]` | 업무 목록 |
| `wb projects` | 프로젝트별 건수와 운영노트 상태 |
| `wb week [--offset -1]` | 주간 요약 |
| `wb add ...` / `wb add --json -` | 새 업무 (바로 등록) |
| `wb update <ID> ...`, `wb done <ID>`, `wb delete <ID> --reason ...` | 변경 제안 (반영 필요) |
| `wb note <프로젝트> --progress ...` | 운영노트 제안 (반영 필요) |
| `wb meeting --json -` | 회의록 (바로 등록) |
| `wb inbox` | 보낸 항목의 처리 상태 |
| `wb serve` | 패널용 로컬 주소 |

## 문제가 생기면

| 메시지 | 원인과 조치 |
|---|---|
| Supabase에 Work Board 연결용 SQL이 아직 적용되지 않았습니다 | 1단계 SQL 실행 |
| 연결 키가 올바르지 않거나 끊긴 키입니다 | 앱에서 새 키를 만들고 `wb login` |
| Supabase 프로젝트가 일시중단된 것 같습니다 | Supabase 대시보드에서 Resume project |
| 보낸 업무가 앱에 안 보임 | 앱을 열고 Google 로그인. 앱이 20초마다, 그리고 창으로 돌아올 때 받은 편지함을 확인합니다 |
| 패널에서 로그인 창이 안 뜸 | 팝업 허용, 또는 `http://localhost:4173`을 브라우저 새 탭에서 열어 로그인 |
| 받은 편지함이 300건 넘게 쌓였다는 오류 | 앱의 "Claude 제안"에서 반영하거나 무시 |

## 보안

- 연결 키를 가진 프로그램은 업무 데이터 전체를 읽을 수 있고, 받은 편지함에 항목을 보낼 수 있습니다. 기존 데이터를 직접 고치거나 지울 수는 없습니다.
- 키는 채팅이나 메일로 보내지 마세요. 스킬도 에이전트가 키 파일을 읽지 않게 적어 두었습니다.
- 키는 계정당 10개까지 만들 수 있고, 앱에서 언제든 끊을 수 있습니다.
- `wb serve`는 이 컴퓨터(127.0.0.1)에서만 열립니다.
