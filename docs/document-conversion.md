# 문서 자동 PDF 변환 운영 준비

이 구성은 **설치 준비 파일이며, 실제 서버 설치나 실제 문서 변환을 검증하지 않았습니다.** XLS, XLSX, HWP, HWPX를 올리면 API가 원본 바이트를 내부 변환기에 보내 PDF를 만들고 원본도 보관합니다. 화면은 기존 PDF 뷰어를 사용하므로 메모·필기를 계속 사용할 수 있습니다. `이 자료 내려받기`는 메모·필기를 포함한 PDF이고, 오른쪽의 `XLSX 형태로 다운받기` 등은 업로드한 원본입니다.

## 구성과 준비 사항

- ONLYOFFICE Docs **10.0 이상**이 필요합니다. `/converter/from-file`에 파일을 직접 전송하므로 원본을 공개하는 URL이나 외부 체험 서버가 필요하지 않습니다. [공식 파일 전송 변환 API](https://api.onlyoffice.com/docs/docs-api/additional-api/conversion-api/request-from-file)
- 운영 서버에 Docker Engine과 Compose 플러그인이 먼저 설치되어 있어야 합니다. 설치기는 Docker를 임의 설치하지 않으며 없으면 종료합니다. [Docker 설치](https://docs.docker.com/engine/install/), [Compose 설치](https://docs.docker.com/compose/install/linux/)
- 권장 여유 자원은 CPU 2코어, 메모리 4GB 이상, 디스크 40GB 이상입니다. 기존 API와 자료 저장 공간은 별도로 계산합니다. [ONLYOFFICE 공식 요구 사항](https://helpcenter.onlyoffice.com/docs/installation/community/docker/sys-reqs)
- Community 이미지에는 AGPL v3 라이선스가 적용됩니다. 기관 배포 방식과 변경·소스 제공 의무를 담당자가 확인하고, 필요한 경우 상용 라이선스를 검토합니다. [프로젝트 라이선스](https://github.com/ONLYOFFICE/DocumentServer/blob/master/LICENSE), [공식 제품 구분](https://www.onlyoffice.com/docs-editions.aspx)
- API 서비스가 `EnvironmentFile=-/etc/depthm/api.env`를 읽는지 확인합니다. 저장소의 `deploy/systemd/depthm-api.service`에는 이 항목이 있습니다. 기존 서비스 구성이 다르면 먼저 운영자가 반영합니다.

호스트의 `127.0.0.1:8088`만 변환기에 연결합니다. nginx에 이 포트나 변환기 경로를 공개하지 않습니다. API와 변환기는 동일한 비밀키로 JWT를 사용하며 `JWT_ENABLED=true`, `JWT_IN_BODY=true`입니다. 비밀키는 브라우저로 보내지 않습니다.

## 설치 파일 검토 후 실행

Linux 운영 서버의 실제 배포 프로젝트에서 다음을 실행합니다. 이 단계는 새 변환기 컨테이너를 시작하고, 준비 확인 후 API를 재시작합니다.

```bash
cd /var/www/depthm-app
sudo bash deploy/install-document-converter.sh
```

설치기는 처음에 공식 `onlyoffice/documentserver:latest`를 pull하고, 내려받은 이미지의 **RepoDigest**로 즉시 고정합니다. 임의의 `10.x` 태그는 가정하지 않습니다. 이미지 안의 `onlyoffice-documentserver` 패키지 버전이 10.0 미만이면 API 설정을 바꾸지 않고 종료합니다. 이후 같은 명령을 다시 실행하면 `/etc/depthm/converter.env`에 기록한 digest와 비밀키를 유지합니다.

전용 프로젝트 이름은 `depthm-converter`, 컨테이너는 `depthm-document-converter`입니다. 같은 이름의 다른 설치가 있으면 변경하지 않고 종료합니다. 동일한 Compose 프로젝트가 관리하는 컨테이너만 갱신합니다. 다른 서비스가 이미 8088 포트를 사용한다면 임의로 중지하지 말고 운영자가 충돌을 해결합니다.

비밀키는 첫 설치 때 `openssl rand -hex 32`로 생성합니다. `/etc/depthm/converter.env`는 이미지 digest·비밀키·폰트 경로를 보관합니다. 컨테이너 상태와 `/healthcheck`의 `true` 응답 및 실행 버전을 확인한 다음 `/etc/depthm/api.env`의 **다음 두 키만** 바꾸고 다른 설정은 보존합니다.

```text
DEPTHM_CONVERTER_URL=http://127.0.0.1:8088
DEPTHM_CONVERTER_SECRET=<설치기가 생성한 서버 전용 비밀키>
```

두 설정 파일은 `root:root`, 권한 `0600`입니다. systemd의 PID 1이 `EnvironmentFile`을 읽으므로 API 실행 사용자에게 파일 읽기 권한을 추가할 필요가 없습니다. 설정 파일을 저장소에 넣거나 내용을 화면·메신저에 복사하지 않습니다.

컨테이너 전용 데이터·캐시·로그는 Docker named volume을 사용합니다. 설치기는 기존 원본, SQLite, 회의자료 폴더를 읽거나 수정하지 않습니다. 버전·준비 확인 실패 시 API 설정은 유지하지만 새로 만든 변환기와 내려받은 이미지는 진단을 위해 남습니다. 기존 전용 변환기를 갱신하다 실패했다면 아래 절차로 이전 digest를 다시 지정합니다.

## 한글 글꼴과 모아찍기

프로젝트의 `web/public/fonts`를 실제 절대 경로로 확인하여 컨테이너의 `/usr/share/fonts/truetype/depthm`에 **읽기 전용**으로 연결합니다. 설치 시 폰트 목록을 생성하고 한글 지원 폰트가 없으면 경고합니다. 저장소에는 나눔고딕이 있지만 모든 문서의 원래 글꼴을 대체하지는 못합니다.

대학에서 사용을 승인한 **원문과 동일한 글꼴**을 준비해야 줄바꿈·표 크기·쪽 나눔 차이를 줄일 수 있습니다. 시스템에 설치되어 있다는 이유만으로 상용 글꼴을 복사하지 않습니다. 폰트를 추가한 뒤 설치기를 다시 실행해 목록을 갱신합니다. [공식 폰트 추가 방법](https://helpcenter.onlyoffice.com/docs/configuration/community/linux/install-fonts)

요구 사항은 **HWP·HWPX의 모아찍기 설정과 관계없이, 문서 1쪽이 PDF 1쪽이 되도록 출력하는 것**입니다. 변환 요청에는 모아찍기 옵션을 넣지 않습니다. 다만 ONLYOFFICE의 한글 변환은 내부적으로 문서를 다시 조판하므로 원래 한글 프로그램과 쪽 나눔이 같다는 보장은 없으며, 실제 결과는 아직 검증하지 않았습니다.

각 쪽에 `PAGE1`~`PAGE4`를 하나씩 넣은 4쪽 문서를 HWP·HWPX로 각각 준비합니다. 동일 본문을 일반 인쇄와 2쪽 모아찍기 설정으로 각각 저장한 뒤, 네 파일 모두 PDF 4쪽이고 각 PDF 쪽에 해당 표지만 하나 있는지 확인합니다. 실제 회의자료의 쪽 크기·표·이미지·글꼴도 비교합니다. 이 확인이 실패하면 모아찍기 요구를 충족한 것으로 운영하지 말고 변환 엔진을 조정해야 합니다. 그동안은 한글에서 모아찍기를 해제한 PDF를 직접 올릴 수 있습니다.

## nginx 대기 시간과 설치 확인

저장소의 `deploy/nginx/depthm.conf`에는 `/materials-api/`의 `proxy_read_timeout 240s;`, `proxy_send_timeout 240s;`가 들어 있습니다. **기존 서버의 nginx 설정은 파일 추가만으로 바뀌지 않습니다.** 운영자가 실제 설정의 해당 location에 반영한 뒤 다음을 실행합니다.

```bash
sudo nginx -t
sudo systemctl reload nginx
curl --fail http://127.0.0.1:8088/healthcheck
sudo docker exec depthm-document-converter dpkg-query -W onlyoffice-documentserver
sudo systemctl is-active depthm-api.service
```

기본 변환 제한은 180초이며 동시에 한 파일을 처리합니다. API에서 `DEPTHM_CONVERTER_TIMEOUT_MS`, `DEPTHM_CONVERTER_MAX_CONCURRENT`로 조절할 수 있지만 서버 자원과 nginx 대기 시간을 함께 검토합니다. 변환기 자체의 변환 API가 비활성화되어 있으면 업로드가 실패하므로 관리자 설정도 확인합니다.

## 실제 문서로 남은 검증

다음은 운영 연결 후 반드시 확인할 항목입니다. 자동 테스트의 가짜 변환기 응답으로 실제 ONLYOFFICE 결과를 보장할 수 없습니다.

1. XLS, XLSX, HWP, HWPX 각각 실제 문서를 올려 변환 완료 후에만 자료 목록에 보이는지 확인합니다. PDF 업로드도 그대로 동작하는지 확인합니다.
2. 엑셀의 여러 시트, 인쇄 영역·숨김 시트·가로/세로 배치, 한글의 표·이미지·원문 글꼴·쪽 나눔을 비교합니다. 위 HWP·HWPX 일반/모아찍기 4쪽 문서가 모두 한 쪽씩 출력되는지도 확인합니다.
3. 변환 PDF에서 메모와 필기를 작성하고, `이 자료 내려받기`와 전체 ZIP의 PDF에 기록이 포함되는지 확인합니다.
4. 네 형식의 원본 버튼으로 내려받은 파일이 업로드한 원본과 같은지 확인합니다. 원본에는 화면의 메모·필기가 추가되지 않아야 합니다.
5. Office→Office, Office→PDF, PDF→Office 교체 후 자료 이름·원본 버튼·기존 메모·수동 정렬을 확인합니다. Office→PDF 교체 후 원본 버튼은 없어져야 합니다.
6. 손상·암호화·30MB 초과 파일, 변환기 중지·시간 초과에서 명확한 오류를 보이고 실패한 교체가 기존 PDF와 원본을 바꾸지 않는지 확인합니다.
7. API·변환기 재시작 후 다시 열기·원본 다운로드·기존 PDF 필기 및 전체 회의자료 내려받기를 확인합니다.

## 이미지 갱신과 복구

갱신 전 현재 digest를 기록합니다. 비밀키 전체를 출력하는 `docker compose config`나 설정 파일 전체 출력을 사용하지 않습니다.

```bash
sudo docker inspect --format '{{.Config.Image}}' depthm-document-converter
sudo env DEPTHM_CONVERTER_IMAGE=onlyoffice/documentserver:latest bash deploy/install-document-converter.sh
```

새로 pull한 이미지도 버전을 확인한 뒤 실제 digest로 고정합니다. 갱신 후에는 위 실제 문서 검증을 반복합니다. 복구할 때는 첫 명령에서 기록한 **실제** digest를 `DEPTHM_CONVERTER_IMAGE`로 지정하여 같은 설치기를 실행합니다. API와 변환기의 비밀키는 변경하지 않습니다. Docker volume 삭제나 기존 자료·DB 초기화는 복구 절차에 포함하지 않습니다.

변환기가 연결되지 않아도 기존 PDF의 열람·필기·다운로드는 사용할 수 있습니다. Office 업로드가 실패하면 관리자가 문서를 PDF로 저장하여 올릴 수 있습니다.

이 버전이 등록한 PDF와 원본은 숨김 폴더의 파일을 DB로 연결합니다. 이전 API 버전으로 되돌려야 한다면 코드만 교체하지 말고, 그 코드와 맞는 사전 백업의 DB·자료 폴더도 서비스 중지 상태에서 함께 복구해야 합니다.
