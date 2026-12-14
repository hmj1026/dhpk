#!/bin/bash
# validate-harness.sh — 檢查 harness 資產格式正確性
#
# Dual-mode: validates the PLUGIN SOURCE when run inside the dhpk repo
# (assets live at repo-root agents/ skills/ commands/ rules/, hook scripts in
# scripts/hooks/), and falls back to the INSTALLED layout (.claude/...) in a
# consumer project. Detection keys off repo-root agents/ + .claude-plugin/.
#
# 檢查項：
#   1. agents/*.md frontmatter 完整（name / description / model / tools）
#   2. commands/**/*.md 有 frontmatter
#   3. rules/*.md 無明顯 broken link（相對路徑 .md）
#   4. skills/*/SKILL.md 存在
#   5. hooks 腳本可執行
#   6. artifacts 目錄結構（僅安裝模式）
#
# 退出碼：
#   0 = 全通過
#   1 = 有錯誤
#   2 = 有警告（非阻塞）
set -o pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" || exit 1
# Keep path checks anchored to the physical checkout. A symlinked checkout
# path must not make an out-of-tree agent file appear to be inside this repo.
ROOT="$(pwd -P)"

# Mode detection: plugin source repo vs installed .claude/ tree.
if [[ -d "$ROOT/agents" && -f "$ROOT/.claude-plugin/plugin.json" ]]; then
    ASSET_ROOT="$ROOT"                  # plugin source: assets at repo-root
    HOOKS_DIR="$ROOT/scripts/hooks"     # hook scripts live here, not hooks/
    STATUSLINE="$ROOT/statusline.sh"
    CHECK_ARTIFACTS=0                    # artifacts are runtime-only
else
    ASSET_ROOT="$ROOT/.claude"          # consumer: installed layout
    HOOKS_DIR="$ROOT/.claude/hooks"
    STATUSLINE="$ROOT/.claude/statusline.sh"
    CHECK_ARTIFACTS=1
fi

ERR=0
WARN=0

say() { echo "  $*"; }
fail() { echo "  [FAIL] $*"; ERR=$((ERR+1)); }
warn() { echo "  [WARN] $*"; WARN=$((WARN+1)); }
ok()   { echo "  [OK] $*"; }

