#!/bin/sh
# Installs the Work Board connection for coding agents (Claude Code, Codex) on this computer.
#   - wb command      -> ~/.workboard/bin/wb (linked into ~/.local/bin/wb)
#   - agent skill     -> ~/.claude/skills/workboard/SKILL.md (and ~/.codex/skills/ if Codex is installed)
# Run from a checkout:  sh tools/ovis/install.sh
# Or without one:       curl -fsSL https://raw.githubusercontent.com/HEOCHANGHOE/workboard/main/tools/ovis/install.sh | sh
# WB_REF=<branch> picks another branch when downloading.
set -eu

REF="${WB_REF:-main}"
RAW="https://raw.githubusercontent.com/HEOCHANGHOE/workboard/${REF}/tools/ovis"
BIN_DIR="$HOME/.workboard/bin"
LINK_DIR="$HOME/.local/bin"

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

fetch() { # fetch <name> <dest>
  if [ -n "$SRC" ]; then
    cp "$SRC/$1" "$2"
  else
    command -v curl >/dev/null 2>&1 || fail "curl이 필요합니다."
    curl -fsSL "$RAW/$1" -o "$2" || fail "$RAW/$1 을 받지 못했습니다."
  fi
}

umask 077
mkdir -p "$BIN_DIR"
fetch wb.mjs "$BIN_DIR/wb.mjs"
fetch lib.mjs "$BIN_DIR/lib.mjs"
TMP_SKILL="$BIN_DIR/SKILL.md"
fetch skill/SKILL.md "$TMP_SKILL"

cat > "$BIN_DIR/wb" <<'LAUNCHER'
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
chmod 700 "$BIN_DIR/wb"

umask 022
mkdir -p "$LINK_DIR"
ln -sf "$BIN_DIR/wb" "$LINK_DIR/wb"

installed_skill=""
for agent_dir in "$HOME/.claude" "$HOME/.codex"; do
  if [ "$agent_dir" = "$HOME/.claude" ] || [ -d "$agent_dir" ]; then
    mkdir -p "$agent_dir/skills/workboard"
    cp "$TMP_SKILL" "$agent_dir/skills/workboard/SKILL.md"
    installed_skill="$installed_skill $agent_dir/skills/workboard"
  fi
done

say "설치했습니다."
say "  명령: $LINK_DIR/wb  (실행: $RUNTIME)"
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
