#!/usr/bin/env bash
# 书灯 RN/Expo iOS 构建入口：固定复用 .build，失败/中断清理临时产物，限制常驻构建上限。
# 用法：scripts/build-ios-rn.sh [Debug|Release] [--no-build]
# 可选 IOS_BUILD_JOBS=4 限制 xcodebuild 并发操作数。
set -Eeuo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_ENVIRONMENT:-}" != github-hosted || "${RUNNER_OS:-}" != macOS ]]; then
  echo '书灯 iOS 只在 GitHub 托管的 macOS runner 构建。请运行 Actions → iOS Simulator package。' >&2
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="${1:-Release}"
if [[ "$CONFIG" != "Debug" && "$CONFIG" != "Release" ]]; then
  echo "usage: $0 [Debug|Release] [--no-build]" >&2
  exit 2
fi
NO_BUILD="${2:-}"
JOBS_ARGS=()
if [[ ${IOS_BUILD_JOBS+x} ]]; then
  if [[ ! "$IOS_BUILD_JOBS" =~ ^[1-9][0-9]*$ ]]; then
    echo "IOS_BUILD_JOBS must be a positive integer" >&2
    exit 2
  fi
  JOBS_ARGS=(-jobs "$IOS_BUILD_JOBS")
fi
BUILD_ROOT="$ROOT/.build"
BUILD_DIR="$BUILD_ROOT/rn-ios"
DERIVED="$BUILD_DIR/derived"
TMP="$BUILD_DIR/tmp-$$"
ARTIFACT_ROOT="$BUILD_ROOT/artifacts/rn-ios"
MIN_FREE_GIB="${MIN_FREE_GIB:-30}"
MAX_BUILD_GIB="${MAX_BUILD_GIB:-20}"
MAX_ARTIFACT_GIB="${MAX_ARTIFACT_GIB:-3}"
KEEP_ARTIFACT="${KEEP_ARTIFACT:-0}"
SDK=iphonesimulator
DESTINATION="platform=iOS Simulator,id=${IOS_SIMULATOR_UDID:-1B9B9A35-F2D7-4D87-AB31-6B07D1B27D66}"
SIGNING_ARGS=()
if [[ -n "${IOS_DEVICE_UDID:-}" || "${IOS_DEVICE_BUILD:-0}" == "1" ]]; then
  SDK=iphoneos
  DESTINATION="generic/platform=iOS"
  if [[ -n "${IOS_DEVICE_UDID:-}" ]]; then
    DESTINATION="platform=iOS,id=$IOS_DEVICE_UDID"
  fi
  if [[ -z "${IOS_DEVELOPMENT_TEAM:-}" ]]; then
    echo "IOS_DEVELOPMENT_TEAM is required for an iPhone build" >&2
    exit 2
  fi
  SIGNING_ARGS=(-allowProvisioningUpdates "DEVELOPMENT_TEAM=$IOS_DEVELOPMENT_TEAM" CODE_SIGN_STYLE=Automatic)
  if [[ -n "${IOS_DEVICE_UDID:-}" ]]; then
    SIGNING_ARGS+=(-allowProvisioningDeviceRegistration)
  fi
fi

free_gib() { df -Pk "$ROOT" | awk 'NR==2 {printf "%d", $4/1024/1024}'; }
dir_gib() { du -sk "$1" 2>/dev/null | awk '{printf "%d", $1/1024/1024}' || echo 0; }
log() { printf '[build-ios-rn] %s\n' "$*"; }

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  rm -rf "$TMP"
  if [[ $code -ne 0 && "${KEEP_PARTIAL:-0}" != "1" ]]; then
    # 只清理本次未完成的临时/中间产物；derived 保留为可复用缓存。
    rm -rf "$ARTIFACT_ROOT/.partial"
  fi
  log "exit=$code free=$(free_gib)GiB"
  exit "$code"
}
trap cleanup EXIT INT TERM

available="$(free_gib)"
if (( available < MIN_FREE_GIB )); then
  log "可用空间 ${available}GiB < ${MIN_FREE_GIB}GiB，拒绝新增大型构建" >&2
  exit 3