echo "== 1. Agents frontmatter =="
for f in "$ASSET_ROOT"/agents/*.md; do
    [[ -f "$f" ]] || continue
    base="$(basename "$f")"
    [[ "$base" == "INDEX.md" ]] && continue
    header="$(head -20 "$f")"
    grep -q '^name:' <<<"$header" || { fail "$base 缺 name:"; continue; }
    grep -q '^description:' <<<"$header" || fail "$base 缺 description:"
    grep -q '^model:' <<<"$header" || warn "$base 缺 model:"
    grep -q '^tools:' <<<"$header" || warn "$base 缺 tools:"
done
[[ $ERR -eq 0 ]] && ok "agents 全部通過"

echo ""
echo "== 2. Commands frontmatter =="
CMD_COUNT=0
CMD_MISSING=0
while IFS= read -r f; do
    CMD_COUNT=$((CMD_COUNT+1))
    base="$(basename "$f")"
    [[ "$base" == "INDEX.md" ]] && continue
    if ! head -5 "$f" | grep -q '^description:'; then
        warn "${f#"$ASSET_ROOT"/commands/} 缺 description"
        CMD_MISSING=$((CMD_MISSING+1))
    fi
done < <(find "$ASSET_ROOT/commands" -name '*.md' 2>/dev/null)
ok "commands 檢查完 $CMD_COUNT 支，$CMD_MISSING 支缺 description"

echo ""
echo "== 3. Rules broken link 檢查 =="
for f in "$ASSET_ROOT"/rules/*.md "$ASSET_ROOT"/rules/**/*.md; do
    [[ -f "$f" ]] || continue
    # 抓 `*.md` 相對路徑引用
    while IFS= read -r link; do
        target=""
        [[ $link =~ ([A-Za-z0-9_./-]+\.md) ]] && target=${BASH_REMATCH[1]}
        [[ -z "$target" ]] && continue
        # 跳過絕對路徑 / URL / 範本（含 20YYMMDD 時間戳或 {...} 佔位符）
        [[ "$target" == /* || "$target" == http* ]] && continue
        [[ "$target" =~ 20[0-9]{6} ]] && continue
        [[ "$target" =~ \{.*\} || "$target" == *latest.md ]] && continue
        # Consumer/runtime-side references written in prose (e.g. "your project's
        # memory/..." or the adopting project's CLAUDE.md) — never plugin files.
        [[ "$target" == CLAUDE.md || "$target" == */CLAUDE.md ]] && continue
        [[ "$target" == .claude/* || "$target" == memory/* ]] && continue
        dir="$(dirname "$f")"
        resolved="$dir/$target"
        [[ -f "$resolved" || -f "$target" || -f "$ROOT/$target" ]] || warn "$f 引用不存在 $target"
    done < <(grep -oE '`[^`]*\.md`' "$f" 2>/dev/null)
done
ok "rules broken link 檢查完"

echo ""
echo "== 4. Skills SKILL.md =="
for d in "$ASSET_ROOT"/skills/*/; do
    [[ -d "$d" ]] || continue
    # A leaf skill has SKILL.md directly — its subdirs (references/, scripts/,
    # agents/, evals/...) are support dirs, not skills. Skip descending.
    [[ -f "$d/SKILL.md" ]] && continue
    # No direct SKILL.md: a category container (e.g. gitnexus/) holds nested
    # skill dirs that each have their own SKILL.md — validate those children.
    if compgen -G "$d*/SKILL.md" >/dev/null; then
        for sub in "$d"*/; do
            [[ -d "$sub" ]] || continue
            [[ -f "$sub/SKILL.md" ]] || warn "$sub 缺 SKILL.md"
        done
    else
        warn "$d 缺 SKILL.md"
    fi
done
ok "skills 檢查完"

echo ""
echo "== 5. Hook 腳本可執行 =="
for s in "$HOOKS_DIR"/*.sh "$STATUSLINE"; do
    [[ -f "$s" ]] || continue
    [[ -x "$s" ]] || fail "$s 無執行權限（chmod +x）"
done
[[ $ERR -eq 0 ]] && ok "hook 腳本全可執行"

echo ""
echo "== 6. Artifacts 目錄 =="
if [[ $CHECK_ARTIFACTS -eq 1 ]]; then
    for d in reviews plans audits adr sessions; do
        [[ -d ".claude/artifacts/$d" ]] || warn ".claude/artifacts/$d 不存在（session-start 未跑？）"
    done
    ok "artifacts 結構檢查完"
else
    ok "plugin source 模式 — artifacts 為 runtime 產物，跳過"
fi

echo ""
echo "== 7. Route table SSOT =="
# Validate skills/flow-guide/references/route-table.json (v2): every rule.target
# resolves by kind — skill → skills/<id>/SKILL.md, command → commands/<id>.md,
# agent → agents/<id>.md or codex/agents/<id>.toml. Plugin-repo only — in a
# consumer project the route table is usually absent, so we skip gracefully
# rather than warn. Whitelist = commands planned but not yet built.
ROUTE_TABLE="$ROOT/skills/flow-guide/references/route-table.json"
if [[ ! -f "$ROUTE_TABLE" ]]; then
    if [[ $CHECK_ARTIFACTS -eq 0 ]]; then
        fail "route-table.json 缺失（plugin source 必須提供 dhpk.route-table.v2 與 rules）"
    else
        ok "route-table.json 不在此 repo（consumer 專案）— 跳過"
    fi
elif ! command -v python3 >/dev/null 2>&1; then
    fail "python3 不存在，無法安全校驗 route-table.json（fail closed）"
elif route_result="$(python3 -I -S -c '
import collections
import json
import os
import re
import sys

root, route_path, prior_errors = sys.argv[1:]
counts = collections.Counter()


def report(level, message):
    counts[level] += 1
    print(f"  [{level}] {message}")


def load_object(filename):
    try:
        with open(filename, encoding="utf-8") as stream:
            value = json.load(stream)
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def valid_rule(rule):
    if not isinstance(rule, dict):
        return False
    target = rule.get("target")
    if not isinstance(target, dict) or target.keys() - {"kind", "id", "skillAction"}:
        return False
    fields = (rule.get("pattern"), rule.get("label"), target.get("id"))
    if not all(isinstance(field, str) and field for field in fields):
        return False
    kind = target.get("kind")
    if "skillAction" in target:
        action = target["skillAction"]
        return kind == "skill" and isinstance(action, str) and re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", action)
    return kind in ("skill", "command", "agent")


def canonical_regular_file_under(folder, filename):
    allowed = os.path.realpath(os.path.join(root, folder))
    candidate = os.path.realpath(os.path.join(root, folder, filename))
    return (os.path.isdir(allowed) and os.path.isfile(candidate)
            and candidate.startswith(root + os.sep) and candidate.startswith(allowed + os.sep))


def canonical_actions():
    inventory = load_object(os.path.join(root, "manifests", "distribution-inventory.json"))
    skills = inventory.get("skills")
    if not isinstance(skills, list):
        return set()
    result = set()
    for skill in skills:
        if not isinstance(skill, dict) or not isinstance(skill.get("usage"), dict):
            continue
        actions = skill["usage"].get("actions")
        if not isinstance(actions, list):
            continue
        for action in actions:
            if isinstance(action, dict) and isinstance(action.get("id"), str):
                for name in (skill.get("id"), skill.get("name")):
                    if isinstance(name, str):
                        result.add((name, action["id"]))
    return result


def validate(rules):
    actions = canonical_actions() if any("skillAction" in r["target"] for r in rules) else set()
    targets = collections.Counter()
    for rule in rules:
        target = rule["target"]
        kind, ident = target["kind"], target["id"]
        pattern, label = rule["pattern"], rule["label"]
        targets[ident] += 1
        action = target.get("skillAction")
        if action and (ident, action) not in actions:
            report("FAIL", f"route-table selected skill action is not canonical: {ident}/{action}")
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", ident):
            report("FAIL", f"route-table {kind} target identifier 無效: {ident} (expected lowercase kebab-case)")
        elif kind == "agent":
            if not (canonical_regular_file_under("agents", ident + ".md")
                    or canonical_regular_file_under("codex/agents", ident + ".toml")):
                report("FAIL", f"route-table 指向不存在的 agent: {ident} (agents/{ident}.md or codex/agents/{ident}.toml must resolve to a canonical regular file under its root)")
        else:
            folder = kind + "s"
            filename = ident + ("/SKILL.md" if kind == "skill" else ".md")
            if not canonical_regular_file_under(folder, filename):
                report("FAIL", f"route-table 指向不存在或不安全的 command/skill: {ident} (canonical regular file required under {folder}/)")
        try:
            re.compile(pattern)
        except (re.error, OverflowError, RecursionError):
            report("FAIL", f"route-table pattern 無法編譯為 Python re: [{label}] {pattern}")
        if not any(ord(c) < 0x20 or ord(c) > 0x7e for c in pattern):
            report("WARN", f"route-table 規則僅有英文（無中文 alternation）: [{label}] {ident}")
    routers = ("flow-guide", "change-verdict")
    for ident, count in sorted(targets.items()):
        if count > 1 and ident not in routers:
            report("FAIL", f"route-table 重複 skill target（非預期，考慮合併規則）: {ident} ×{count}")
    if not counts["FAIL"] and prior_errors == "0":
        whitelist = " ".join(routers)
        report("OK", f"route-table {len(rules)} 條：target 存在、pattern 可編譯、無非預期重複（dup-whitelist: {whitelist}）")


table = load_object(route_path)
rules = table.get("rules")
if table.get("schema") != "dhpk.route-table.v2":
    report("FAIL", "route-table.json schema 無效或缺失（expected dhpk.route-table.v2）")
if not isinstance(rules, list) or not rules:
    report("FAIL", "route-table.json rules 無效或缺失（expected non-empty array）")
if not counts["FAIL"]:
    if all(map(valid_rule, rules)):
        validate(rules)
    else:
        report("FAIL", "route-table.json rules 欄位無效（每條 rule 必須有非空 pattern、label、target.kind、target.id）")
print(counts["FAIL"], counts["WARN"])
' "$ROOT" "$ROUTE_TABLE" "$ERR")"; then
    read -r route_errors route_warnings <<< "${route_result##*$'\n'}"
    if [[ "$route_result" == *$'\n'* ]]; then
        printf '%s\n' "${route_result%$'\n'*}"
    fi
    ERR=$((ERR + route_errors))
    WARN=$((WARN + route_warnings))
else
    fail "python3 無法安全校驗 route-table.json（fail closed）"
fi

echo ""
echo "=========================================="
if [[ $ERR -gt 0 ]]; then
    echo "FAIL: $ERR 個錯誤 / $WARN 個警告"
    exit 1
elif [[ $WARN -gt 0 ]]; then
    echo "PASS (with warnings): $WARN 個警告"
    exit 2
else
    echo "PASS: 全部通過"
    exit 0
fi
