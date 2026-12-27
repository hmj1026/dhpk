#!/usr/bin/env bash
# shellcheck disable=SC2034,SC2088  # exported gate vars consumed by sourcing hooks; literal ~/ patterns
# command-inspect.sh — zero-fork trivial fast-path + thin Python gate helpers.
# bash 3.2 compatible. Never executes inspected command text.

# dhpk_norm_path_from <base> <path>
#   Lexically normalizes <path> against <base> without requiring the path to
#   exist. Resolves `.`, `..`, repeated slashes, and leading `~`.
dhpk_norm_path_from() {
    local base="$1" p="$2" out="" IFS='/' seg
    local -a parts
    [ -z "$p" ] && { printf '%s' "$base"; return 0; }
    case "$p" in
        "~") p="${HOME:-~}" ;;
        "~/"*) p="${HOME:-~}/${p#~/}" ;;
    esac
    case "$p" in
        /*) ;;
        *) p="${base%/}/$p" ;;
    esac
    parts=()
    for seg in $p; do
        case "$seg" in
            ""|".") ;;
            "..")
                if [ "${#parts[@]}" -gt 0 ]; then
                    unset 'parts[${#parts[@]}-1]'
                    parts=("${parts[@]+"${parts[@]}"}")
                fi
                ;;
            *) parts+=("$seg") ;;
        esac
    done
    if [ "${#parts[@]}" -eq 0 ]; then
        printf '/'
        return 0
    fi
    for seg in "${parts[@]}"; do
        out="$out/$seg"
    done
    printf '%s' "$out"
}

# dhpk_norm_path <path>
dhpk_norm_path() {
    dhpk_norm_path_from "$PWD" "$1"
}

# dhpk_command_is_trivial <cmd>
#   Zero-fork fast-path check for manifestly safe single simple commands (#1381).
#   Returns 0 ONLY when <cmd> contains only safe literal characters and its first
#   word is not any keyword, shell, wrapper, git, destructive verb, or credential Reader.
dhpk_command_is_trivial() {
    local cmd="$1" trimmed first _ncm=0
    [ -z "$cmd" ] && return 1
    case "$cmd" in
        *$'\n'*|*$'\r'*|*$'\t'*) return 1 ;;
    esac
    # Reject any quotes, escapes, globs, braces, expansions, redirects, pipes, comments, or non-ASCII/control bytes.
    local safe_re='^[A-Za-z0-9 _./=:,@+%+-]+$'
    [[ "$cmd" =~ $safe_re ]] || return 1

    trimmed="${cmd#"${cmd%%[! ]*}"}"
    [ -z "$trimmed" ] && return 1
    first="${trimmed%% *}"
    # Parameter assignments before first word are skipped conservatively by rejecting '=' in first word.
    case "$first" in
        *=*) return 1 ;;
    esac
    first="${first##*/}"

    shopt -q nocasematch && _ncm=1
    shopt -s nocasematch
    # Reject .env, .git, git word/path, ssh word/path, or credential-extract targets anywhere in trivial commands.
    local git_re='(^|[/ ])git([ /]|$)'
    local ssh_re='(^|[/ ])ssh([ /]|$)'
    if [[ "$cmd" == *.env* || "$cmd" == *.git* || "$cmd" == *credential-extract* || "$cmd" =~ $git_re || "$cmd" =~ $ssh_re ]]; then
        [ "$_ncm" -eq 0 ] && shopt -u nocasematch
        return 1
    fi
    # Keywords, builtins, shells, wrappers, git/destructive tools, readers, and interpreters must go to Python.
    case "$first" in
        '!'|'{'|'}'|if|then|elif|else|fi|for|select|while|until|do|done|'case'|'esac'|in|function|coproc|\
        cd|pushd|popd|eval|exec|source|.|alias|unalias|set|unset|export|readonly|declare|local|typeset|trap|shopt|enable|builtin|command|read|mapfile|readarray|return|exit|\
        sh|bash|dash|zsh|ksh|ash|mksh|rbash|yash|posh|fish|busybox|\
        env|sudo|doas|nohup|nice|timeout|time|stdbuf|ionice|setsid|chroot|nsenter|unshare|su|runuser|script|sg|flock|watch|xargs|find|\
        chrt|taskset|numactl|fakeroot|systemd-run|xvfb-run|dbus-run-session|firejail|unbuffer|eatmydata|faketime|prlimit|pkexec|valgrind|gdb|rlwrap|torsocks|entr|chronic|ts|sem|bwrap|proot|setarch|cgexec|strace|ltrace|parallel|\
        git|rm|rmdir|mkdir|mkfifo|mknod|unlink|chmod|chown|chgrp|chflags|kill|pkill|killall|curl|wget|fetch|tee|dd|cp|mv|ln|install|truncate|touch|\
        cat|head|tail|less|more|tac|nl|od|xxd|hexdump|strings|sed|awk|gawk|mawk|nawk|grep|egrep|fgrep|rg|ag|ack|ripgrep|\
        base64|base32|tar|zip|unzip|gzip|gunzip|bzip2|xz|sort|uniq|cut|paste|join|comm|diff|cmp|tr|fold|fmt|pr|rev|shuf|split|csplit|wc|jq|yq|sqlite3|psql|mysql|openssl|ssh|scp|sftp|rsync|nc|ncat|socat|file|stat|\
        perl|ruby|php|osascript)
            [ "$_ncm" -eq 0 ] && shopt -u nocasematch
            return 1
            ;;
    esac
    [ "$_ncm" -eq 0 ] && shopt -u nocasematch
    return 0
}

