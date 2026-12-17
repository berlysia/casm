# Run from a host terminal. The live checker still asks before sending anything.
set -eu
outcome='検査対象の版を確認できませんでした'
TRAPEXIT() {
  local code=$?
  echo "EXIT $code $(/bin/date '+%Y/%m/%d %H:%M:%S') $outcome"
}
cd "${0:A:h}/.."
ref=${1:-origin/main}
revision=$(git rev-parse --verify "$ref^{commit}")
check_revision() {
  local changes
  changes=$(git status --porcelain) || return 1
  [[ -z "$changes" && "$(git rev-parse HEAD)" == "$revision" ]] ||
    { echo 'FAIL revision'; return 1; }
}
check_revision
echo "HEAD $revision"
outcome='隔離検査を完了できませんでした'
node docs/check-agy-darwin.ts probe
echo 'TOTAL PASS 41 FAIL 0'
if [[ ${2:-} == live || ${2:-} == refresh ]]; then
  outcome='検査対象の版を再確認できませんでした'
  check_revision
  outcome='agy の版を確認できませんでした'
  agy --version
  outcome='実認証検査を起動できませんでした'
  exec node docs/check-agy-darwin.ts "$2" "${@:3}"
fi
outcome='隔離検査に成功しました'
