scope: bash-guard
note: Allow three exact command shapes the guard used to block: a clean glob read (`cat docs/*.md`), `cd /abs && git grep ... -- dir`, and a whole-command `python3 - <<'EOF'` script; the hook now uses the payload `cwd`.