# dhpk_gate_parse_envelope <cmd>
#   Validates DHPK_GATE_ENVELOPE against (<cmd>, $PWD). Sets:
#   DHPK_GATE_HIT, DHPK_GATE_GUARD_RC, DHPK_GATE_GUARD_ERR,
#   DHPK_GATE_GIT_RC, DHPK_GATE_GIT_OUT, DHPK_GATE_GIT_ERR,
#   DHPK_GATE_HAS_COMMIT, DHPK_GATE_COMMIT_RECS
dhpk_gate_parse_envelope() {
    local cmd="$1" magic="" g_rc="" g_err="" git_rc="" git_out="" git_err="" hc="" crecs=""
    DHPK_GATE_HIT=0
    DHPK_GATE_GUARD_RC=""
    DHPK_GATE_GUARD_ERR=""
    DHPK_GATE_GIT_RC=""
    DHPK_GATE_GIT_OUT=""
    DHPK_GATE_GIT_ERR=""
    DHPK_GATE_HAS_COMMIT=0
    DHPK_GATE_COMMIT_RECS=""

    [ -n "${DHPK_GATE_ENVELOPE:-}" ] || return 1
    [ "${DHPK_GATE_CACHE_CMD+set}" = "set" ] || return 1
    [ "$cmd" = "$DHPK_GATE_CACHE_CMD" ] || return 1
    [ "$PWD" = "${DHPK_GATE_CACHE_CWD:-}" ] || return 1

    IFS='|' read -r magic g_rc g_err git_rc git_out git_err hc crecs <<< "$DHPK_GATE_ENVELOPE"
    [ "$magic" = "dhpk-gate-v1" ] || return 1

    DHPK_GATE_HIT=1
    DHPK_GATE_GUARD_RC="$g_rc"
    DHPK_GATE_GUARD_ERR="$g_err"
    DHPK_GATE_GIT_RC="$git_rc"
    DHPK_GATE_GIT_OUT="$git_out"
    DHPK_GATE_GIT_ERR="$git_err"
    DHPK_GATE_HAS_COMMIT="${hc:-0}"
    DHPK_GATE_COMMIT_RECS="$crecs"
    return 0
}

dhpk_decode_octal() {
    [ -n "$1" ] || return 0
    printf '%b' "$1"
}

# Both replays need a parsed envelope. They print what the gate recorded and
# return 0 for allow and 2 for block.
dhpk_gate_replay_guard() {
    [ "${DHPK_GATE_GUARD_RC:-0}" != "0" ] || return 0
    dhpk_decode_octal "${DHPK_GATE_GUARD_ERR:-}" >&2
    return 2
}

dhpk_gate_replay_git() {
    dhpk_decode_octal "${DHPK_GATE_GIT_ERR:-}" >&2
    dhpk_decode_octal "${DHPK_GATE_GIT_OUT:-}"
    [ "${DHPK_GATE_GIT_RC:-0}" = "0" ] || return 2
}

# dhpk_inspect_command <cmd>
#   Binds command for downstream dhpk_command_has_commit / dhpk_load_commit_roots calls.
dhpk_inspect_command() {
    local cmd="$1"
    DHPK_GATE_LAST_CMD="$cmd"
    dhpk_gate_parse_envelope "$cmd" || true
    return 0
}

# Query the standalone parser. Successful empty output means no commit roots.
dhpk_query_commit_roots() {
    local mode="$1" marker="$2" label="$3" gate_py rc
    gate_py="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/command_gate.py"
    if ! command -v python3 >/dev/null 2>&1 || [ ! -f "$gate_py" ]; then
        echo "[$label] blocked: command_gate.py unavailable." >&2
        return 2
    fi
    if DHPK_GATE_CMD="${DHPK_GATE_LAST_CMD:-}" python3 -I -S "$gate_py" --mode "$mode" --marker "$marker" --command-env DHPK_GATE_CMD; then
        return 0
    else
        rc=$?
    fi
    case "$rc" in
        3) return 2 ;;
        *)
            echo "[$label] blocked: commit inspection failed." >&2
            return 2
            ;;
    esac
}

