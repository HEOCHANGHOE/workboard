#!/bin/sh
# Installs the Work Board connection for coding agents (Claude Code, Codex) on this computer.
#   - wb command      -> ~/.workboard/bin/wb (linked into ~/.local/bin/wb)
#   - agent skill     -> ~/.claude/skills/workboard/SKILL.md (and ~/.codex/skills/ if Codex is installed)
# Run from a checkout:  sh tools/ovis/install.sh
# Or without one:       curl -fsSL https://raw.githubusercontent.com/HEOCHANGHOE/workboard/main/tools/ovis/install.sh | sh
# WB_REF=<branch> picks another branch when downloading.
#
# It never replaces a file it did not install. Everything is downloaded first; then every target
# is checked. A target may be replaced only when it does not exist yet, or it is a plain file this
# script installed before (listed in ~/.workboard/installed.txt) and still unchanged. Anything else
# (another program's wb, a skill you wrote or edited, a symbolic link) stops the install before
# anything is written.
set -eu

REF="${WB_REF:-main}"
RAW="https://raw.githubusercontent.com/HEOCHANGHOE/workboard/${REF}/tools/ovis"
WB_HOME="$HOME/.workboard"
BIN_DIR="$WB_HOME/bin"
LINK_DIR="$HOME/.local/bin"
LINK="$LINK_DIR/wb"
MANIFEST="$WB_HOME/installed.txt"

say() { printf '%s\n' "$*"; }
fail() { printf '설치 실패: %s\n' "$*" >&2; exit 1; }

# Runtime: Node 18+ or Bun.
RUNTIME=""
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "$NODE_MAJOR" -ge 18 ] 2>/dev/null; then RUNTIME="node"; fi
fi
if [ -z "$RUNTIME" ] && command -v bun >/dev/null 2>&1; then RUNTIME="bun"; fi
[ -n "$RUNTIME" ] || fail "Node 18 이상 또는 Bun이 필요합니다. (Ovis를 설치했다면 Bun이 있습니다: 새 터미널에서 다시 실행)"

# Source: the folder this script is in, if it holds the files; otherwise download.
SRC=""
case "$0" in
  */install.sh) SRC_DIR="$(cd "$(dirname "$0")" && pwd)"; [ -f "$SRC_DIR/wb.mjs" ] && SRC="$SRC_DIR" ;;
esac

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/workboard-install.XXXXXX")" || fail "임시 폴더를 만들지 못했습니다."
trap 'rm -rf "$STAGE"' EXIT
trap 'exit 1' INT TERM

fetch() { # fetch <name> <dest>
  if [ -n "$SRC" ]; then
    cp "$SRC/$1" "$2"
  else
    command -v curl >/dev/null 2>&1 || fail "curl이 필요합니다."
    curl -fsSL "$RAW/$1" -o "$2" || fail "$RAW/$1 을 받지 못했습니다."
  fi
}

# 1. Everything into the temporary folder first.
fetch wb.mjs "$STAGE/wb.mjs"
fetch lib.mjs "$STAGE/lib.mjs"
fetch skill/SKILL.md "$STAGE/SKILL.md"
cat > "$STAGE/wb" <<'LAUNCHER'
#!/bin/sh
WB="$HOME/.workboard/bin/wb.mjs"
if command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] 2>/dev/null; then
  exec node "$WB" "$@"
elif command -v bun >/dev/null 2>&1; then
  exec bun "$WB" "$@"
fi
echo "wb: Node 18 이상 또는 Bun이 필요합니다." >&2
exit 1
LAUNCHER

# Skill folders to fill: Claude Code always, Codex only when it is installed.
AGENTS="claude"
[ -d "$HOME/.codex" ] && AGENTS="claude codex"
skill_dir() { printf '%s/.%s/skills/workboard' "$HOME" "$1"; }

