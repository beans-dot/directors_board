#!/bin/bash
# Linux 운영 서버에서 관리자가 검토한 뒤 실행한다. 자료 폴더/DB는 읽거나 수정하지 않는다.
set -euo pipefail
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
warn() { printf '주의: %s\n' "$*" >&2; }
[[ $(id -u) -eq 0 ]] || fail 'root로 실행하세요: sudo bash deploy/install-document-converter.sh'
command -v docker >/dev/null || fail 'Docker가 없습니다. 자동 설치하지 않습니다: https://docs.docker.com/engine/install/'
docker compose version >/dev/null 2>&1 || fail 'Docker Compose 플러그인이 필요합니다: https://docs.docker.com/compose/install/linux/'
docker info >/dev/null 2>&1 || fail 'Docker 데몬에 연결하지 못했습니다. Docker 상태를 확인하세요.'
for tool in curl openssl python3 systemctl; do
  command -v "$tool" >/dev/null || fail "필요한 프로그램이 없습니다: $tool"
done

PROJECT=depthm-converter
CONTAINER=depthm-document-converter
API_SERVICE=depthm-api.service
CONFIG=/etc/depthm/converter.env
API_ENV=/etc/depthm/api.env
HERE=$(cd -- "$(dirname -- "$0")" && pwd -P)
REPO=$(cd -- "$HERE/.." && pwd -P)
COMPOSE="$HERE/converter.compose.yml"
FONT_DIR="$REPO/web/public/fonts"
[[ -f "$COMPOSE" && -d "$FONT_DIR" ]] || fail 'Compose 파일과 web/public/fonts 폴더가 있는 실제 프로젝트에서 실행하세요.'
[[ "$FONT_DIR" != *$'\n'* && "$FONT_DIR" != *$'\r'* ]] || fail '프로젝트 경로에 줄바꿈이 있어 설정할 수 없습니다.'
[[ ! -L "$CONFIG" && ! -L "$API_ENV" ]] || fail '설정 파일이 심볼릭 링크입니다. 운영자가 경로를 확인한 뒤 직접 설정하세요.'
systemctl cat "$API_SERVICE" 2>/dev/null | grep -Eq '^[[:space:]]*EnvironmentFile=-?/etc/depthm/api\.env[[:space:]]*$' ||
  fail 'depthm-api.service에서 EnvironmentFile=-/etc/depthm/api.env를 읽도록 먼저 설정하세요.'

if docker container inspect "$CONTAINER" >/dev/null 2>&1; then
  owner=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$CONTAINER")
  service=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$CONTAINER")
  [[ "$owner" == "$PROJECT" && "$service" == document-converter ]] ||
    fail '같은 이름의 별도 컨테이너가 있습니다. 기존 설치는 변경하지 않습니다.'
  [[ -f "$CONFIG" ]] || fail '기존 컨테이너의 converter.env가 없습니다. 비밀키를 임의 변경하지 않습니다.'
fi

# 이 설치기가 쓴 제한된 값만 읽는다. api.env를 셸 스크립트로 실행하지 않는다.
read_setting() {
  [[ -f "$CONFIG" ]] || return 0
  sed -n "s/^$1=//p" "$CONFIG" | tail -n 1
}
IMAGE=${DEPTHM_CONVERTER_IMAGE:-$(read_setting DEPTHM_CONVERTER_IMAGE)}
IMAGE=${IMAGE:-onlyoffice/documentserver:latest}
SECRET=$(read_setting DEPTHM_CONVERTER_SECRET)
if [[ -f "$CONFIG" && -z "$SECRET" ]]; then fail 'converter.env에 기존 비밀키가 없습니다. 운영자가 확인하세요.'; fi
if [[ -z "$SECRET" ]]; then SECRET=$(openssl rand -hex 32); fi
[[ "$SECRET" =~ ^[0-9a-f]{64}$ ]] || fail '설치기 비밀키 형식이 올바르지 않습니다. 기존 설정을 확인하세요.'
[[ "$IMAGE" =~ ^onlyoffice/documentserver:[A-Za-z0-9_][A-Za-z0-9_.-]*$ || "$IMAGE" =~ ^onlyoffice/documentserver@sha256:[0-9a-f]{64}$ ]] ||
  fail '공식 onlyoffice/documentserver 이미지의 태그 또는 digest만 지정할 수 있습니다.'

docker pull "$IMAGE"
DIGEST=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$IMAGE" |
  grep -E '^onlyoffice/documentserver@sha256:[0-9a-f]{64}$' | head -n 1)
