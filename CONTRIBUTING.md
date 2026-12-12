# Contributing safely

## Before your first commit

1. Install [Gitleaks](https://github.com/gitleaks/gitleaks#installing) v8.30.1.
2. Enable the staged-secret check: `git config --local core.hooksPath .githooks`.
3. If you want email privacy, copy your exact GitHub noreply address from
   Settings > Emails, then run `git config --local user.email "YOUR_NOREPLY_ADDRESS"`.
   Enable "Keep my email addresses private" and "Block command line pushes that
   expose my email" in GitHub too. Existing commits retain their original identity.

The hook checks staged changes and redacts findings. CI independently scans Git
history, including contributors who do not install the hook. Never bypass a finding
without investigating it. Use obvious dummy values in examples and tests.

## Before publishing a PR or release

- Review `git diff --cached` and check `git var GIT_AUTHOR_IDENT`.
- Keep real credentials outside the repository. Ignore rules do not remove files
  already tracked by Git.
- Review screenshots, logs, attachments, and release notes for names, private
  email addresses, machine paths, customer data, and credentials.
- Run `gitleaks git --redact --log-opts="--all" .`, `npm test`, and `npm run check`.
- Submit a PR and wait for `check` and `Secret scan` to pass before merging.
- If a secret was published, revoke or rotate it immediately, then arrange cleanup.

## GitHub repository settings (maintainers)

- Enable secret scanning and push protection under Settings > Security.
- Protect `master`: require PRs and passing `check` and `Secret scan` checks,
  require branches to be up to date, and disallow force pushes and deletion.
- Keep Actions tokens read-only by default. Do not give untrusted PR code secrets.
- Review Dependabot updates and keep workflow Actions pinned to full commit SHAs.
# Live Qwen workflow check

From PowerShell inside a bb parent thread, run
`./scripts/workflow-smoke.ps1` against the installed provider. The check
uses `qwen3.8-flash(openai)` by default and stops before spawning if the
selected model is unavailable. Use `-Model` for another catalog ID and
`-Provider` for a separately installed development build.

Two child threads return a plan, ask a plain-text question, and repeat a
conversation receipt after the parent answers. The second case releases
the runtime after planning. The script prints thread and provider session
IDs, stops the workers, and keeps their timelines for inspection. Running
the check consumes model usage and exercises the installed build.

## Building the ACP bridge

Run `npm ci` and `npm run build`. The prepare script generates a plugin-local copy of the pinned SDK bridge with the Qwen maintenance command and journal verifier. Managed Git installations skip npm lifecycle scripts, so commit the generated bridge and its generator together. CI regenerates the bridge and checks the committed copy. The build checks the SDK digest so a dependency upgrade requires review of the backport. Remove the backport once the released SDK supports command selection and verified completion.

## Checkpoint editing

After `npm run build`, run `python scripts/checkpoint-built-test.py` for the offline launcher regression. This catches references to minifier helpers that are unavailable in the child process. Then run `python scripts/checkpoint-smoke.py` on Windows with npm Qwen Code 0.29.9 and Flash access. The script uses the built provider bridge directly. It creates a temporary workspace and Qwen home, copies the local settings into that home, and sends three short synthetic prompts. It does not install a plugin or change BB provider settings.

The smoke test checks BB turn boundaries against Qwen journal records, releases and resumes the source, rejects an unknown checkpoint, stages the checkpoint fork and sends the replacement via a second fork at the staged tip. It releases the staging connection before that second fork to exercise restoration in a fresh launcher. It compares the two histories. Run `python scripts/history-probe.py` separately to verify native ACP replay and compaction. Both scripts consume model usage.
