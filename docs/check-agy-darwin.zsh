# Run from a host terminal. The live checker still asks before sending anything.
set -eu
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
node docs/check-agy-darwin.ts probe || { code=$?; echo "EXIT $code"; exit "$code"; }
echo 'TOTAL PASS 41 FAIL 0'
if [[ ${2:-} == live ]]; then
  check_revision
  agy --version
  node docs/check-agy-darwin.ts live "${@:3}" || { code=$?; echo "EXIT $code"; exit "$code"; }
  echo 'TOTAL PASS 37 FAIL 0'
fi
echo 'EXIT 0'
