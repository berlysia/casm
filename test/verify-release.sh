#!/bin/sh
# Host check for casm's integration branch. Run the entire Playwright suite.
set -eu
TMPDIR=$(cd "${TMPDIR:-/tmp}" && pwd -P)
export TMPDIR
export CASM_RELEASE_UI=1
pnpm install --frozen-lockfile
pnpm exec playwright install --only-shell chromium webkit
pnpm run build:web
pnpm run typecheck
pnpm run lint
node --test --test-concurrency=2 --test-timeout=60000 \
  test/project-auto-policy.test.ts test/web-decisions-api.test.ts \
  test/project-cli-help.test.ts test/project-verify.test.ts \
  test/project-diagnostics.test.ts test/web-model-content.test.ts \
  test/web-model-status.test.ts test/web-model-timeline.test.ts \
  test/web-server.test.ts test/web-css.test.ts test/project-state.test.ts \
  test/progress.test.ts test/project-answer.test.ts test/project-watch.test.ts \
  test/project-release.test.ts test/project-upgrade.test.ts
pnpm run test:web --workers=2