# Both commit helpers return 0 for a match, 1 for no match, and 2 for failure.
dhpk_command_has_commit() {
    if [ "${DHPK_GATE_HIT:-0}" = "1" ]; then
        [ "${DHPK_GATE_HAS_COMMIT:-0}" = "1" ]
        return $?
    fi
    local roots
    roots="$(dhpk_query_commit_roots has-commit "" "commit-hook")" || return 2
    [ -n "$roots" ]
}

# Populate DHPK_COMMIT_ROOTS with roots whose commits lack the skip marker.
dhpk_load_commit_roots() {
    local marker="$1" label="${2:-commit-hook}"
    local rec repo msg_item skipped root resolved
    local -a rec_arr field_arr raw_roots=()
    DHPK_COMMIT_ROOTS=()
    DHPK_COMMIT_PLAIN=0

    if [ "${DHPK_GATE_HIT:-0}" = "1" ]; then
        [ "${DHPK_GATE_HAS_COMMIT:-0}" = "1" ] || return 1
        [ -n "${DHPK_GATE_COMMIT_RECS:-}" ] || return 1
        local IFS=';'
        read -r -a rec_arr <<< "$DHPK_GATE_COMMIT_RECS"
        for rec in "${rec_arr[@]}"; do
            [ -n "$rec" ] || continue
            IFS=',' read -r -a field_arr <<< "$rec"
            repo="$(dhpk_decode_octal "${field_arr[1]:-}")"
            skipped=0
            if [ -n "$marker" ] && [ "${#field_arr[@]}" -gt 2 ]; then
                local mi=2
                while [ "$mi" -lt "${#field_arr[@]}" ]; do
                    msg_item="$(dhpk_decode_octal "${field_arr[$mi]}")"
                    case "$msg_item" in
                        *"$marker"*)
                            echo "[$label] $marker skip marker found in command; bypassing" >&2
                            skipped=1
                            break
                            ;;
                    esac
                    mi=$((mi + 1))
                done
            fi
            [ "$skipped" -eq 1 ] && continue
            if [ "${field_arr[0]}" != "literal" ]; then
                echo "[$label] blocked: target repository is not a literal path; not checking the session checkout" >&2
                return 2
            fi
            resolved="$(git -C "$repo" rev-parse --show-toplevel 2>/dev/null)" || continue
            [ -n "$resolved" ] && raw_roots+=("$resolved")
        done
    else
        local out line
        out="$(dhpk_query_commit_roots commit-roots "$marker" "$label")" || return 2
        [ -n "$out" ] || return 1
        while IFS= read -r line; do
            [ -n "$line" ] && raw_roots+=("$line")
        done <<< "$out"
    fi

    [ "${#raw_roots[@]}" -gt 0 ] || return 1
    for root in "${raw_roots[@]}"; do
        local dup=0 existing
        for existing in "${DHPK_COMMIT_ROOTS[@]+"${DHPK_COMMIT_ROOTS[@]}"}"; do
            [ "$existing" = "$root" ] && { dup=1; break; }
        done
        [ "$dup" -eq 0 ] && DHPK_COMMIT_ROOTS+=("$root")
    done
    [ "${#DHPK_COMMIT_ROOTS[@]}" -gt 0 ] || return 1
    if dhpk_commit_is_plain; then
        DHPK_COMMIT_PLAIN=1
    else
        DHPK_COMMIT_PLAIN=0
    fi
    return 0
}

# dhpk_commit_is_plain
#   Returns 0 only when the bound command is one literal `git [-C <dir>] commit`
#   whose options cannot change the committed tree. A missing or failing parser is not plain.
dhpk_commit_is_plain() {
    local out
    out="$(dhpk_query_commit_roots commit-plain "" "commit-hook" 2>/dev/null)" || return 1
    [ "$out" = "plain" ]
}

dhpk_commit_candidate_files() {
    local root="$1"
    {
        git -C "$root" diff --cached -z --name-only --diff-filter=ACMR 2>/dev/null || true
        if [ "${DHPK_COMMIT_PLAIN:-0}" != "1" ]; then
            git -C "$root" diff -z --name-only --diff-filter=ACMR 2>/dev/null || true
            git -C "$root" ls-files -z --others --exclude-standard 2>/dev/null || true
        fi
    } | LC_ALL=C sort -zu
}
