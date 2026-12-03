#!/bin/bash
# commit.sh: empty or unset KIT_ATTRIBUTION adds no trailer and does not error.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
fails=0
checks=0
tmp=$(mktemp -d "${TMPDIR:-/tmp}/kit-commit-test.XXXXXX")
tmp=$(cd "$tmp" && pwd -P)
trap 'rm -rf "$tmp"' EXIT
ok() { checks=$((checks + 1)); }
fail() { checks=$((checks + 1)); echo "FAIL $1"; fails=$((fails + 1)); }

setup_repo() {
    local repo="$1" attr="$2"
    mkdir -p "$repo/kit/tools"
    cp "$root/tools/commit.sh" "$root/tools/lib.sh" "$root/tools/scan_secrets.py" "$root/tools/kit_env.py" "$repo/kit/tools/"
    printf '%s\n' 'KIT_PROJECT="t"' 'KIT_MAIN_BRANCH="main"' "$attr" > "$repo/kit.env"
    : > "$repo/CLAUDE.local.md"
    git -C "$repo" init -q
    git -C "$repo" config user.email t@example.com
    git -C "$repo" config user.name t
}

# run_commit repo message file
run_commit() {
    env -u KIT_NO_ENV -u KIT_ATTRIBUTION "$1/kit/tools/commit.sh" "$2" "$3"
}

body_is() {
    local repo="$1" want="$2" got
    # pretty=format (not tformat) so git does not add a terminator newline.
    # The x keeps the message's own trailing newlines through command substitution.
    got=$(git -C "$repo" log -1 --pretty=format:%B; printf x)
    got=${got%x}
    [ "$got" = "$want" ]
}

repo=$tmp/empty
setup_repo "$repo" 'KIT_ATTRIBUTION=""'
echo note > "$repo/note.txt"
if run_commit "$repo" "drop trailer" note.txt >"$repo/out" 2>"$repo/err"; then
    ok
else
    fail "empty attribution commit failed: $(cat "$repo/err" "$repo/out")"
fi
if body_is "$repo" $'drop trailer\n'; then
    ok
else
    fail "empty attribution body was $(git -C "$repo" log -1 --pretty=format:%B | od -An -tx1)"
fi
if git -C "$repo" log -1 --format=%B | grep -q 'Co-Authored-By\|anthropic'; then
    fail "empty attribution still added a co-author trailer"
else
    ok
fi

repo=$tmp/unset
setup_repo "$repo" ""
echo note > "$repo/note.txt"
if run_commit "$repo" "no default" note.txt >"$repo/out" 2>"$repo/err"; then
    ok
else
    fail "unset attribution commit failed: $(cat "$repo/err" "$repo/out")"
fi
if body_is "$repo" $'no default\n'; then
    ok
else
    fail "unset attribution fell back to a trailer: $(git -C "$repo" log -1 --pretty=format:%B | od -An -tx1)"
fi

repo=$tmp/set
setup_repo "$repo" 'KIT_ATTRIBUTION="Signed-off-by: Test <t@example.com>"'
echo note > "$repo/note.txt"
if run_commit "$repo" "keep trailer" note.txt >"$repo/out" 2>"$repo/err"; then
    ok
else
    fail "set attribution commit failed: $(cat "$repo/err" "$repo/out")"
fi
if body_is "$repo" $'keep trailer\n\nSigned-off-by: Test <t@example.com>\n'; then
    ok
else
    fail "set attribution body was $(git -C "$repo" log -1 --pretty=format:%B | od -An -tx1)"
fi

[ "$fails" -eq 0 ] && echo "PASS $checks commit checks" || { echo "FAIL $fails of $checks commit checks"; exit 1; }