[[ -n "$DIGEST" ]] || fail 'pull한 이미지의 RepoDigest를 확인하지 못했습니다. 설정은 변경하지 않습니다.'
VERSION=$(docker run --rm --network none --entrypoint dpkg-query "$DIGEST" -W '-f=${Version}' onlyoffice-documentserver)
VERSION_NO_EPOCH=${VERSION#*:}
MAJOR=${VERSION_NO_EPOCH%%.*}
[[ "$MAJOR" =~ ^[0-9]+$ && "$MAJOR" -ge 10 ]] ||
  fail "ONLYOFFICE Docs 10.0 이상이 필요합니다. 확인한 버전: $VERSION. 기존 API 설정은 유지합니다."

mkdir -p /etc/depthm
TEMP_CONFIG=$(mktemp /etc/depthm/.converter.env.XXXXXX)
trap 'rm -f -- "$TEMP_CONFIG"' EXIT
printf 'DEPTHM_CONVERTER_IMAGE=%s\nDEPTHM_CONVERTER_SECRET=%s\nDEPTHM_CONVERTER_FONT_DIR=%s\n' \
  "$DIGEST" "$SECRET" "$FONT_DIR" >"$TEMP_CONFIG"
chmod 600 "$TEMP_CONFIG"
chown root:root "$TEMP_CONFIG"
mv -f -- "$TEMP_CONFIG" "$CONFIG"
export DEPTHM_CONVERTER_IMAGE="$DIGEST" DEPTHM_CONVERTER_SECRET="$SECRET" DEPTHM_CONVERTER_FONT_DIR="$FONT_DIR"
docker compose --project-name "$PROJECT" --env-file "$CONFIG" -f "$COMPOSE" up -d

healthy=false
for ((attempt=0; attempt<72; attempt++)); do
  state=$(docker inspect --format '{{.State.Health.Status}}' "$CONTAINER")
  if [[ "$state" == healthy ]]; then healthy=true; break; fi
  sleep 5
done
[[ "$healthy" == true ]] || fail '변환기 준비 시간이 초과되었습니다. docker logs depthm-document-converter로 확인하세요. API 설정은 변경하지 않았습니다.'
docker exec "$CONTAINER" /usr/bin/documentserver-generate-allfonts.sh
KOREAN_FONTS=$(docker exec "$CONTAINER" fc-list ':lang=ko')
if [[ -z "$KOREAN_FONTS" ]]; then
  warn '한글 지원 폰트를 확인하지 못했습니다. 대학에서 사용을 승인한 문서와 동일한 폰트를 web/public/fonts에 넣고 다시 실행하세요. 글꼴·줄바꿈이 달라질 수 있습니다.'
fi
[[ $(curl --fail --silent --show-error --connect-timeout 2 --max-time 5 http://127.0.0.1:8088/healthcheck) == true ]] ||
  fail '변환기 healthcheck가 true가 아닙니다. API 설정은 변경하지 않았습니다.'
RUNNING_VERSION=$(docker exec "$CONTAINER" dpkg-query -W '-f=${Version}' onlyoffice-documentserver)
[[ "$RUNNING_VERSION" == "$VERSION" ]] || fail '실행 중인 변환기 버전이 확인한 이미지와 다릅니다. API 설정은 변경하지 않았습니다.'

# 두 키만 교체하고 다른 줄은 보존한다. PID 1이 EnvironmentFile을 읽으므로 root:root 0600이다.
python3 - "$API_ENV" <<'PY'
import os
from pathlib import Path
import re
import sys
import tempfile

target = Path(sys.argv[1])
text = target.read_text(encoding='utf-8') if target.exists() else ''
lines = [line for line in text.splitlines(keepends=True)
         if not re.match(r'^\s*DEPTHM_CONVERTER_(URL|SECRET)\s*=', line)]
content = ''.join(lines)
if content and not content.endswith('\n'):
    content += '\n'
content += 'DEPTHM_CONVERTER_URL=http://127.0.0.1:8088\n'
content += 'DEPTHM_CONVERTER_SECRET=' + os.environ['DEPTHM_CONVERTER_SECRET'] + '\n'
fd, temporary = tempfile.mkstemp(prefix='.api.env.', dir=target.parent)
try:
    with os.fdopen(fd, 'w', encoding='utf-8') as stream:
        stream.write(content)
    os.chmod(temporary, 0o600)
    os.chown(temporary, 0, 0)
    os.replace(temporary, target)
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)
PY

systemctl restart "$API_SERVICE"
systemctl is-active --quiet "$API_SERVICE" || fail 'API 재시작 상태를 확인하세요: systemctl status depthm-api.service'
printf '%s\n' "변환기 준비 완료: ONLYOFFICE Docs $VERSION ($DIGEST)" \
  '아직 실제 문서 변환은 검증하지 않았습니다. 네 형식과 한글 모아찍기 문서로 업로드·화면·원본 다운로드를 확인하세요.' \
  '기존 nginx에는 proxy_read_timeout 240s 및 proxy_send_timeout 240s를 수동 반영한 뒤 nginx -t와 reload가 필요합니다.'
