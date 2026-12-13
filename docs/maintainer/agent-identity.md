# Agent identity

The trusted launcher mints a short-lived GitHub App installation token before starting the agent. Grant only the resulting `GH_TOKEN` through the profile `env` list and the safety policy. Keep the private key outside every agent-readable path.

## Human setup

1. Create the `dhpk-agent` GitHub App under the maintainer account. Disable webhooks. Grant only repository permissions for Contents, Pull requests and Issues (write) and Actions (read).
2. Install the App on this repository only.
3. Generate an RSA private key. Store the PEM outside the workspace with mode `0600`. Keep it inaccessible to agents.
4. In the trusted launcher's environment set `DHPK_AGENT_APP_ID` and `DHPK_AGENT_APP_INSTALLATION_ID` to positive integer IDs and `DHPK_AGENT_APP_KEY_FILE` to the absolute key path. Leave `DHPK_AGENT_APP_API_URL` unset for `https://api.github.com`. Only use a trusted HTTPS endpoint or a loopback HTTP test stub with synthetic credentials.

## Helper contract

Run `node scripts/maintainer/agent-token.js --repo OWNER/REPO` from the workspace. The helper refuses symlinks, non-regular files, group or other access and keys resolving inside the current working directory tree.

It signs an RS256 JWT with the App ID as issuer, issued 60 seconds ago and expiring in nine minutes. It sends one POST to `/app/installations/{id}/access_tokens` with Bearer authorization, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28` and a 15-second timeout. It requests only the named repository with `contents: write`, `pull_requests: write`, `issues: write` and `actions: read`.

- Exit 0 prints only the token and a newline.
- Exit 2 names a missing, invalid or untrusted field on stderr before any request.
- Exit 3 reports the HTTP status when available for connection failures, timeouts, non-201 responses or missing or invalid token or expiry. Tokens containing whitespace or control characters are rejected.

Failures leave stdout empty. The helper never retries, uses ambient credentials, stores the JWT or token on disk, or logs secrets.

## Human verification

Replace both occurrences of `OWNER/REPO` with the installed repository. Expect `admin` to be false.

```sh
GH_TOKEN="$(node scripts/maintainer/agent-token.js --repo OWNER/REPO)" gh api repos/OWNER/REPO --jq .permissions
```

An empty assignment can let `gh` use an existing login. In automation check the helper exit code before invoking `gh` and abort on failure.

Launcher integration, the develop ruleset change and the `sync-develop` migration are separate follow-ups.