# 2. Check every target before writing anything.
sum() { cksum < "$1" | awk '{ print $1 "-" $2 }'; }
recorded() { # recorded <path> -> checksum this script wrote there last time, or nothing
  [ -f "$MANIFEST" ] && [ ! -L "$MANIFEST" ] || return 0
  awk -F '\t' -v p="$1" '$1 == p { s = $2 } END { if (s != "") print s }' "$MANIFEST"
}
CONFLICTS=""
conflict() { CONFLICTS="$CONFLICTS
  $1 ($2)"; }
check_dir() { # check_dir <path>: must be a real folder if it exists
  if [ -L "$1" ]; then conflict "$1" "심볼릭 링크"
  elif [ -e "$1" ] && [ ! -d "$1" ]; then conflict "$1" "폴더가 아님"
  fi
}
check_file() { # check_file <path>: absent, or a file this script installed and nobody changed
  if [ -L "$1" ]; then conflict "$1" "심볼릭 링크"; return 0; fi
  [ -e "$1" ] || return 0
  if [ ! -f "$1" ]; then conflict "$1" "일반 파일이 아님"; return 0; fi
  was="$(recorded "$1")"
  if [ -z "$was" ]; then conflict "$1" "Work Board 설치본이 아님"
  elif [ "$was" != "$(sum "$1")" ]; then conflict "$1" "설치 뒤 바뀐 파일"
  fi
}

check_dir "$WB_HOME"
check_dir "$BIN_DIR"
[ -L "$MANIFEST" ] && conflict "$MANIFEST" "심볼릭 링크"
for f in wb.mjs lib.mjs wb; do check_file "$BIN_DIR/$f"; done
if [ -L "$LINK" ]; then
  [ "$(readlink "$LINK")" = "$BIN_DIR/wb" ] || conflict "$LINK" "다른 곳을 가리키는 링크"
elif [ -e "$LINK" ]; then
  conflict "$LINK" "다른 프로그램의 wb"
fi
for agent in $AGENTS; do
  d="$(skill_dir "$agent")"
  check_dir "$d"
  check_file "$d/SKILL.md"
done

if [ -n "$CONFLICTS" ]; then
  printf '설치 실패: 아래 파일은 이 스크립트가 설치한 것이 아니거나 설치 뒤 바뀌어서, 덮어쓰지 않고 멈췄습니다. 아무것도 바꾸지 않았습니다.%s\n' "$CONFLICTS" >&2
  printf '확인 후 직접 옮기거나 지운 뒤 다시 실행하세요.\n' >&2
  exit 1
fi

# 3. Install.
umask 077
mkdir -p "$BIN_DIR"
cp "$STAGE/wb.mjs" "$BIN_DIR/wb.mjs"
cp "$STAGE/lib.mjs" "$BIN_DIR/lib.mjs"
cp "$STAGE/wb" "$BIN_DIR/wb"
chmod 700 "$BIN_DIR/wb"

umask 022
mkdir -p "$LINK_DIR"
[ -L "$LINK" ] || ln -s "$BIN_DIR/wb" "$LINK"

installed_skill=""
for agent in $AGENTS; do
  d="$(skill_dir "$agent")"
  mkdir -p "$d"
  cp "$STAGE/SKILL.md" "$d/SKILL.md"
  installed_skill="$installed_skill $d"
done

# 4. Remember what was installed, so the next run may update exactly these files.
{
  for f in "$BIN_DIR/wb.mjs" "$BIN_DIR/lib.mjs" "$BIN_DIR/wb"; do printf '%s\t%s\n' "$f" "$(sum "$f")"; done
  for agent in $AGENTS; do
    d="$(skill_dir "$agent")"
    printf '%s\t%s\n' "$d/SKILL.md" "$(sum "$d/SKILL.md")"
  done
} > "$STAGE/installed.txt"
cp "$STAGE/installed.txt" "$MANIFEST"
chmod 600 "$MANIFEST"

say "설치했습니다."
say "  명령: $LINK  (실행: $RUNTIME)"
say "  스킬:$installed_skill"
case ":$PATH:" in
  *":$LINK_DIR:"*) ;;
  *) say "  주의: $LINK_DIR 가 PATH에 없습니다. ~/.zshrc 에 다음 줄을 넣고 새 터미널을 여세요:"
     say "        export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac
say ""
say "다음 단계"
say "  1. Work Board > 관리 > Ovis 연결 에서 [연결 키 만들기]"
say "  2. 터미널에서  wb login  실행 후 키를 붙여넣고 Enter (화면에 표시되지 않습니다)"
say "  3. wb status  로 확인"