fi
mkdir -p "$DERIVED" "$TMP" "$ARTIFACT_ROOT"
if (( $(dir_gib "$BUILD_ROOT") > MAX_BUILD_GIB )); then
  log ".build 超过 ${MAX_BUILD_GIB}GiB，先清理旧构建与可复用 derived 缓存" >&2
  "$ROOT/scripts/prune-project-artifacts.sh" --build-only
  rm -rf "$DERIVED"
fi
if [[ "${SIMULATE_FAIL:-0}" == "1" ]]; then
  mkdir -p "$TMP/partial"
  touch "$TMP/partial/not-kept"
  log "simulated failure for cleanup verification"
  exit 1
fi
if [[ "$NO_BUILD" == "--no-build" ]]; then
  log "skip xcodebuild (--no-build); derived=$DERIVED"
  exit 0
fi

log "config=$CONFIG sdk=$SDK free=${available}GiB derived=$DERIVED"
APP="$DERIVED/Build/Products/$CONFIG-$SDK/app.app"
if [[ "$SDK" == iphoneos ]]; then
  # Expo 重写 JS bundle 的阶段未声明输出。让 Xcode 重做应用签名，避免复用旧资源签名。
  rm -f "$APP/_CodeSignature/CodeResources"
fi
cd "$ROOT/apps/mobile/ios"
XCODEBUILD=(xcodebuild
  -workspace app.xcworkspace
  -scheme app
  -configuration "$CONFIG"
  -sdk "$SDK"
  -destination "$DESTINATION"
  -derivedDataPath "$DERIVED"
  ${JOBS_ARGS[@]+"${JOBS_ARGS[@]}"}
  ${SIGNING_ARGS[@]+"${SIGNING_ARGS[@]}"}
  build
)
printf '[build-ios-rn] argv:'
printf ' %q' "${XCODEBUILD[@]}"
printf '\n'
"${XCODEBUILD[@]}"

if [[ ! -d "$APP" ]]; then
  log "构建成功但找不到 app.app" >&2
  exit 1
fi
if [[ "$SDK" == iphoneos ]]; then
  codesign --verify --deep --strict "$APP"
fi
log "app=$APP size=$(du -sh "$APP" | awk '{print $1}')"

if [[ "$KEEP_ARTIFACT" == "1" ]]; then
  mkdir -p "$ARTIFACT_ROOT"
  stamp="$(date +%Y%m%d-%H%M%S)"
  if [[ "$SDK" == iphoneos ]]; then
    artifact_prefix="$CONFIG-iphoneos"
  else
    artifact_prefix="$CONFIG"
  fi
  dest="$ARTIFACT_ROOT/$artifact_prefix-$stamp"
  rm -rf "$ARTIFACT_ROOT/.partial"
  mkdir -p "$ARTIFACT_ROOT/.partial"
  ditto "$APP" "$ARTIFACT_ROOT/.partial/app.app"
  mv "$ARTIFACT_ROOT/.partial" "$dest"
  ln -sfn "$dest/app.app" "$ARTIFACT_ROOT/latest.app"
  # 只保留最新一份 artifact，且总量不超过 MAX_ARTIFACT_GIB；重复构建不累积。
  while IFS= read -r old; do rm -rf -- "$old"; done < <(
    find "$ARTIFACT_ROOT" -maxdepth 1 -type d -name "$artifact_prefix-[0-9]*" -print0 2>/dev/null       | xargs -0 ls -dt 2>/dev/null | tail -n +2
  )
  while (( $(dir_gib "$ARTIFACT_ROOT") > MAX_ARTIFACT_GIB )); do
    oldest="$(find "$ARTIFACT_ROOT" -maxdepth 1 -type d -name "$artifact_prefix-[0-9]*" -print0 2>/dev/null | xargs -0 ls -dt 2>/dev/null | tail -1)"
    [[ -z "$oldest" ]] && break
    rm -rf -- "$oldest"
  done
fi
log "done"
