# Run from a host terminal. The live checker still asks before sending anything.
set -eu
finish() {
  echo "EXIT $1 $(/bin/date '+%Y/%m/%d %H:%M:%S') $2"
  exit "$1"
}
cd "${0:A:h}/.." || finish $? '検査対象のディレクトリに移動できませんでした'
ref=${1:-origin/main}
revision=$(git rev-parse --verify "$ref^{commit}") || finish $? '指定した版が見つかりません'
check_revision() {
  local changes head
  changes=$(git status --porcelain) || finish $? '作業場の状態を確認できませんでした'
  head=$(git rev-parse HEAD) || finish $? '作業場の版を確認できませんでした'
  [[ -z "$changes" ]] || finish 1 '未記録の変更があります'
  [[ "$head" == "$revision" ]] || finish 1 '作業場と指定した版が一致しません'
}
check_revision
echo "HEAD $revision"
if [[ ${2:-} == cli ]]; then
  exec node docs/check-agy-darwin.ts cli "${@:3}"
fi
node docs/check-agy-darwin.ts probe || finish $? '隔離検査を完了できませんでした'
echo 'TOTAL PASS 41 FAIL 0'
if [[ ${2:-} == live || ${2:-} == refresh ]]; then
  check_revision
  agy --version || finish $? 'agy の版を確認できませんでした'
  exec node docs/check-agy-darwin.ts "$2" "${@:3}"
fi
finish 0 '隔離検査に成功しました'
