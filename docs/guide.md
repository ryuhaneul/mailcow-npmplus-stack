# Mailcow + NPMplus + CrowdSec 구성 가이드

> NPMplus(리버스 프록시) + CrowdSec(WAF)를 Mailcow 앞단에 배치하고,
> 도메인별로 서비스를 분리하는 최종 구성 가이드.
>
> **이 문서는 git clone 후 base 도메인만 변경하면 동일 구성을 재현할 수 있도록 작성됨.**

---

## 아키텍처

```
[인터넷]
    │
    ├── :80/443 ──→ [NPMplus + CrowdSec WAF]
    │                  │
    │                  ├── mail.DOMAIN ─────→ webmail:8080 (웹메일)
    │                  ├── mailcow.DOMAIN ──→ nginx-mailcow:8443 (관리 UI, 기본 꺼짐)
    │                  │     └── /toolkit/ ─→ toolkit-mailcow:5000
    │                  └── mail-npm.DOMAIN ─→ 127.0.0.1:81 (NPM 대시보드)
    │
    ├── :25/465/587 ──→ [postfix-mailcow] (직접 노출)
    └── :143/993 ─────→ [dovecot-mailcow] (직접 노출)
```

### 핵심 설계

| 항목 | 결정 | 이유 |
|------|------|------|
| MAILCOW_HOSTNAME | `mail.DOMAIN` 유지 | Postfix HELO, Autodiscover, SPF/DKIM에 사용 |
| Mailcow HTTP 포트 | `127.0.0.1:8080/8443` | 외부 직접 접근 차단, NPM 경유만 허용 |
| SSL 인증서 | NPM이 발급, 볼륨 공유로 Mailcow에 전달 | acme-mailcow 비활성화, 단일 인증서 관리 |
| acme-mailcow | `sleep infinity` + `restart: "no"` | NPM이 인증서 담당하므로 비활성화 |
| 웹메일 | 전용 도메인 루트 서빙 | 사용자 웹메일과 관리 화면 분리 |

---

## 사전 요구사항

### DNS 레코드

```
mail.DOMAIN         A    SERVER_IP
mailcow.DOMAIN      A    SERVER_IP  # 공개 웹 임시 재개용 선택 레코드
mail-npm.DOMAIN     A    SERVER_IP
```

`mail.DOMAIN`은 기존 MX 레코드와 동일합니다. `mail-npm.DOMAIN`을 추가하고, `mailcow.DOMAIN`은 공개 웹을 사용할 때만 준비합니다. 기존 mailcow DNS를 삭제할 필요는 없습니다.

### 디렉토리 구조

```
/home/
├── mailcow-dockerized/     # Mailcow (git clone)
├── npmplus/                 # NPMplus + CrowdSec
├── webmail/                # Mailstack Webmail
└── mailcow-toolkit/         # Toolkit (optional)
```

---

## 1. NPMplus + CrowdSec

### 외부 이미지 버전 고정·변경

스택 외부 이미지는 태그와 다이제스트를 함께 고정합니다. 현재 고정판은 NPMplus `2026-11-18-r1`, CrowdSec `v1.7.8`이며, 정확한 다이제스트는 아래 예시와 레포의 `npmplus/docker-compose.yml`에 있습니다. `docker compose pull`은 이 다이제스트의 이미지만 받으므로 유지합니다.

update는 pull 전에 런타임 compose의 대상 서비스 `image:`가 예전 기본 이미지의 `:latest` 또는 태그 없는 값일 때만 백업 후 레포 고정값으로 바꿉니다. 백업은 같은 폴더의 `docker-compose.yml.bak-<날짜시각>.<고유값>`이며 경로와 변경 내용을 로그에 남깁니다. 다른 설정·주석·들여쓰기는 보존합니다. 운영자가 다른 특정 태그나 다이제스트를 지정했다면 **“레포 고정값과 다름 — 그대로 둠, 맞추려면 docs 절차”** 경고만 남기고 그 값을 유지합니다.

판을 올릴 때에는 **시험 서버에서 먼저 변경·검증 → 레포 compose의 태그·다이제스트와 이 문서 예시 갱신 → 운영 update** 순서로 진행합니다. 운영자는 update 전에 `/home/npmplus/docker-compose.yml`의 `image:`를 레포와 비교하세요. 다른 버전을 직접 지정해 둔 서버를 레포와 맞추려면 먼저 런타임 compose를 별도 백업하고, 대상 서비스의 `image:` 값만 레포 값으로 직접 옮긴 뒤 update를 실행합니다. 설치 경로를 바꾼 서버는 해당 경로를 사용합니다. **현재 실행 중인 판이 레포 고정판보다 새로우면, 이 동기화·update로 낮은 판이 기동될 수 있습니다.** 변경 전 백업과 호환성을 확인하며 자동 버전 판단은 하지 않습니다.

Toolkit도 시험 서버에서 먼저 확인한 뒤 `toolkit/Dockerfile`의 Python 태그·다이제스트와 `toolkit/requirements.txt`의 15개 정확한 판을 함께 갱신합니다(현재 Python `3.12.15-slim-trixie`, 다이제스트 `sha256:a6e34c598f2467ed0e9a8d349809fcd8b5c603269512df273a0bb1784edc11b1`, Docker Hub 갱신 2026-10-09). 새 설치는 이 파일들을 복사하며, update는 실제 빌드 폴더의 예전 기본 FROM 줄·범위 지정 4줄 requirements만 각각 백업 후 이전하고 운영자 수정은 경고만 남겨 보존합니다. 경고가 난 서버를 수동으로 맞추려면 `/home/mailcow-toolkit`의 두 파일을 백업하고 FROM 줄과 requirements만 레포 고정값으로 옮긴 뒤 update를 실행하세요. 기반 다이제스트가 바뀌면 기반 레이어가, requirements 내용이 바뀌면 COPY와 pip 설치 레이어가 무효화되어 다음 `docker compose build --pull toolkit-mailcow`에 반영됩니다. 이미 같은 기반 다이제스트라면 해당 기반 캐시를 재사용해도 같은 판입니다.

### 1.1 Bouncer 키 생성

```bash
openssl rand -hex 32 > /home/npmplus/.env.key
echo "CROWDSEC_BOUNCER_KEY=$(cat /home/npmplus/.env.key)" > /home/npmplus/.env
rm /home/npmplus/.env.key
```

### 1.2 docker-compose.yml

```yaml
# /home/npmplus/docker-compose.yml
services:
  npmplus:
    image: zoeyvid/npmplus:2026-11-18-r1@sha256:de97158ec24f463ce2b7fe6bbac58afe0ee9f4e2eb6beed380b9af041b1abcf6
    container_name: npmplus
    restart: always
    ports:
      - "80:80"         # NPMplus 내부 리스닝 포트는 80/443 (8080 아님)
      - "443:443"
      - "127.0.0.1:81:81"  # 관리 UI — localhost only
    environment:
      TZ: Asia/Seoul
      INITIAL_ADMIN_EMAIL: "${NPM_ADMIN_EMAIL}"
      INITIAL_ADMIN_PASSWORD: "${NPM_ADMIN_PASSWORD}"
      LOGROTATE: "true"
    volumes:
      - npmplus-data:/data
    networks:
      - npmplus-net
      - mailcow-network
    depends_on:
      - crowdsec

  crowdsec:
    image: crowdsecurity/crowdsec:v1.7.8@sha256:2f527c9bb8b367120eb08b82890aa912ce96bfa1ada93dda0721700e4b4e0dde
    container_name: crowdsec
    restart: always
    environment:
      TZ: Asia/Seoul
      COLLECTIONS: "crowdsecurity/nginx crowdsecurity/http-cve ZoeyVid/npmplus crowdsecurity/appsec-crs"
      BOUNCER_KEY_npmplus: "${CROWDSEC_BOUNCER_KEY}"
      DISABLE_SCENARIOS: "crowdsecurity/http-generic-bf crowdsecurity/appsec-native crowdsecurity/crowdsec-appsec-outofband"
      DISABLE_ONLINE_API: "true"
    volumes:
      - npmplus-data:/npmplus-data:ro    # NPM 로그 읽기 전용
      - crowdsec-data:/var/lib/crowdsec
      - crowdsec-config:/etc/crowdsec
    networks:
      - npmplus-net

    healthcheck:
      test: ["CMD", "cscli", "lapi", "status"]
      interval: 30s
      timeout: 10s
      retries: 5
      start_period: 30s
volumes:
  npmplus-data:
  crowdsec-data:
  crowdsec-config:

networks:
  npmplus-net:
  mailcow-network:
    external: true
    name: mailcowdockerized_mailcow-network
```

### 1.3 주의사항

- **포트 매핑**: NPMplus 컨테이너 내부에서 80/443/81을 리스닝한다 (8080/8443 아님).
- **인증서 저장 경로**: `/data/tls/certbot/live/npm-{ID}/` (표준 `/etc/letsencrypt/` 아님). NPMplus가 자동으로 마이그레이션함.
- **`/etc/letsencrypt` 볼륨 불필요**: 마운트하면 NPMplus가 마이그레이션 후 제거를 요구함.
- **Mailcow 네트워크 참여 필수**: `mailcow-network`에 연결해야 `nginx-mailcow`, `toolkit-mailcow` 등 내부 컨테이너에 접근 가능.

### 1.4 CrowdSec 보안 필터

CrowdSec는 NPMplus의 `npmplus` 형식 접근 로그를 수집해 반복 공격 IP를 차단하고, AppSec(CRS PL1, 임계 5)로 요청을 검사합니다. setup·update가 리스너·규칙·프로필·바운서 설정을 적용합니다. CAPI 연결과 외부 결정 수신은 끄며, 로컬 경보에서만 IP 차단 결정을 만듭니다. AppSec 장애 시 요청은 통과합니다(`passthrough`). `LOGROTATE=true`는 접근 로그 생성·순환에 필요합니다. 환경변수만으로 바운서는 켜지지 않으므로 NPMplus `/data/crowdsec/crowdsec.conf`도 스택이 관리합니다. stream 시간 초과를 피하도록 `REQUEST_TIMEOUT=10000`을 사용합니다.

| `.env` 키 | 기본값 | 설명 |
|---|---|---|
| `WAF_ENABLE` | `true` | 키가 없어도 켬. `false`면 스택 관리 설정을 원복하고 바운서를 끔 |
| `WAF_MODE` | `block` | `block`: 공격 요청 403. `detect`: 요청을 통과시키고 경보만 기록(튜닝용) |
| `WAF_ALLOWLIST` | 빈 값 | 쉼표로 나눈 IP·CIDR. IP 차단 결정만 제외하며 AppSec 요청 403은 유지 |

setup·update는 이 세 키를 `.env`에 쓰거나 변경하지 않습니다. 운영 기본값은 `block`입니다. 기존 설치도 키가 없으면 다음 update부터 켜집니다. 튜닝 전 이를 막거나 필터를 해제하려면 서버 `.env`에 `WAF_ENABLE=false`를 직접 적고 update를 실행하세요. 스택이 관리하던 설정만 원복하고 기존 profiles를 복구합니다. 웹메일이 켜져 있으면 정규화한 웹메일 호스트에만 본문·검색·암호 필드 예외를 적용하며, 다른 호스트와 메서드에는 적용하지 않습니다. NPM 관리 `/api/nginx/`에는 필요한 규칙 두 개만 제외합니다. `appsec-default`와 `generic-rules`를 중복으로 싣지 않으며(중복 rule ID는 기동 실패), 403 반복을 다시 밴으로 키우지 않는 로컬 시나리오를 사용합니다. 설정이 같으면 파일 쓰기와 CrowdSec SIGHUP을 생략합니다. setup은 Phase7에서 설정을 적용하고 Phase10 마지막의 기존 NPMplus 재시작 한 번으로 읽힙니다. 그 사이 실패하면 파일만 적용된 상태일 수 있으며 다음 setup의 마지막 재시작이나 update 재시작에서 반영됩니다. update의 기존 NPMplus 재시작은 DNS 캐시 갱신을 위해 한 번 유지합니다.


관리 파일이 마지막 적용 해시와 다르면 setup·update는 파일을 보존하고 중단합니다.
예외는 `WAF_ENABLE=true`이고 CrowdSec·NPMplus 관리 manifest 전체에서
`/var/lib/crowdsec/data/crs-setup.conf` 하나만 달라졌으며, 현재 내용의 SHA-256이
2026-11-19 확인한 공식 Hub 기본값
`7a80c9d46a00cd25b1071dfef7617f7aefc9ca2ce95603a0287a64b2ee072f48`과 같을 때뿐입니다.
컨테이너 재생성으로 이 기본값이 복원된 경우 기존 트랜잭션 경로에서 관리 설정을
다시 렌더·적용하고 검사 후 CrowdSec를 reload합니다. 실행 중 외부 다운로드는 없습니다.
다른 편집, 함께 바뀐 파일, 새 Hub 기본값은 자동 복구하지 않으므로 수동 검토하세요.


공개 웹을 끈 동안에도 임시 복구를 위해 예외 설정은 유지됩니다. 다음 메일 서비스 예외는 `mailcow.${DOMAIN}` 호스트에만 적용합니다. NPM 관리 API 예외는 표에 적은 두 Host에만 적용합니다. AppSec 규칙 제거는 block의 in-band·detect의 out-of-band에서만 실행하며, 다른 호스트·메서드·경로에는 적용하지 않습니다.

| 요청 | 예외 | 근거 |
|---|---|---|
| Host `127.0.0.1:81`·`mail-npm.${DOMAIN}`의 POST `/api/nginx/{proxy-hosts,redirection-hosts,streams}`·PUT 같은 경로의 `/<숫자ID>` | `forward_*`·`forwarding_*` 키 오탐인 930120만 제외. 920350·다른 공격 검사는 유지 | [고정 NPMplus 모델](https://github.com/ZoeyVid/NPMplus/blob/a30a95471e667a8207c2a349422e4ce9492fcc95/frontend/src/api/backend/models.ts#L95-L237), [JSON 키 변환](https://github.com/ZoeyVid/NPMplus/blob/a30a95471e667a8207c2a349422e4ce9492fcc95/frontend/src/api/backend/base.ts#L36-L40) |
| POST `/Microsoft-Server-ActiveSync` | Content-Type이 `application/vnd.ms-sync.wbxml`·`message/rfc822`일 때만 920420·920180·932260 제외 | ActiveSync WBXML·MIME 발송·빈 본문 실측, [MS-ASHTTP](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-ashttp/f1dda4f4-5a06-4761-8ae6-38189eb649a8) |
| PROPFIND `/.well-known/caldav`·`/.well-known/carddav` | 끝 `/` 유무 두 형태에서만 911100 제외 | DAV 클라이언트 계정 발견 실측 |
| PROPFIND·REPORT·PROPPATCH·MKCOL·MKCALENDAR·MOVE `/SOGo/dav/…` | 911100 제외. PUT·DELETE는 기존 허용 메서드 유지. COPY는 [SOGo 구현](https://github.com/Alinto/sogo/blob/master/SoObjects/SOGo/SOGoContentObject.m#L452-L465)이 405를 반환하므로 예외 없음 | [CalDAV RFC 4791](https://www.rfc-editor.org/rfc/rfc4791.html#section-5.3), [CardDAV RFC 6352](https://www.rfc-editor.org/rfc/rfc6352.html#section-6.3.1), [WebDAV RFC 4918](https://www.rfc-editor.org/rfc/rfc4918.html#section-9) |
| PUT `/SOGo/dav/…` | Content-Type이 `text/calendar`·`text/vcard`일 때만 920420 제외 | 일정·연락처 업로드 실측. CRS가 이 MIME 본문을 파싱하지 않아 `.ics`·`.vcf` 본문 값은 검사하지 않음 |
| POST `/inc/ajax/sieve_validation.php` | 리터럴 폼 필드 `script`만 CRS 검사 제외 | Sieve `require [...]`·기본 프리셋 실측 |
| POST `/api/v1/add/filter`·`/api/v1/edit/filter` | 리터럴 폼 필드 `attr`만 CRS 검사 제외 | Sieve를 담은 JSON 문자열, [mailcow 필터 수정](https://github.com/mailcow/mailcow-dockerized/blob/master/data/web/templates/edit/filter.twig) |
| POST `/SOGo/so/<사용자>/Preferences/save` | 사용자 경로 한 구간으로 한정해 942220·930120만 제외 | 기본값 `CDefaultsSize=4294967295`와 `Forward` 필드명 오탐. `.forward`가 `ARGS_NAMES`의 소문자 필드명과 매치하며 배열 키도 있어 리터럴 필드 예외로 처리할 수 없음 |

CalDAV·CardDAV의 위 PUT 예외는 원래 MIME 규칙이 요청 전체를 막던 것을 허용합니다. `text/calendar`·`text/vcard` 본문의 명령 문자열·HTML 값도 CRS 검사 대상이 아닙니다. 쓰기에는 SOGo 로그인 인증이 필요하며, 저장한 일정·연락처를 화면에 표시할 때의 이스케이프는 SOGo가 담당합니다. 인증 없는 PUT의 401 거절은 이번 로컬 CrowdSec 시험에서 미확인입니다. 허용하지 않은 MIME(`application/x-custom`)으로 보낸 같은 원시 공격 본문은 403이고, 유효한 JSON으로 감싼 공격도 403이며, Preferences/save에서도 다른 SQLi·XSS·RCE·경로 이동 검사는 유지됩니다. 다만 `Content-Type: application/json`에 JSON이 아닌 원문을 보내면 본문이 해석되지 않아 호스트·경로와 관계없이 본문 값은 검사되지 않습니다(이 예외 추가 전부터 같은 동작 — 알려진 한계).

시험 VM에서는 합성 데이터로 `WAF_MODE=detect`를 설정하고 update → 정상 동작·공격 재현 → `cscli alerts list`·`cscli alerts inspect ID`로 확인 → 필요한 호스트·경로·필드만 예외 조정 → `WAF_MODE=block`으로 update → 정상 요청 통과와 공격 403을 다시 확인하세요. 예외 변경은 스택의 렌더 원본을 수정해 검토·검증한 뒤 배포합니다. 컨테이너 파일만 직접 수정하면 다음 update가 다시 적용할 수 있습니다. Coraza v1.7.8에서는 예외를 리터럴 필드 키 → 개별 규칙 → 요청 단위 순으로 좁혀 적용합니다. 정규식·`ARGS` 전체·`ARGS_NAMES` 예외는 기대대로 작동하지 않습니다. 본문 검사 한도 10MiB를 넘는 첨부는 업로드 경로에서만 본문 검사를 제외합니다.

block은 스캐너 규칙 913100 외의 일반 AppSec 경보를 취소하므로 무엇이 막았는지 경보에 남지 않을 수 있습니다. **운영에서 detect를 쓰면 경보와 CrowdSec DB에 사용자 입력이 남을 수 있습니다.** block에서 오탐 신고가 오면 필요한 짧은 시간만 detect로 내려 같은 동작을 재현하고, 경보를 확인해 예외를 조정한 다음 block으로 복귀하세요. 종료 후 `docker exec crowdsec cscli alerts delete --all`로 경보를 삭제하세요. 이 명령은 모든 경보를 지우므로 필요한 조사 내용을 먼저 확인합니다. 스택은 경보를 자동 삭제하지 않습니다.

- **IP 밴**: `docker exec crowdsec cscli decisions list --ip 203.0.113.10`으로 확인하고 `docker exec crowdsec cscli decisions delete --ip 203.0.113.10`으로 해제합니다. 반복 오탐이면 로컬 시나리오와 allowlist를 검토합니다.
- **AppSec 요청 오탐**: 밴을 해제하거나 allowlist에 넣어도 요청 403은 유지됩니다. 해당 규칙과 호스트·메서드·경로·필드를 확인해 좁은 예외를 추가합니다.

NPMplus 호스트 필드 `npmplus_crowdsec_appsec`는 **이름과 반대로 `true`면 AppSec 꺼짐**입니다. 관리·웹메일 호스트에서 이 값이 켜져 있으면 verify가 WARN을 냅니다. verify는 바운서 최근 pull·AppSec 응답·로그 파싱·CAPI 비활성·모드를 확인하고, 비관리 웹메일 호스트에 `--resolve <호스트>:443:127.0.0.1`로 로컬 CRS XSS 요청을 보내 헤어핀 문제를 피합니다. block은 403, detect는 앱 도달과 실제 로그 IP의 결정 0을 확인합니다. 정상 요청도 403이면 판정 불가로 실패하고, 비관리 호스트나 detect의 요청 로그가 없으면 이유를 표시해 SKIP합니다.

---

## 2. Mailcow 설정 변경

### 2.1 mailcow.conf

```bash
# 변경하는 항목만 (나머지는 기본값 유지)
MAILCOW_HOSTNAME=mail.DOMAIN          # 변경하지 않음!
HTTP_PORT=8080                        # 기본 80 → 8080
HTTPS_PORT=8443                       # 기본 443 → 8443
HTTP_BIND=127.0.0.1                   # 기본 빈값 → localhost only
HTTPS_BIND=127.0.0.1                  # 기본 빈값 → localhost only
SKIP_LETS_ENCRYPT=n                   # 기본값 유지 (acme는 override에서 비활성화)
```

> `HTTP_BIND=127.0.0.1`이 핵심. 빈값이면 0.0.0.0 바인딩으로 WAF 우회 경로가 됨.

### 2.2 docker-compose.override.yml

```yaml
# /home/mailcow-dockerized/docker-compose.override.yml
services:
  # --- NPM 인증서 볼륨 공유 ---
  nginx-mailcow:
    volumes:
      - npmplus-data:/npm-data:ro
  dovecot-mailcow:
    volumes:
      - npmplus-data:/npm-data:ro
  postfix-mailcow:
    volumes:
      - npmplus-data:/npm-data:ro

  # --- acme-mailcow 비활성화 ---
  acme-mailcow:
    restart: "no"
    entrypoint: ["sleep", "infinity"]

  # --- Toolkit (optional) ---
  toolkit-mailcow:
    build: /home/mailcow-toolkit
    container_name: toolkit-mailcow
    restart: always
    working_dir: /app
    command: ["gunicorn", "-b", "0.0.0.0:5000", "-w", "2", "--access-logfile", "-", "main:app"]
    volumes:
      - /home/mailcow-toolkit/config.yml:/config/config.yml:ro
      - /home/mailcow-toolkit/data:/data      # 팀 분배 변경 전 필터 백업 (4.2)
    networks:
      mailcow-network:
    labels:
      - "com.docker.compose.project=mailcowdockerized"

volumes:
  npmplus-data:
    external: true
    name: npmplus_npmplus-data
```

### 2.3 SSL 인증서 심볼릭 링크

NPM이 발급한 인증서를 Mailcow가 사용하도록 심볼릭 링크 생성.

```bash
cd /home/mailcow-dockerized/data/assets/ssl/

# 기존 인증서 백업
cp cert.pem cert.pem.bak.acme
cp key.pem key.pem.bak.acme

# 심볼릭 링크 생성 (컨테이너 내부 경로로!)
rm -f cert.pem key.pem
ln -s /npm-data/tls/certbot/live/npm-{CERT_ID}/fullchain.pem cert.pem
ln -s /npm-data/tls/certbot/live/npm-{CERT_ID}/privkey.pem key.pem
```

> **중요**: 심볼릭은 **컨테이너 내부 경로** `/npm-data/...`를 가리켜야 한다.
> 호스트에서는 dangling symlink이지만, `npmplus-data` 볼륨이 `/npm-data:ro`로
> 마운트된 컨테이너(nginx, dovecot, postfix) 안에서는 정상 resolve된다.

> `{CERT_ID}`는 NPM에서 `mail.DOMAIN` 인증서 발급 후 확인. NPM API로 조회:
> ```bash
> curl -skL -b cookies http://127.0.0.1:81/api/nginx/proxy-hosts | python3 -m json.tool
> ```
> 해당 proxy host의 `certificate_id`가 cert 디렉토리명 (`npm-2`, `npm-3` 등).

### 2.4 Mailcow 업데이트 시 주의

mailcow 업데이트 뒤 `update.sh`가 mailcow 망 NAT(`iptables -t nat -C POSTROUTING ! -o br-mailcow -s <IPV4_NETWORK>.0/24 -j MASQUERADE`, `<IPV4_NETWORK>`는 `mailcow.conf` 값)와 mailcow 컨테이너 기동을 확인하고, NAT가 빠졌으면 같은 규칙을 `-A`로 다시 넣습니다.
업데이트 중에도 NAT를 1초마다 확인해 누락 시 즉시 복구하며, 감시 종료 뒤 동일한 MASQUERADE 규칙이 중복됐으면 하나만 남깁니다.

`update.sh`가 `cert.pem`/`key.pem`에 `cp`를 시도하는데, dangling symlink에는
쓸 수 없어서 경고가 뜬다 (`cp: not writing through dangling symlink`).
**이 경고는 무시해도 된다** — 심볼릭 자체는 유지되고 컨테이너 안에서 정상 동작한다.

---

## 3. 웹메일

웹메일 설치·주소·TLS·망 구성은 [웹메일 운영](#10-웹메일)을 따릅니다.

---

## 4. Toolkit 설정 (optional)

### 4.1 config.yml

```yaml
# /home/mailcow-toolkit/config.yml
mailcow:
  api_url: "https://nginx-mailcow:8443"    # 포트 8443 필수!
  api_key: "YOUR_MAILCOW_API_KEY"

toolkit:
  secret_key: "RANDOM_SECRET"
  modules:
    - groups
    - syncjobs
    - shares
```

> `api_url` 포트를 `8443`으로 맞춰야 한다. Mailcow nginx가 기본 443이 아닌
> 8443에서 리스닝하기 때문.

화면 오른쪽 위 해/달 버튼으로 라이트·다크 테마를 전환한다(선택은 브라우저에 저장, 저장 전에는 시스템 설정을 따른다). 다크 테마에서만 배경에 별 장식이 로드된다.

### 4.2 팀 분배 관리 (groups 모듈)

"팀"은 메일박스의 mailcow **prefilter**(활성, 메일박스당 1개)에서 맨 앞 단계(`{ }` 밖)에 있는 `redirect :copy "<주소>";` 줄로 정해진다. 그 줄의 주소가 **구성원**이고, 팀 메일함으로 온 메일의 사본을 받는다. 구성원이 1명 이상인 메일함이 팀이다. 별칭(alias)은 쓰지 않으며 서버의 별칭은 건드리지 않는다.

**그룹 관리 화면**: 팀 카드(팀 주소·구성원 수·구성원 이름/주소), 검색(팀·구성원), [구성원 추가](메일박스를 검색해 선택, 이미 구성원인 사람은 제외), [빼기](확인 후; 마지막 1명은 비활성). 받은 메일을 통째로 다른 메일함으로 넘기는 메일함(`redirect "<주소>";` 만 있는 경우)은 아래에 읽기 전용으로 나온다. 내용을 해석할 수 없거나 안전하게 고칠 수 없는 필터(활성 prefilter 2개 이상, 구성원 앞에 `stop`/`discard`/이동 명령, 구성원 줄에 다른 명령이 같이 있음 등)는 편집 버튼 없이 "mailcow 필터 화면에서 직접 수정"으로 표시된다.

**메일박스 생성 화면**: 일괄 생성 위의 팀 버튼(여러 개 선택 가능)을 고르면, **생성에 성공한 계정만** 선택한 팀에 구성원으로 추가된다. 결과 표에 "생성 결과"와 팀별 "팀 분배" 결과가 따로 나오고, 분배에 실패한 칸은 [다시 시도]로 분배만 다시 한다(이미 구성원이면 변경 없이 성공). 분배가 실패해도 메일박스는 삭제되지 않는다. 팀 목록을 못 불러오면 안내 한 줄만 나오고 생성은 그대로 된다.

**저장 방식**: 넣기·빼기는 그 줄 하나만 추가·삭제하고 나머지 원문은 그대로 둔다. 저장할 때마다 파일 잠금 → 조회 → 백업 기록 → 저장 직전 재조회(다르면 "다른 곳에서 바뀌었습니다" 409) → `edit/filter`(script_data 만 변경) → 재조회 확인 순서로 처리한다. mailcow 필터 화면에서 동시에 저장하는 경우까지 막아 주지는 않는다.

**백업**: `/home/mailcow-toolkit/data/filter-backups/YYYY-MM.jsonl` (컨테이너 안 `/data/filter-backups/`, 디렉터리 0700·파일 0600). 변경마다 `{id, ts, mailbox, filter_id, action, address, before, after}` 한 줄을 mailcow 호출 **전에** 기록하고, 시도가 끝나면 `{id, result: "saved"|"conflict"|"error", ts}` 한 줄을 이어 쓴다. 필터를 되돌릴 때는 해당 줄의 `before` 를 그 메일함 필터의 스크립트로 복원한다.

**기존 설치에 마운트 추가** (메일 서비스는 건드리지 않는다. 전체 `update.sh` 와 별개):

```bash
sudo <스택 레포>/scripts/apply-toolkit-data-mount.sh   # 멱등: 디렉터리 생성 + override 에 마운트가 없을 때만 한 줄 추가(.bak 백업)
cd /home/mailcow-dockerized && docker compose up -d --build toolkit-mailcow
```

신규 설치는 `setup.sh` 가, 전체 업데이트는 `update.sh` 5단계가 같은 일을 한다. Toolkit 디렉터리를 백업본으로 복원(롤백)할 때도 `data/filter-backups` 는 지우거나 덮어쓰지 말고 보존한다(변경 전 필터 원문의 유일한 사본이다).

`config.yml` 의 `toolkit.modules` 에 `groups` 가 있어야 노출된다. 생성 화면의 팀 버튼은 `groups` 모듈이 꺼져 있으면 안내 한 줄로 대체된다.

### 4.3 공유 권한 (shares 모듈)

다른 메일박스의 **받은편지함(INBOX) 하나**를 읽기 전용(`lookup` `read`)으로 공유한다.
Toolkit → "공유 권한" 에서 주인 메일박스를 고르고, 공유받을 사람을 선택해 [공유] / [회수].
권한 처리는 mailcow dockerapi 의 `doveadm acl` 로 수행하며, 부여·회수 직후 `get_acl` 로 다시 읽어
반영되지 않았으면 화면에 빨간 알림을 띄운다. 권한(`lookup` `read`)·폴더(INBOX)는 코드 고정이다.

`config.yml` 의 `toolkit.modules` 에 `shares` 가 있어야 노출된다.

#### 공유 폴더 첫 열기 지연 제거 (`apply-dovecot-shared-index.sh`)

mailcow 기본 설정은 공유 namespace 의 INDEX 를 주인 메일함 안(`~/Maildir/Shared/%%u`)에 따로 만들어,
공유받은 폴더를 처음 열 때 인덱스를 처음부터 다시 만들어 오래 걸린다. 이 스크립트는 공유 namespace 의
INDEX 를 주인 본인 INDEX 와 같은 위치(`/var/vmail_index/%%u`)로 옮긴다.

```bash
sudo scripts/apply-dovecot-shared-index.sh            # 적용 (바뀐 게 있을 때만 반영, 아래 참고)
sudo scripts/apply-dovecot-shared-index.sh --check    # 적용 여부만 확인 (공유 INDEX·캐시·목록 색인 설정 모두 적용됨=0, 아니면 1)
sudo scripts/apply-dovecot-shared-index.sh --revert   # mailcow 원본 설정으로 복구 (공유 INDEX + extra.conf 관리 블록)
```

- `MAILCOW_DIR` 환경변수로 mailcow 경로 지정 (기본 `/home/mailcow-dockerized`).
- `data/conf/dovecot/shared_namespace_hc.conf` 를 만들고 `dovecot.conf` 의 include 한 줄을 교체한다.
  변경 전 `dovecot.conf.bak-shared-index-<날짜시각>` 로 백업.
- 공유 namespace 설정이 바뀌면 `dovecot-mailcow` 를 재시작한다. extra.conf 설정(아래)만 바뀌면 컨테이너 재시작 없이
  `doveadm reload` 로 설정을 다시 적용한다(활성 IMAP/POP 세션은 재접속).
- `setup.sh` 는 설치 시, `update.sh` 는 Phase 4 에서 자동으로 `apply` 를 호출한다
  (mailcow 업데이트가 `dovecot.conf` 를 덮어쓴 경우 재적용).

#### 정렬 캐시 보존 (`mail_cache_unaccessed_field_drop`)

Dovecot(2.3.11+)은 캐시 정리(purge) 때 `mail_cache_unaccessed_field_drop` 기간(기본 `30 days`) 동안 접근 없는 캐시 필드를
`YES`→`TEMP` 로 내리고, 그 기간의 2배가 지나면 제거한다. 제거된 필드(날짜 정렬 등에 쓰는 정보)는 다음에 필요할 때 다시 만들어야
해서 오래 안 연 폴더의 첫 열기가 느려질 수 있다. 같은 스크립트가 mailcow 영구 설정 파일
`data/conf/dovecot/extra.conf`(mailcow 업데이트로 덮이지 않음)에 관리 블록을 넣어 이 값을 `3650 days` 로 올린다(전역, 모든 메일함).
이 값은 사실상 보존(약 10년 뒤 `TEMP`, 20년 뒤 제거)이지 "영구"나 "절대 삭제 안 함"이 아니다. 이미 사라진 캐시를 되살리지는 않는다.

```
# BEGIN mailcow-npmplus-stack (apply-dovecot-shared-index.sh)
mail_cache_unaccessed_field_drop = 3650 days
mailbox_list_index = no
# END mailcow-npmplus-stack
```

같은 블록의 `mailbox_list_index = no` 는 공유받지 않은 다른 사용자의 폴더에 `STATUS` 로 메일 수·안 읽은 수가 노출되는 것을 막는다.
공유 namespace 에만 한정할 수 없어 전역으로 적용하며, 대신 메일함 목록 색인 가속을 사용하지 않는다.
기존 캐시 한 줄만 있는 관리 블록도 재실행하면 새 내용으로 갱신한다.

- 블록 밖의 기존 `extra.conf` 내용은 수정하지 않는다. 파일이 있으면 변경 전 `extra.conf.bak-shared-index-<날짜시각>` 로 백업.
- 블록 밖에 `mail_cache_unaccessed_field_drop` 또는 `mailbox_list_index` 가 이미 있거나 BEGIN/END 표식이 불완전·중복이면 **아무것도 바꾸지 않고** 오류로 종료한다(출력된 문제를 직접 정리 후 재실행).
- 적용 후 `doveconf -h mail_cache_unaccessed_field_drop` 로 `3650 days`, `doveconf -h mailbox_list_index` 로 `no` 를 확인한다(`--check` 도 두 실행 중 값을 확인).
- `--revert` 는 `extra.conf` 의 관리 블록 제거(`30 days` 로 돌아왔는지 확인)와 함께 **공유 namespace include 도 mailcow 원래대로 되돌린다.**
- extra.conf 설정만 빼려면 `--revert` 를 쓰지 말고 `extra.conf` 의 관리 블록만 지운 뒤 `docker compose exec -T dovecot-mailcow doveadm reload` 를 실행한다(공유 INDEX 설정은 유지).
- `doveadm reload` 가 실패하거나 중단된 뒤에는 파일이 이미 같아서 `apply` 를 다시 실행해도 reload 를 다시 하지 않는다.
  그 경우 `docker compose exec -T dovecot-mailcow doveadm reload`(또는 dovecot 재시작)를 직접 실행한다.

### 4.4 Gmail 필터 변환 도구 (`tools/gmail-filter-to-sieve.html`)

Gmail 설정 → 필터에서 내보낸 `mailFilters.xml` 을 웹메일에 가져올 Sieve 스크립트로 바꾸는 단일 HTML 파일이다. 서버에 설치하는 것이 아니라 **이 파일 하나를 직원에게 전달**하면 된다. 더블클릭으로 열어 XML 을 끌어다 놓으면 브라우저 안에서만 변환하고(외부 요청·업로드 없음), 필터별 변환 결과·경고, 만들어질 폴더, 생성된 스크립트(복사 버튼)가 한 화면에 나온다. 사용자는 웹메일 설정 → 필터에서 Sieve 스크립트를 가져오고 검토한 뒤 활성화한다(한 번에 하나만 켜지므로 기존 스크립트나 웹메일 필터 화면에서 만든 필터는 꺼진다 — 붙여 넣기 전에 기존 스크립트를 복사해 두면 되돌릴 수 있다). 자세한 단계와 주의사항은 화면 아래 안내에 있다.

- 소스는 `tools/gmail2sieve/`(`core.js` 변환 엔진, `app.html` 화면). 산출물은 `node tools/gmail2sieve/build.js` 로 다시 만들고, `--check` 로 커밋본이 최신인지 확인한다.
- 테스트: `node tools/gmail2sieve/core.test.js`, `node tools/gmail2sieve/app.test.js`.

---

---

## 5. NPM Proxy Host 설정

Mailcow를 먼저 기동한 후 NPMplus를 올리고, NPM 관리 UI에서 설정.

### 5.1 초기 계정

`docker-compose.yml`의 `INITIAL_ADMIN_EMAIL` / `INITIAL_ADMIN_PASSWORD` 환경변수로
첫 기동 시 관리자 계정이 자동 생성된다. `setup.sh`는 이 방식을 사용하므로 수동 생성 불필요.

> 로그인 시 토큰은 response body가 아닌 **쿠키 `access_token`**으로 전달된다.

### 5.2 Proxy Host 구성

| 설정 | 기본값 | 동작 |
|---|---|---|
| `MAILCOW_WEB_PUBLIC_ENABLE` | false | mailcow 관리 UI·SOGo·ActiveSync/DAV·Toolkit 외부 프록시 공개 여부. 누락·빈 값도 false |
| `ADMIN_ACCESS_LIST` | 빈 값 | NPM의 IP 접근 목록 이름. 켜진 mailcow 웹·mail-npm 및 선택한 새 관리 앱에 적용 |

NPM에서 인증 사용자 없이 IP `allow` 항목이 하나 이상 있는 목록을 먼저 만들고, 서버 `.env`에 `ADMIN_ACCESS_LIST=admin-ips`를 적으세요. setup은 관리 호스트 생성 전에, update는 변경을 시작하기 전에 목록을 검증하며 실패하면 중단합니다. 목록 이름을 비우면 기존 접근 제한을 보존합니다. mailcow 공개 정책은 이 목록 및 관리 앱 활성 여부와 독립적으로 NPM API를 조회하며, 조회 불가는 실패입니다. mailcow 웹을 true로 켤 때는 지정한 IP 목록 적용·재조회 확인을 먼저 끝낸 뒤 enable합니다. 다른 기존 제한이나 자체 접근 설정 Custom Location은 자동으로 덮어쓰지 않고 재개를 중단합니다. mail-npm/새 관리 앱은 기존 ACL 처리 방식을 유지합니다. update는 없는 호스트를 만들지 않습니다.

NPMplus 기본 신뢰 범위에 포함된 사설 IP 클라이언트가 스택에 직접 연결하면 X-Forwarded-For로 허용 IP를 사칭할 수 있습니다. 사내 적용 전 내부 직접 접근 경로를 확인하세요.

관리 IP 밖에서는 mailcow 사용자 화면과 Toolkit도 막힙니다. 웹메일의 암호 변경 대행은 내부 `nginx-mailcow:8443`을 사용하므로 이 제한의 영향을 받지 않습니다. 접근 거절은 403이며 인증 사용자 목록은 거부하므로 기본 인증 창을 추가하지 않습니다.

자기 IP를 빠뜨리면 NPM 관리 화면에도 들어갈 수 없으므로, 적용 전에 허용 IP를 확인하고 [잠김 복구 절차](#관리-화면-접근-제한-뒤-403)를 준비하세요.

**되돌리기:** 키를 지워도 이미 붙은 목록은 자동으로 떼지 않습니다. NPM 화면에서 두 호스트를 공개로 바꾸거나, 적용 전 `/root/mailcow-admin-access-backup-<날짜시각>-<고유값>/hosts-before.json`에 저장된 접근 목록 값으로 되돌리세요. 백업은 디렉터리 700·파일 600으로 저장합니다. 다른 호스트·전달 설정은 변경하지 마세요. verify는 읽기 전용으로 검사하며 키가 비었을 때 공개 호스트는 WARN, 호스트가 없으면 SKIP입니다.

#### mail.DOMAIN → 웹메일

| 항목 | 값 |
|------|-----|
| Forward Scheme | `http` |
| Forward Host | `webmail` |
| Forward Port | `8080` |
| SSL Certificate | Let's Encrypt (신규 발급) |
| Force SSL | Yes |
| Advanced Config | `client_max_body_size 30m;` (첨부 기본 한도 25MiB + 5MiB) |

### Mailcow 웹 공개 설정과 임시 복구

기본 `MAILCOW_WEB_PUBLIC_ENABLE=false`는 `mailcow.DOMAIN` 공개 프록시만 끕니다. 신규 false setup은 호스트를 만들지 않고, 기존 호스트는 ID·인증서·ACL·사용자 설정을 보존한 채 disable합니다. 기존 설치의 설정 키가 없거나 비어 있어도 다음 update에서 끕니다. update·setup은 이 선택 키를 `.env`에 추가하거나 바꾸지 않습니다. 잘못된 값은 변경 전에 실패합니다.

`nginx-mailcow`는 내부 PHP/API, 암호 변경 대행, 메일 설정 등에 필요하므로 끄지 마세요. 새 웹메일과 새 관리 앱, 내부 API, SMTP/IMAP 및 `mail.DOMAIN` 인증서 공유는 유지됩니다. 공개 Toolkit·SOGo·ActiveSync·CalDAV/CardDAV는 같은 호스트이므로 함께 접근할 수 없습니다. SOGo용 WAF 예외는 임시 재개를 위해 남겨 두며, 비활성 호스트는 ACME 템플릿 재저장·검증 대상에서 제외됩니다.

필요한 초기 암호 변경·TOTP 등록·사용자 2FA 작업 때만 다음 순서로 잠깐 켜세요.

1. 관리자가 서버 `.env`의 `MAILCOW_WEB_PUBLIC_ENABLE=true`를 직접 설정합니다. 지정 IP 목록이 있으면 현재 접속 IP가 포함되는지 먼저 확인합니다.
2. 기존 호스트가 있으면 `sudo bash scripts/update.sh --non-interactive --skip-mailcow-update`를 실행합니다. ACL 적용과 재조회가 성공한 뒤 enable하고 상태를 다시 확인합니다. 신규 false 설치처럼 호스트가 없으면 update는 실패하며 setup 필요를 안내합니다. 이 경우 true 설정 뒤 `sudo bash scripts/setup.sh`를 실행해야 합니다. setup은 시스템 설치 작업도 수행하므로 안내를 먼저 확인하세요.
3. `mailcow.DOMAIN` DNS와 유효한 인증서를 확인한 뒤 필요한 작업을 마칩니다. 장기 비활성 호스트의 인증서 자동 갱신 성공은 보장하지 않습니다. 만료됐다면 NPM에서 갱신/재발급을 확인하세요. 이는 `mail.DOMAIN`의 메일 TLS 인증서와 별개이며 메일용 인증서를 끄거나 삭제하면 안 됩니다.
4. 관리자가 설정을 false로 돌리고 같은 update 명령으로 다시 disable한 뒤 `sudo bash scripts/verify.sh`로 확인합니다. 스크립트는 설정을 자동으로 되돌리지 않습니다.

앱의 `ADMIN_PENDING_ACTION`, 암호 변경 오류·2FA fallback 링크와 문구는 그대로입니다. 공개 웹이 꺼져 있으면 해당 링크를 쓸 수 없으므로 운영자가 위 절차로 임시 재개해야 합니다. 일반 로그인·메일 흐름과 이러한 선행 작업을 구분하세요.

verify는 false일 때 NPM API의 absent/disabled를 확인하고 공개 HTTP 200·443 인증서 검사는 건너뜁니다. 기본 페이지 200은 mailcow 공개 상태의 근거가 아닙니다. true일 때 enabled 및 지정 ACL 일치를 확인합니다. API 조회 실패/상태 불일치는 FAIL이며 전체 verify가 nonzero로 종료합니다. setup/update의 필수 정책 검사 실패도 warn-only 검증으로 완화되지 않습니다.

대상은 정확한 단일 `mailcow.DOMAIN` 도메인과 `https://nginx-mailcow:8443` upstream인 호스트뿐입니다. 중복·복수 도메인·다른 대상은 변경 없이 중단합니다. 실패 시 현재 상태와 private 백업을 먼저 확인하고 재실행하세요. 호스트·DNS·인증서를 삭제하거나 실패 복구 명목으로 자동 enable하지 않습니다. 코드를 이전 버전으로 되돌려도 실제 enabled/ACL은 자동 복원되지 않습니다. 복구가 필요하면 설정 true로 명시적으로 재개하세요. NPM UI에서만 enable하면 false인 다음 update가 다시 끕니다.

#### mailcow.DOMAIN → Mailcow Admin + Toolkit (true일 때만 생성/공개)

| 항목 | 값 |
|------|-----|
| Forward Scheme | `https` |
| Forward Host | `nginx-mailcow` |
| Forward Port | `8443` |
| SSL Certificate | Let's Encrypt (신규 발급) |
| Force SSL | Yes |

> Toolkit은 NPM이 아닌 Mailcow 내부 nginx에서 프록시한다 (`site.toolkit.custom`).
> `setup.sh`가 자동으로 설치하므로 NPM Advanced Config에 추가할 필요 없음.

#### mail-npm.DOMAIN → NPM Dashboard

| 항목 | 값 |
|------|-----|
| Forward Scheme | `https` |
| Forward Host | `127.0.0.1` |
| Forward Port | `81` |
| SSL Certificate | Let's Encrypt (신규 발급) |
| Force SSL | Yes |

### 5.3 ACME Challenge 주의사항

NPMplus는 **모든 proxy host에 `/.well-known/acme-challenge/` location을 자동 생성**한다.
Advanced Config에 같은 location을 수동으로 추가하면 `duplicate location` 에러가 발생한다.

→ acme-mailcow로의 챌린지 프록시는 **불가능**. 그래서 인증서는 NPM이 담당하고,
볼륨 공유 + 심볼릭으로 Mailcow에 전달하는 방식을 사용한다.

---

## 6. 작업 순서 (신규 구축)

```
1. Mailcow 설치 + mailcow.conf 패치
   └── HTTP_PORT=8080, HTTPS_PORT=8443, *_BIND=127.0.0.1
   └── docker compose up -d → 네트워크 생성됨

2. docker-compose.override.yml 설치
   └── npmplus-data 볼륨 공유, acme 비활성화, toolkit 추가

3. NPMplus + CrowdSec 설치
   └── INITIAL_ADMIN_EMAIL/PASSWORD로 관리자 자동 생성

4. 웹메일 빌드 + 환경 생성 + 전용 망 구성
   └── 웹메일 전용 망과 mailcow TCP 중계, IMAP/SMTP/TLS 환경 생성

5. NPM Proxy Host 생성 + SSL 인증서 발급
   └── mail.DOMAIN, mail-npm.DOMAIN (mailcow.DOMAIN은 공개 설정 true일 때만)

6. SSL 심볼릭 링크 생성
   └── mail.DOMAIN 인증서의 cert ID 확인 후 symlink

7. 인증서 리로드 크론 설치 + 검증
```

> `setup.sh`가 위 순서를 자동으로 수행한다. 수동 구축 시 참고.

### 기존 Mailcow에 추가 구축 시

```
1. Mailcow 중지 (80/443 포트 해제)
2. mailcow.conf + override 수정
3. NPMplus + CrowdSec 설치 → 80/443 점유
4. Mailcow 재기동 (내부 포트)
5. NPM에서 인증서 발급 + Proxy Host 생성
6. SSL 심볼릭 링크 생성
7. 검증
```

---

## 7. 인증서 갱신 후 서비스 리로드

NPM이 인증서를 자동 갱신하지만, Mailcow의 dovecot/postfix는 갱신된 인증서를
자동으로 리로드하지 않는다. 서버 크론으로 주기적 리로드 필요:

```bash
# /etc/cron.d/mailcow-cert-reload (또는 서버 crontab)
0 4 * * * root /usr/local/sbin/mailcow-cert-reload
```

> 매일 04:00에 postfix/dovecot 리로드. 인증서가 변경되지 않아도 리로드는 무해함.

setup·update는 cron이 없으면 설치하고, 스택의 옛 두 줄과 정확히 같으면 `.bak.<날짜시각>`으로 백업 후 교체합니다. 다른 사용자 내용은 보존하고 경고합니다. reload 도구는 실행 시 compose 서비스 라벨로 대상을 각각 하나씩 찾으며, 실패와 성공을 `logger -t mailcow-cert-reload`로 기록합니다. update는 로컬 993·465 중 하나라도 `cert.pem`과 만료일이 다른 것으로 확인되면 레포의 reload 도구를 한 번 자동 실행합니다(IMAP·POP 연결이 한 번 끊깁니다). 확인 불가인 포트는 경고하며, 불일치가 확인되지 않으면 자동 실행하지 않습니다. 그 밖에는 매일 04:00 cron으로 리로드합니다. verify는 대상의 개수와 로컬 993·465 인증서의 만료일이 `cert.pem`과 같은지 확인합니다.
> nginx-mailcow은 심볼릭을 통해 매 요청 시 읽으므로 별도 리로드 불필요.

### 7.1 옛 호스트별 SNI 인증서 정리

자동 정리는 CA가 발급한 일반 인증서를 전제로 하며, DNS 값 안에 구분자를 흉내 낸 비정상 인증서는 구별하지 못합니다.

`data/assets/ssl/<호스트>/`에 `domains`·`cert.pem`·`key.pem`이 모두 남아 있으면 Dovecot이 시작할 때 그 인증서를 SNI 설정에 넣습니다. 기본 `cert.pem`을 NPM 인증서로 바꾸거나 reload만 해서는 이 경로가 바뀌지 않아, update마다 reload가 반복될 수 있습니다. verify는 기본 인증서와 만료일이 다른 디렉터리를 FAIL로 표시합니다. update는 해당 디렉터리의 `domains` 이름이 모두 기본 NPM 인증서의 DNS SAN에 포함되면 자동 정리합니다. 대소문자를 무시한 정확 일치와 맨 왼쪽 라벨 전체의 와일드카드(예: `*.example.com`은 `mail.example.com`만, `a.b.example.com`·`example.com`은 제외)를 지원합니다. 부분 와일드카드·IP SAN은 인정하지 않습니다. 조건을 충족하지 못하거나 검사할 수 없는 디렉터리는 이유를 경고하고 보존합니다. 파일이 미완비인 디렉터리는 INFO로 표시하며 검사에서 제외합니다.

자동 정리는 디렉터리를 SSL 디렉터리 밖 `/root/mailcow-sni-backup-<날짜시각>-<임의값>/`(700)로 이동하고 Dovecot·Postfix를 한 번에 재시작합니다. Dovecot master를 최대 60초 기다린 뒤, 남은 옛 디렉터리가 원래 보존하기로 한 목록과 같은지 재검사합니다. 실패하면 이동한 디렉터리를 모두 원위치하고 두 서비스를 다시 재시작하며 경고합니다. update는 계속 진행하고 verify가 남은 문제를 표시합니다. 정리 뒤 기존 993·465 대조를 하므로 이미 일치하면 추가 reload를 하지 않습니다. 이동 경로·백업·재시작 시각은 update 로그와 `mailcow-cert-reload` 시스템 로그에 남습니다.

자동 정리 조건을 충족하지 못한 경우, 검사에 표시된 디렉터리가 NPM 인증서로 대체할 옛 설정인지 확인한 뒤, 해당 디렉터리만 SSL 디렉터리 **밖으로** 백업 이동하고 두 서비스를 재시작합니다. 재시작 중 메일 연결이 끊길 수 있습니다. 백업에는 개인키가 있으므로 아래처럼 접근 권한이 제한된 위치를 사용합니다.

```bash
cd /home/mailcow-dockerized
SNI_DIR=mail.example.com  # verify에 표시된 디렉터리 이름으로 변경
backup_dir=$(mktemp -d /root/mailcow-sni-backup.XXXXXX)
mv -- "data/assets/ssl/$SNI_DIR" "$backup_dir/"
docker compose restart dovecot-mailcow postfix-mailcow

# mailcow.conf의 MAILCOW_HOSTNAME을 사용해 두 포트를 확인
source ./mailcow.conf
openssl s_client -connect 127.0.0.1:993 -servername "$MAILCOW_HOSTNAME" </dev/null 2>/dev/null | openssl x509 -noout -enddate
openssl s_client -connect 127.0.0.1:465 -servername "$MAILCOW_HOSTNAME" </dev/null 2>/dev/null | openssl x509 -noout -enddate
docker compose exec -T dovecot-mailcow openssl x509 -in /etc/ssl/mail/cert.pem -noout -enddate
```

세 만료일이 같은지 확인하고 스택의 `scripts/verify.sh`를 다시 실행합니다. 되돌려야 하면 백업한 디렉터리를 원래 위치로 옮기고 같은 두 서비스를 재시작합니다. `domains`에 여러 이름이 있으면 해당 이름들의 SNI 응답도 각각 확인합니다. 자동 정리 백업도 되돌릴 때에는 로그에 표시된 백업의 해당 디렉터리를 `data/assets/ssl/`로 `mv`한 뒤 두 서비스를 재시작합니다. 원래 위치에 같은 이름이 이미 있으면 덮어쓰지 말고 먼저 확인하세요. 인증서 파일은 삭제하지 않습니다.

---

## 8. 트러블슈팅

### 관리 화면 접근 제한 뒤 403

자기 IP가 목록에 없으면 SSH로 `ssh -L 8181:127.0.0.1:81 <서버>`를 실행한 뒤 브라우저에서 `https://127.0.0.1:8181`에 로그인해 목록에 자기 IP를 추가하세요. 키를 지우는 것만으로 제한이 풀리지는 않습니다. 해제하려면 NPM 화면에서 두 관리 호스트를 공개로 바꾸거나 [5.2의 백업 절차](#52-proxy-host-구성)로 접근 목록 값만 되돌리세요.

### unbound-mailcow unhealthy

Docker 재시작/업데이트 후 `mailcow-network`의 iptables MASQUERADE 규칙이
누락되면 unbound가 외부 DNS를 resolve하지 못해 unhealthy 상태가 된다.

```bash
# 확인
docker exec mailcowdockerized-unbound-mailcow-1 ping -c1 1.1.1.1

# 해결: Docker 데몬 재시작 (iptables 규칙 재생성)
systemctl restart docker
# 모든 컨테이너가 restart: always이므로 자동 복구됨
```

### Mailcow update.sh 인증서 경고

```
cp: not writing through dangling symlink 'data/assets/ssl/cert.pem'
```

무시 가능. 업데이트 스크립트가 인증서를 복사하려 하지만 dangling symlink라
실패한다. 심볼릭 자체는 유지되고 컨테이너 안에서 정상 resolve됨.

### NPM proxy host 생성 시 duplicate location

NPMplus가 `/.well-known/acme-challenge/`를 자동 생성하므로 Advanced Config에
같은 location을 넣으면 에러. **Advanced Config에 ACME challenge location을 넣지 말 것.**

### NPM proxy host가 conf를 생성하지 않음

DB의 `meta` 컬럼에 `nginx_online: false`가 캐싱되면 conf가 생성되지 않는다.
해당 host를 API로 삭제 후 재생성하면 해결:

```bash
curl -skL -b cookies -X DELETE http://127.0.0.1:81/api/nginx/proxy-hosts/{ID}
curl -skL -b cookies -X POST http://127.0.0.1:81/api/nginx/proxy-hosts \
  -H "Content-Type: application/json" \
  -d '{ ... }'
```

### 메일 발송 후 수신 서버에서 거부 (554 5.7.1)

DNS 미설정 시 수신 서버의 rspamd 스코어가 임계값을 초과하여 거부된다.

| 항목 | 감점 | 해결 |
|------|------|------|
| PTR(rDNS) 미설정 | ~10.5 | ISP에 PTR 설정 요청 |
| MX 레코드 없음 | ~4.0 | MX 레코드 추가 |
| A 레코드 없음 (HELO 호스트) | ~1.3 | mail.DOMAIN A 레코드 추가 |
| DKIM 서명 실패 | ~0.0-1.0 | DKIM DNS 레코드 추가 |

SPF만으로는 감점 상쇄가 불충분. 최소 **MX + A + PTR** 설정이 필요하다.

### firewalld + Docker iptables 충돌

firewalld가 active인 서버에서 Docker 네트워크가 추가/재생성될 때
MASQUERADE 규칙이 누락될 수 있다. Docker 데몬 재시작으로 해결.

---

## 9. 검증 체크리스트

> `scripts/verify.sh`가 아래 항목을 자동으로 확인합니다.

### 웹 서비스

- [ ] `https://mail.DOMAIN` → 웹메일 로그인 페이지 (200)
- [ ] `https://mailadmin.DOMAIN` → 선택한 웹메일 관리 화면 (IP 접근 제한)
- [ ] false: NPM API에서 mailcow 호스트 없음 또는 disabled, 공개 HTTP/SSL 검사는 SKIP
- [ ] true: mailcow 호스트 enabled 및 지정 ACL 일치; 허용 IP에서 관리 UI·Toolkit 접근 확인
- [ ] `https://mail-npm.DOMAIN` → NPM 대시보드 (200)

### 메일 프로토콜

- [ ] IMAP (993 SSL) 로그인 정상
- [ ] SMTP (465 SSL) 발송 정상
- [ ] 외부 발송/수신 테스트

### 보안

- [ ] `curl http://SERVER_IP:8080` → Connection refused (외부 차단)
- [ ] `curl http://SERVER_IP:8443` → Connection refused (외부 차단)
- [ ] CrowdSec WAF: `scripts/verify.sh`의 바운서·AppSec·로그 파싱·모드별 요청 검사 확인
- [ ] SSL 인증서 유효성 (웹 + 메일 프로토콜)

### 인증서

- [ ] NPM에서 3개 도메인 인증서 발급 확인
- [ ] Mailcow SSL 심볼릭 resolve 확인: `docker exec nginx-mailcow ls -la /npm-data/tls/certbot/live/`
- [ ] `openssl s_client -connect mail.DOMAIN:993` → 유효한 인증서
- [ ] `openssl s_client -connect mail.DOMAIN:465` → 유효한 인증서


## 10. 웹메일

메일스택 웹메일은 `/home/webmail`에 설치되는 별도 컨테이너입니다. 개인 메일 자격으로 IMAP·SMTP·ManageSieve를 사용하며, 주소록·보낼 주소·사내 도메인은 열 단위 SELECT만 허용한 `webmail_ro` 계정으로 읽습니다. 세션은 메모리에 있으므로 웹메일 재시작·업데이트 후에는 사용자 전원이 다시 로그인해야 합니다.

### 전용 망과 TCP 중계

```text
인터넷 → NPMplus (.2)
           └─ mailstack-webmail-edge → 웹메일 (자동 주소)
                                       └→ mailrelay-webmail (.3)
                                          → mailcow: IMAPS 993, Sieve 4190,
                                            SMTP 587, MySQL 3306, HTTPS 8443
```

`.2`·`.3`은 각 전용 서브넷 시작 주소에서의 오프셋입니다. 전용 망은 `internal: true`, IPv6 끔, isolated bridge이며 Docker 서버 28 이상이 필요합니다. 앱은 자기 전용 망에만 붙고, mailcow 망에는 앱별 중계만 붙습니다. 중계는 전용 망 주소에서 정해진 TCP 포트만 받으며 호스트 포트를 열지 않습니다. NPMplus의 기존 mailcow 망 연결은 유지합니다.

중계는 공식 HAProxy 3.4.7 Alpine을 태그·다이제스트로 고정하며 비루트·읽기 전용·capability 제거로 실행합니다. 중계 백엔드는 mailcow 망 전용 별칭 `dovecot`, `postfix`, `mysql`, `nginx`를 Docker DNS로 다시 해석합니다. 전용 망에서는 기존 전체 서비스명 별칭을 제공하므로 웹메일 연결 대상·TLS 검증 이름은 바뀌지 않습니다.

로그인 실패는 IP별 10분 동안 30회, 계정별 15분 동안 5회이면 각각 15분 차단합니다. 관리 화면 **운영 · 보안 → 웹메일 로그인 예외 IP**에서 IPv4/IPv6 주소·CIDR을 추가·삭제합니다. 목록의 IP는 IP 단위 로그인 차단에서 빠지고 계정별 제한은 그대로 적용됩니다. 반영까지 최대 1분 걸립니다. 메모는 선택이며 최대 100개를 등록할 수 있고, 추가·삭제는 변경 기록에 남습니다. 관리자 로그인 제한은 바뀌지 않습니다. DB 조회에 실패하면 마지막으로 읽은 목록을 유지하고, 한 번도 읽지 못했으면 기본 제한을 적용합니다.

### 선택값과 주소

| WEBMAIL_ENABLE | 설치·업데이트 대상 | mail.DOMAIN 연결 |
|---|---|---|
| true (기본값·키 없음 포함) | 웹메일 | webmail:8080 |
| false | 웹메일 생략 | 새 프록시 생성 안 함 |

`.env.example`의 설정값을 스택 `.env`에 넣습니다. 웹메일은 기본 켬이며 자동 삭제는 `MAIL_AUTOEXPUNGE_ENABLE=false`로 기본 꺼짐입니다. setup·update는 선택값을 쓰거나 바꾸지 않으며, 켜진 기능에 필요한 비밀값이 비어 있을 때만 생성하고 기존 비밀값은 보존합니다. 웹메일을 끄면 망·중계·설정을 새로 만들지 않고 NPMplus override에서도 제외합니다. 기존 컨테이너·데이터는 자동 제거하지 않습니다.

| 설정 | 기본값·뜻 |
|---|---|
| `WEBMAIL_HOSTNAMES` | 빈 값이면 `newmail.${DOMAIN}`. 쉼표 목록의 첫 주소가 대표 주소 |
| `WEBMAIL_ACCESS_LIST` | 빈 값이면 공개. NPM 접근 목록 이름. IP 항목만 허용하며 인증 사용자가 든 목록·없는 목록이면 프록시 생성을 건너뜀 |
| `WEBMAIL_BRAND_NAME`, `WEBMAIL_ORG_NAME`, `WEBMAIL_BRAND_MARK` | `메일`, 빈 값, 빈 값. 로고 글자는 1~2글자 |
| `WEBMAIL_DEFAULT_THEME`, `WEBMAIL_DEFAULT_MODE` | `ink`, `system`. 테마 ink/seland/terra/amber/olive, 모드 system/light/dark |
| `WEBMAIL_INTERNAL_DOMAINS` | 빈 값이면 활성 메일 도메인·별칭 도메인 자동 조회 |
| `WEBMAIL_ALLMAIL_EXCLUDE` | 전체편지함에서 더 뺄 폴더 이름의 쉼표 목록 |
| `WEBMAIL_ATTACH_MAX_MB` | `25`. 프록시 본문 한도는 이 값 + 5MiB |
| `WEBMAIL_SESSION_IDLE_MIN`, `WEBMAIL_SESSION_MAX_HOURS` | `480`분 유휴, `24`시간 최대 세션 |
| `WEBMAIL_RELAY_IPV4` | 빈 값이면 `<IPV4_NETWORK>.240`. 웹메일 중계의 mailcow 쪽 고정 출발 주소 |
| `WEBMAIL_EDGE_SUBNET` | `172.22.10.0/24`. 웹메일 전용 RFC1918 서브넷, /24~/29 |
| `ADMIN_EDGE_SUBNET` | `172.22.12.0/24`. 관리 화면 전용 RFC1918 서브넷, /24~/29. NPMplus `.2`, webmail-admin `.3`만 연결 |
| `WEBMAIL_IPV4` | 폐기. `.env`에 남아 있으면 경고만 하며 값을 바꾸지 않음 |
| `WEBMAIL_TRUSTED_PROXIES` | 추가 신뢰 프록시 IP/CIDR 쉼표 목록. 기본 신뢰는 NPMplus의 웹메일 전용 망 주소 하나(`/32`) |
| `WEBMAIL_MAIL_TLS_MODE` | `verify` 또는 `pin`. 검증을 끄는 모드는 없음 |
| `WEBMAIL_DB_PASSWORD` | 비면 32자 무작위 생성 후 스택 `.env`에 저장. 출력·로그 금지 |

웹메일을 켜면 `mail.${DOMAIN}`을 생성 환경의 로그인 허용 주소에도 자동 추가하고 중복을 제거합니다. `mailcow.${DOMAIN}`·`mail-npm.${DOMAIN}`은 명시 웹메일 주소로 사용할 수 없습니다. `DOMAIN` 자체는 사용할 수 있습니다. 기존 프록시 호스트는 덮어쓰지 않으며 다른 대상으로 연결돼 있으면 경고 후 건너뜁니다. 다른 대상을 향하는 기존 주소는 관리자가 프록시 설정을 확인해야 합니다.

관리 화면은 `mailstack-admin-edge`의 NPMplus 주소 `/32` 하나만 신뢰합니다. `WEBMAIL_TRUSTED_PROXIES`는 사용자 웹메일에만 적용됩니다. 관리 컨테이너의 mailcow·로그 보관망 연결은 유지하며, 사용자 웹메일은 관리 전용 망에 연결하지 않습니다. NPM 관리 upstream은 이 망에만 있는 `webmail-admin-edge:8080`입니다.

기존 관리 화면 설치에서 setup/update는 겹침 검사 후 관리 전용 외부망을 먼저 만들고, NPMplus에 `.2`를 붙여 재생성한 뒤 기존 관리 시작 단계에서 webmail-admin을 `.3`로 재생성합니다. 관리 컨테이너의 healthy 상태와 edge 주소·alias를 확인한 뒤 기존 `webmail-admin:8080` upstream만 자동 이관합니다. 설정이 다른 기존 망이나 다른 컨테이너가 붙은 망은 수정하지 않고 중단합니다. 이미 같은 설정이면 망을 다시 만들지 않습니다. 관리 기능이 꺼져 있으면 망을 만들거나 override에 추가하지 않습니다. 로그 보관이 켜져 있으면 기존 배수 경로로 재생성합니다. NPMplus 재생성 중 웹 서비스가 수 초 끊기고, 관리 컨테이너 재생성과 upstream 이관 사이에는 관리 화면이 일시적으로 응답하지 않을 수 있습니다. healthy 대기 한도는 180초입니다. 망 선언 추가만으로 사용자 웹메일 서비스 설정은 바뀌지 않습니다.

중간 실패 시 오류 원인을 해결한 뒤 같은 update를 재실행할 수 있습니다. upstream 변경 전 원본은 출력된 `/root/mailcow-admin-access-backup-*/hosts-before.json`에 저장합니다. 전체 롤백이 필요하면 배포 전에 보관한 이전 compose·override·환경 파일·이미지를 복원하고, NPM의 관리 upstream을 백업의 기존 대상으로 되돌린 뒤 NPMplus와 관리 컨테이너를 재생성합니다. 기존 mailcow `/24` 신뢰 설정까지 복원하면 IP 위조 위험도 돌아옵니다. 관리망은 두 컨테이너가 분리된 뒤 제거하며 데이터 볼륨은 유지합니다.

### 설치·업데이트·TLS

새 설치는 `.env` 설정 후 `sudo ./scripts/setup.sh`를 실행합니다. 기존 서버는 사용자 공지·설정/데이터 백업 후 `sudo ./scripts/update.sh --skip-mailcow-update`로 스택만 전환할 수 있습니다. 웹메일 주소의 DNS A 레코드는 서버를 가리켜야 합니다.

두 명령은 ① Docker 판·다른 Docker 망/호스트 경로와의 겹침 검사 및 앱 설정 생성 → ② 앱 프로젝트 전환 → ③ NPMplus 전용 망 연결 → ④ Dovecot·DB·Postfix 신뢰 변경 → ⑤ verify 순서로 처리합니다. 옛 mailcow 망에 붙은 앱만 처음 한 번 `compose down` 후 올라옵니다(볼륨 보존). 이미 전용 망 구조이면 내리지 않으며, 같은 생성 파일은 다시 쓰지 않습니다. 1~4단계 실패 시 중단하고 바뀐 단계와 재시도 안내를 출력하며, 5단계 verify 실패는 경고합니다.

처음 전환할 때 웹메일 재로그인이 필요하고, NPMplus 재생성과 Postfix 재시작으로 웹·SMTP가 각각 몇 초 끊길 수 있습니다. 반복 실행에서는 변경이 없는 앱·중계·NPMplus를 재생성하지 않고 Postfix 재시작·Dovecot reload도 하지 않습니다. 웹메일 DB 계정의 암호·권한은 매번 다시 맞춥니다(값이 같으면 결과는 그대로). 다만 기존 NPMplus DNS 캐시 초기화 재시작과 Toolkit의 php/nginx 재시작은 계속 실행됩니다. 프로그램·이미지·인증서가 실제로 바뀌면 해당 서비스는 다시 뜹니다.
로컬 이미지 빌드의 기본 attestation을 끄는 변경을 처음 반영하면 이미지 ID가 한 번 바뀌어 웹메일·Toolkit 컨테이너가 1회 재생성될 수 있습니다.

추가 주소 프록시는 `bash scripts/webmail-cutover.sh add-host`로 생성합니다. 선택한 주소만 추가하려면 뒤에 호스트 이름을 지정합니다. 기존 호스트는 변경하지 않으며, 접근 목록이 없거나 인증 사용자를 포함하면 공개로 생성하지 않고 건너뜁니다. 시험 주소의 upstream은 `http://webmail:8080`, HTTP/2 켬, 웹소켓·block_exploits 끔, `client_max_body_size`는 첨부 한도 + 5m입니다.

일반 업데이트는 `sudo ./scripts/update.sh -y`입니다. 선택된 서비스만 갱신하고 Dovecot·DB 정책을 다시 적용합니다. 웹메일 환경 파일은 `/home/webmail/webmail.env`(600)이며 관리자 키·DB root 암호는 넣지 않습니다. 이 파일과 스택 `.env`를 출력하거나 저장소에 넣지 마세요.

mailcow 판을 고정해 둔 서버에서는 `sudo ./scripts/update.sh -y --skip-mailcow-update`를 사용하세요. Phase 3의 mailcow 공식 `./update.sh -f` 호출만 건너뛰며, 나머지 스택 소스 갱신·설정 재적용·Toolkit/웹메일 재빌드·서비스 재시작과 Phase 7 검증은 그대로 실행합니다. Phase 1에서도 mailcow 저장소를 git pull하지 않습니다. 이 옵션은 mailcow 릴리스를 유지하는 용도이며 무중단 옵션은 아닙니다. 플래그를 생략하면 기존 동작을 유지합니다. 대화형 Phase 3 확인에서 아니오를 선택하면 기존처럼 전체 작업이 중단되므로, mailcow만 건너뛰려면 이 플래그로 실행하세요.

TLS 이름은 mailcow.conf의 `MAILCOW_HOSTNAME`입니다. 자체서명 메일 서버는 `pin`을 선택합니다. 공개 인증서만 실제 IMAP TLS 접속에서 추출하며 개인 키를 읽거나 복사하지 않습니다. 공개 인증서는 `/home/webmail/mail-tls-pin.pem`이고 마운트는 `:ro,z`로 SELinux 공유 문맥을 적용합니다. setup의 Phase 8에서 인증서가 바뀌면 pin을 다시 추출합니다. update도 mailcow 업데이트 뒤 재추출하며 지문이 달라졌을 때 pin 변경에 따른 재기동을 수행합니다. 웹메일 이미지·환경 업데이트 자체에 따른 재기동은 별개입니다.

### 웹메일 고정 주소와 IP 변경

`WEBMAIL_IPV4`는 더 이상 사용하지 않습니다. 웹메일 중계 IPv4는 mailcow /24 안에 있어야 하며 `.0`·`.1`·`.248`~`.255`는 사용할 수 없습니다. 다른 컨테이너가 쓰는 주소인지도 전환 전에 확인하세요. mailcow IPv6가 켜졌다면 웹메일 중계에 mailcow /64의 `::240`을 고정합니다. Postfix는 웹메일 중계의 IPv4·IPv6를 `mynetworks` 맨 앞에서 제외하므로 중계 경유 SMTP도 로그인이 필요합니다. Dovecot 사용자 IP 신뢰와 DB 접근은 웹메일 중계 주소에만 허용합니다.

전용 망의 자동 IPAM 범위는 서브넷 위쪽 절반입니다(`/24` 기본값은 `.128/25`, `/29`는 시작 주소 +4부터의 `/30`). NPMplus +2와 중계 +3의 고정 주소를 앱이 먼저 할당받지 않게 합니다. 생성 파일은 기본 `/home/webmail/`의 `haproxy.cfg`·`docker-compose.override.yml`, `/home/npmplus/docker-compose.override.yml`입니다. 웹메일 소스 동기화는 이 파일들을 보존합니다. 다른 사람이 만든 override는 덮어쓰지 않습니다.

NPMplus는 앱 이름을 그대로 사용합니다. 수동 재생성으로 앱의 자동 주소가 바뀌어 502가 남으면 기존 update의 NPMplus DNS 초기화 재시작을 확인하세요. 수동 `docker restart npmplus`는 모든 앞단 웹에 영향을 줍니다.

### 검증·되돌리기

`sudo ./scripts/verify.sh`는 선택 서비스의 컨테이너 상태, 주소별 `/healthz`, Dovecot·DB 계정, 비로그인 logout의 403 및 WWW-Authenticate 부재를 확인합니다. 접근 목록이 있는 주소의 외부 HTTP 검사는 건너뜀으로 표시합니다. pin 모드는 저장한 인증서와 현재 메일 서버의 SHA-256 지문도 비교합니다.

verify는 앱 안에서 TCP 열림·막힘, 중계의 백엔드 DNS가 mailcow 망으로만 풀리는지, Dovecot 신뢰·DB 단일 호스트·Postfix 제외를 검사합니다. 웹메일은 Node를 쓰며 TCP 연결 제한은 3초입니다. 중계 DNS 검사는 Alpine BusyBox `nslookup`을 사용합니다. 전체 차단 목록·인증 없는 SMTP 발송 거부·실제 로그인/보내기·재부팅 복구는 별도 서버 시험이 필요합니다.

#### 웹메일 끄기

사용자 공지·백업 후 추가 프록시 주소를 `webmail-cutover.sh remove-host <주소>`로 제거하고, 서버 `.env`의 `WEBMAIL_ENABLE=false`를 선택합니다. 데이터 볼륨은 지우지 않습니다. Dovecot 원복은 IMAP/POP 연결을 한 번 끊을 수 있습니다.

```bash
(cd /home/webmail && docker compose down)
source scripts/lib/webmail-env.sh
webmail_load_config "$PWD/.env" /home/mailcow-dockerized
edge_reconcile_npmplus /home/npmplus
bash scripts/apply-dovecot-webmail.sh --revert -y
bash scripts/apply-webmail-dbuser.sh --revert
# 남아 있을 때만 제거. NPMplus 연결이 먼저 빠져야 합니다.
if docker network inspect mailstack-webmail-edge >/dev/null 2>&1; then
  docker network rm mailstack-webmail-edge
fi
rm -f /home/webmail/haproxy.cfg /home/webmail/docker-compose.override.yml
```

DB 원복 명령은 호스트와 상관없이 `webmail_ro` 계정을 모두 제거하며 옛 계정을 다시 만들지 않습니다. Postfix의 웹메일 중계 제외는 유지합니다. 전체 데이터를 지우는 `teardown.sh`는 별도 확인 후 실행합니다.

#### 망 분리 전체 되돌리기

운영자가 망 분리 변경 커밋 ID와 웹메일 설정 백업을 확인한 뒤 실행합니다. 아래 변수에는 실제 커밋 ID와 확인한 백업 경로를 넣습니다. 레포의 다른 미커밋 변경이 있으면 먼저 정리하세요. 이 명령은 스크립트가 자동 실행하지 않습니다.

```bash
set -e
source scripts/lib/webmail-env.sh
webmail_load_config "$PWD/.env" /home/mailcow-dockerized
# 검증된 중계 주소를 같은 셸에 보관(암호는 출력하지 않음).
RELAY_TO_DROP="$WEBMAIL_RELAY_IPV4"
bash scripts/apply-postfix-edge.sh --revert -y
# 설치된 앱 프로젝트만 실행. -v는 쓰지 않습니다.
for dir in /home/webmail; do
  if [ -f "$dir/docker-compose.yml" ]; then (cd "$dir" && docker compose down); fi
done
ROLLBACK_BACKUP="/root/mailstack-edge-rollback-$(date +%Y%m%d-%H%M%S)"
mkdir -m 700 "$ROLLBACK_BACKUP"
for app in webmail npmplus; do
  file="/home/$app/docker-compose.override.yml"
  if [ -f "$file" ]; then
    grep -qFx '# Generated by scripts/lib/edge.sh' <(head -n1 "$file") || { echo '표식이 다른 override: 수동 검토 필요' >&2; exit 1; }
    cp -p "$file" "$ROLLBACK_BACKUP/$app.override.yml"
    rm "$file"
  fi
done
# NETSPLIT_N2B_COMMIT/N2A_COMMIT/N1_COMMIT에는 실제 변경 커밋 ID를 지정:
git revert "$NETSPLIT_N2B_COMMIT" "$NETSPLIT_N2A_COMMIT" "$NETSPLIT_N1_COMMIT"
# 서버 .env에서 예전 WEBMAIL_IPV4 값(예: 172.22.1.240)을 확인·복원합니다.
sudo ./scripts/update.sh -y --skip-mailcow-update
source scripts/lib/webmail-env.sh
webmail_load_config "$PWD/.env" /home/mailcow-dockerized
DBROOT_ROLLBACK=$(webmail_mailcow_value DBROOT)
printf "DROP USER IF EXISTS 'webmail_ro'@'%s';\n" "$RELAY_TO_DROP" | \
  (cd /home/mailcow-dockerized && MYSQL_PWD="$DBROOT_ROLLBACK" docker compose exec -T -e MYSQL_PWD mysql-mailcow mysql --user=root)
unset DBROOT_ROLLBACK
# 남아 있는 전용 망만 제거합니다.
for network in mailstack-webmail-edge; do
  if docker network inspect "$network" >/dev/null 2>&1; then docker network rm "$network"; fi
done
```

표식이 다르면 override를 지우지 말고 멈춰 수동 검토합니다. Postfix `extra.cf`는 생성 백업과 대조하세요. 제외만 남아 있어도 인증해서 보내는 메일에는 영향이 없습니다.

2026-09a의 `Global setting mail_plugins won't change ...` 경고는 기본 conf의 IMAP·LMTP 설정(183·188행) 뒤에 `extra.conf`가 포함되어 발생합니다([Dovecot 2.3.21.1 config-parser.c 902~916](https://github.com/dovecot/core/blob/2.3.21.1/src/config/config-parser.c#L902)); 전역 가상 네임스페이스를 프로토콜 필터 없는 도구에서도 열 수 있도록 전역 virtual을 유지하고 IMAP·LMTP에도 명시적으로 추가하므로, 각 프로토콜에 virtual이 한 번씩 있는 현재 설정에서는 무해합니다.

### 웹메일 주소 관리

웹메일 주소 관리는 `webmail-cutover.sh status [--json]`, `add-host [주소]`, `remove-host <주소>`를 사용합니다. 인자 없는 `add-host`는 설정 주소와 `mail.${DOMAIN}`을 생성하고 기존 호스트는 건너뜁니다. `remove-host`는 웹메일 프록시만 삭제하며 JSON을 먼저 보관합니다. 관리 주소는 `add-admin-host`·`remove-admin-host`를 사용합니다.

### 웹메일 검색 진행 상황

검색을 시작하면 웹메일이 서버에서 검색을 계속하고 몇 초마다 상태를 확인합니다. Dovecot이 색인 진행 응답을 보내면 목록에 색인 진행률과 예상 남은 시간이 표시됩니다. 시험 환경의 전체편지함 검색처럼 색인 진행 응답이 없으면 경과 시간만 표시됩니다. 검색이 끝나면 같은 자리에 결과가 표시됩니다.

같은 계정에서 새 검색을 시작하면 이전 검색 작업을 취소합니다. 검색 화면을 닫으면 취소를 요청하고, 상태 조회가 10분 동안 없는 작업은 서버에서 정리합니다.

## 11. 스팸·휴지통 자동 삭제

`MAIL_AUTOEXPUNGE_ENABLE=false`, `MAIL_AUTOEXPUNGE_DAYS=30`이 기본값입니다. 새 기능은 기본 꺼짐이며 선택값 키가 없는 서버에서는 관련 단계를 건너뜁니다. 웹메일 설치 여부와 무관하게 Dovecot의 실제 `Junk`·`Trash` 폴더에 적용되어 Outlook·휴대폰 등 **모든 메일 프로그램**에 영향을 줍니다. 1~365일만 허용하며 이미 삭제된 메일은 복원되지 않습니다.

**기존 서버는 update만으로 자동 삭제가 켜지지 않습니다.** 적용하려면 사용자에게 시각과 일수를 공지한 뒤 해당 서버 `.env`에 `MAIL_AUTOEXPUNGE_ENABLE=true`를 명시하세요. 보존 기간 축소 전에도 공지해야 합니다. 끄려면 `.env`에서 `MAIL_AUTOEXPUNGE_ENABLE=false`로 바꾸고 `bash scripts/apply-dovecot-autoexpunge.sh --revert -y`를 실행합니다. 이미 삭제된 메일은 돌아오지 않습니다. `apply-dovecot-autoexpunge.sh --check`로 켜진 정책을 확인할 수 있습니다.


## 12. 관리 화면

`WEBMAIL_ADMIN_ENABLE=true`로 켜는 별도 `webmail-admin` 컨테이너입니다. 공개 웹메일과 같은 이미지를 쓰고 mailcow 내부망에서 관리자 로그인·계정·팀·별칭·보내기 권한·필터·동기화·운영 상태·변경 기록·웹메일 로고를 관리합니다. 공개 웹메일은 관리 API를 등록하지 않으며 관리 컨테이너에 연결할 수 없습니다.

mailcow의 전체 관리자(superadmin) 아이디·암호로 로그인합니다. 2단계 인증은 인증 앱의 6자리 TOTP를 지원합니다. 도메인 관리자와 보안 키만 사용하는 계정은 지원하지 않습니다. 암호 변경·2단계 등록 대기 상태이면 mailcow 관리 화면에서 먼저 완료합니다. 로그인 암호와 mailcow 로그인 세션은 디스크에 저장하지 않으며 재시작하면 관리자는 다시 로그인합니다. 자동화용 API 키의 저장·폐기는 아래 절을 따릅니다.

### 설정값과 DNS

| 변수 | 기본값 | 의미 |
|---|---|---|
| `WEBMAIL_ADMIN_ENABLE` | `false` | 관리 기능 선택. `WEBMAIL_ENABLE=true`가 필수 |
| `WEBMAIL_ADMIN_DB_IPV4` | `<IPV4_NETWORK>.241` | 관리 DB 접속용 고정 IP. 같은 /24의 .2~.247, relay와 중복 불가. 다른 컨테이너가 사용 중이면 앱 변경 전 중단 |
| `WEBMAIL_ADMIN_DB_PASSWORD` | 자동 생성 | 최초 한 번 생성해 스택 `.env`에 저장하고 관리 env 재생성 시 재사용. 출력·로그·공개 백업 금지 |
| `WEBMAIL_ADMIN_HOSTNAME` | `mailadmin.${DOMAIN}` | 관리 주소 한 개. mail/mailcow/mail-npm 및 공개 웹메일 주소와 중복 불가 |
| `WEBMAIL_ADMIN_SESSION_IDLE_MIN` | `60` | 유휴 만료, 1~180분 |
| `WEBMAIL_ADMIN_SESSION_MAX_HOURS` | `8` | 최대 시간. 유휴 만료보다 짧을 수 없음 |
| `ADMIN_ACCESS_LIST` | 기존 설정 | NPMplus의 IP 허용 목록. 허용 IP가 있어야 하고 HTTP 인증 사용자는 없어야 함. 비면 관리 프록시 생성 안 함 |
| `TOOLKIT_ENABLE` | `true` | Toolkit 설치·갱신. false는 자동 제거를 뜻하지 않음 |

관리 주소의 DNS A 레코드를 서버 IP로 만듭니다. `sudo bash scripts/dns-records.sh`가 주소와 확인 표시를 출력합니다. 인증서는 NPMplus가 발급합니다. 다른 대상으로 향하는 기존 프록시는 덮어쓰지 않고 경고합니다. 관리 프록시는 `http://webmail-admin:8080`, HTTP/2 켬, 웹소켓·block_exploits 끔, 요청 크기 4m입니다.

### 웹메일 공지 저장소·권한

공지 저장소는 mailcow MariaDB의 별도 `mailstack_webmail` 스키마(utf8mb4)에 둡니다. mailcow의 기존 테이블은 바꾸지 않습니다. `notices`는 본문·상태·최초 게시 번호/시각, `notice_domains`는 대상 도메인, `notice_reads`는 소문자 이메일별 마지막 읽음 번호, `notice_counter`는 한 행의 게시 번호 카운터를 저장합니다. 대상 도메인은 전체 공개 공지에는 저장하지 않습니다. 계정을 삭제해도 읽음 행은 남으며, 같은 이메일을 다시 만들면 이전 읽음 상태를 이어받습니다.

관리자가 처음 게시할 때 트랜잭션 안에서 `UPDATE notice_counter SET next_seq = LAST_INSERT_ID(next_seq + 1) WHERE id = 1`을 실행한 뒤 같은 연결의 `SELECT LAST_INSERT_ID()`로 게시 번호를 받습니다. 행 잠금으로 동시 게시 번호가 겹치지 않습니다. 일부 또는 전체 공지를 삭제해도 카운터를 줄이지 않으며, 수정·숨김 후 재게시에서도 최초 번호와 게시 시각을 유지합니다. 관리 화면의 웹메일 공지에서 작성·게시하며, 대상 사용자는 웹메일 상단 종에서 공지를 확인합니다.

`scripts/apply-webmail-notices-db.sh apply`는 root의 Docker 접근과 MariaDB root 인증으로 스키마·네 테이블을 `IF NOT EXISTS`로 생성하고 카운터가 없을 때만 `(1,0)`을 넣습니다. 재실행해도 기존 데이터와 카운터를 보존하며 삭제·되돌리기 모드는 없습니다. `--check`는 필요한 열과 카운터 준비 상태를 읽기만 합니다.

`apply-webmail-dbuser.sh apply`는 다음 정확한 목록으로 두 계정의 권한을 재조정합니다. `--check`는 다른 호스트의 같은 계정, 스키마 전체 권한, GRANT OPTION, 불필요한 DELETE 등도 실패로 처리합니다.

| 계정·접속 주소 | 권한 |
|---|---|
| `webmail_ro`@웹메일 relay IPv4 | 기존 mailcow 디렉터리 5개 테이블의 지정 열 SELECT 유지. 공지 `notices`·`notice_domains` SELECT, `notice_reads` SELECT/INSERT/UPDATE |
| `webmail_notices_admin`@관리 DB IPv4 (관리 화면을 켠 경우) | `notices`·`notice_domains` SELECT/INSERT/UPDATE/DELETE, `notice_counter` SELECT/UPDATE. `notice_reads`와 mailcow 테이블 접근 없음 |

관리 DB 주소는 스택 `.env`의 `WEBMAIL_ADMIN_DB_IPV4`이며 비면 mailcow /24의 `.241`입니다. 관리 화면을 켰을 때 같은 /24의 .2~.247인지, relay와 다른지 검사하고 `docker network inspect`로 다른 컨테이너와의 충돌을 거부합니다. 이미 해당 주소를 사용하는 `webmail-admin` 자신은 재실행을 위해 허용합니다. override의 기존 관리 서비스에만 고정 IP를 넣습니다.

관리 DB 비밀번호는 `webmail_ensure_admin_db_password`가 처음 한 번 스택 `.env`에 생성·저장합니다(0600). 기존 값은 보존하며 `webmail_generate_admin_env`는 DB_HOST=`mysql-mailcow`, DB_NAME=`mailstack_webmail`, DB_USER=`webmail_notices_admin`, DB_PASSWORD를 `webmail-admin.env`(0600)에 쓰기만 합니다. 관리 env나 컨테이너를 재생성해도 DB 비밀번호는 바뀌지 않습니다. root·mailcow 본계정은 앱에서 사용하지 않습니다.

setup·update 순서는 주소 사전 검사 → 비밀번호 확보 → 공지 스키마 생성 → 두 계정 권한 적용 → env·override 생성 → `edge_up_apps`입니다. 기존 `edge_apply_trust`의 계정 재적용도 멱등 재확인으로 남습니다. 주소·DB 준비 실패 시 새 앱을 기동하지 않으며, 원인을 해결한 뒤 같은 update를 재실행합니다. `verify.sh`는 스키마·카운터와 웹메일/활성 관리 계정의 정확한 권한을 검사합니다. 앱은 저장소·권한이 준비되지 않으면 공지 기능만 끄고 나머지 앱 기능은 유지합니다.

### 공지 백업·복원

mailcow `helper-scripts/backup_and_restore.sh`의 mysql 볼륨 전체 백업에는 공지 스키마도 포함됩니다. `${DBNAME}` 하나만 덤프하는 수동 백업에는 빠지므로, 수동 덤프는 `mysqldump --databases "${DBNAME}" mailstack_webmail`처럼 두 스키마를 함께 지정합니다. root 인증은 `MYSQL_PWD` 전달 등 기존 비공개 방식으로 처리하고 명령 인자·로그에 암호를 넣지 않습니다. 스택 `.env`와 관리 env도 0600으로 비공개 보관합니다.

mysql 볼륨 전체 복원은 공지 데이터와 두 DB 계정도 백업 시점으로 되돌립니다. 복원 뒤 현재 스택의 `update.sh --skip-mailcow-update`를 한 번 실행해 주소·비밀번호·권한을 다시 맞추고 `verify.sh`로 검사합니다. 격리된 복원 환경에서 데이터와 계정 권한을 확인한 뒤 운영 복원합니다.

### 공지 변경 이전 버전으로 되돌리기

반영 전에 스택 snapshot, `$WEBMAIL_DIR` 소스 tar, `mailstack-webmail:before-<반영할 HEAD>` 이미지 tag, 스택 `.env`·`webmail-admin.env`·edge override 사본(0600), mailcow DB와 `mailstack_webmail`을 포함한 mysql 덤프를 보관합니다. 이미지 tag 이름은 **반영하려는 대상 HEAD** 기준입니다. 반영 전의 `mailstack-webmail:local` 이미지를 `mailstack-webmail:before-<반영할 HEAD>`로 tag합니다. 같은 이름의 tag가 이미 있으면 덮어쓰지 말고 중단합니다. 당시 실행 중인 이전 HEAD와 실제 관리 DB IPv4도 비공개 작업 기록에 남깁니다. 시험 VM에서 아래 순서와 서비스 상태를 확인한 뒤 운영에 적용합니다.

1. 스택 레포를 기록한 이전 HEAD로 checkout합니다(운영 detached 허용). 이전 스크립트가 사용되는지 확인합니다.
2. `$WEBMAIL_DIR`을 소스 tar로 복원하고 반영 전에 보관한 `mailstack-webmail:before-<반영할 HEAD>`를 `mailstack-webmail:local`로 다시 tag합니다.
3. 백업한 `webmail-admin.env`·edge override를 복원해 관리 DB 고정 IP가 없던 상태로 돌립니다. **1단계에서 이전 HEAD로 되돌린 스택 저장소 루트**에서 아래 명령을 실행합니다. 경로 변수는 실제 설치 경로에 맞춥니다. 이전 `webmail-env.sh`가 `edge.sh`와 `log-archive.sh`도 불러옵니다. 이미지 재빌드 없이 웹메일을 재생성하고, 관리 화면을 켰었다면 관리 컨테이너도 재생성합니다.

   ```bash
   sudo bash -e <<'BASH'
   set +x
   STACK_DIR=$PWD
   export MAILCOW_DIR=/home/mailcow-dockerized
   export WEBMAIL_DIR=/home/webmail
   export NPMPLUS_DIR=/home/npmplus
   export PROJECT_DIR="$STACK_DIR"
   set +u
   WEBMAIL_ENABLE=true
   MAIL_AUTOEXPUNGE_ENABLE=
   MAIL_SHARE_WHOLE_MAILBOX=false
   MAIL_TRUSTED_SENDER_ENABLE=false
   TOOLKIT_ENABLE=true
   set -a
   source "$STACK_DIR/.env"
   set +a
   source "$STACK_DIR/scripts/lib/webmail-env.sh"
   WEBMAIL_STACK_ENV="$STACK_DIR/.env"
   webmail_options >/dev/null
   webmail_load_config "$WEBMAIL_STACK_ENV" "$MAILCOW_DIR" >/dev/null
   set -u
   edge_archive_apply "$WEBMAIL_DIR" false edge_compose_up up -d --no-deps --no-build webmail
   if [ "$WEBMAIL_ADMIN_ENABLE" = true ]; then
     edge_archive_apply "$WEBMAIL_DIR" false edge_compose_up --profile admin up -d --no-deps --no-build webmail-admin
   fi
   BASH
   ```
4. 이전 `apply-webmail-dbuser.sh apply`로 `webmail_ro`를 기존 5개 테이블 지정 열 SELECT만으로 되돌립니다. 이전 스크립트가 모르는 관리 계정은 MariaDB root로 `DROP USER IF EXISTS 'webmail_notices_admin'@'<기록한 관리 DB IPv4>';`를 실행해 제거합니다. 공지 스키마와 데이터는 보존합니다.
5. 웹메일·관리 컨테이너 healthy, 로그인·메일 목록·합성 메일 발송 1통, 이전 `verify.sh` 통과, `SHOW GRANTS`가 이전 상태와 같은지 확인합니다. SHOW GRANTS의 인증 해시를 로그·대화에 노출하지 않습니다.

이전 앱은 공지 권한을 사용하지 않으므로 권한 회수 뒤에도 동작합니다. 다시 올리면 update가 공지 권한을 재부여하고 보존된 데이터·카운터를 이어갑니다. 새 update가 중간에 실패하면 원인을 해결한 뒤 같은 HEAD에서 재실행합니다. 주소·권한 준비 단계에서 멈췄다면 새 앱 컨테이너는 기동되지 않습니다.

### 기존 서버에서 켜기

먼저 웹메일 전용 망 분리를 완료하고 변경 시각을 공지합니다. 스택을 검토된 커밋으로 갱신한 뒤 `.env`, `/home/webmail`의 env·override, NPM 프록시 목록 JSON, Redis `APP_LINKS`를 비공개 백업에 보관합니다. 공개 웹메일의 `LOGO_DIR` 변경으로 사용자가 다시 로그인할 수 있습니다.

서버 `.env`에 `WEBMAIL_ENABLE=true`, `WEBMAIL_ADMIN_ENABLE=true`를 설정하고 `ADMIN_ACCESS_LIST`를 확인합니다. 관리 IP가 목록에 포함돼 있어야 합니다. update는 mailcow 갱신도 할 수 있으므로 관리 화면만 켤 때는 다음 개별 명령 순서를 사용합니다. 스택 저장소 루트에서 실행합니다.

```bash
STACK_DIR=$PWD
MAILCOW_DIR=/home/mailcow-dockerized
WEBMAIL_DIR=/home/webmail
sudo mkdir -p "$WEBMAIL_DIR"
sudo rsync -a --delete --exclude=node_modules --exclude=webmail.env \
  --exclude=webmail-admin.env --exclude=mail-tls-pin.pem \
  --exclude=docker-compose.override.yml --exclude=haproxy.cfg \
  "$STACK_DIR/webmail/" "$WEBMAIL_DIR/"
sudo env MAILCOW_DIR="$MAILCOW_DIR" WEBMAIL_ENV_FILE="$STACK_DIR/.env" \
  bash "$STACK_DIR/scripts/apply-webmail-notices-db.sh" apply
sudo env MAILCOW_DIR="$MAILCOW_DIR" WEBMAIL_ENV_FILE="$STACK_DIR/.env" \
  bash "$STACK_DIR/scripts/apply-webmail-dbuser.sh" apply
sudo bash -c 'source "$1/scripts/lib/webmail-env.sh"; webmail_prepare "$1/.env" "$2" "$3"' \
  bash "$STACK_DIR" "$MAILCOW_DIR" "$WEBMAIL_DIR"
(cd "$WEBMAIL_DIR" && sudo docker compose build && sudo docker compose --profile admin up -d)
sudo bash scripts/webmail-cutover.sh add-admin-host
sudo bash scripts/admin-app-link.sh add "$MAILCOW_DIR"
sudo bash -e -c '
  set +x
  set -a; source "$1/.env"; set +a
  source "$1/scripts/lib/webmail-env.sh"
  source "$1/scripts/lib/waf.sh"
  waf_reconcile "${NPMPLUS_DIR:-/home/npmplus}"
  docker exec npmplus nginx -t
  if [ "$WAF_NPMPLUS_RESTART_REQUIRED" = true ]; then
    docker restart npmplus
  else
    docker exec npmplus nginx -s reload
  fi
' bash "$PWD"
sudo bash scripts/verify.sh
```

순서는 rsync → `webmail_prepare`(공개·관리 env와 override) → build·관리 profile up → 관리 프록시 → 앱 링크 → WAF 재적용 → 확인입니다. WAF 재적용은 update와 같은 `waf_reconcile`로 관리 주소 예외를 생성하고 CrowdSec 설정을 검증·재적용합니다. NPMplus도 `nginx -t` 성공 후 reload하며, 바운서 설정이 바뀌어 함수가 재시작을 요구하면 restart합니다. 어느 단계든 실패하면 다음 단계로 진행하지 말고 원인을 확인합니다.

`/home/webmail/webmail-admin.env`는 권한600입니다. 스택 `.env`와 함께 출력하거나 커밋하지 마세요. `pin` 모드에서는 공개 인증서를 두 컨테이너에 `:ro,z`로 연결하고, 인증서가 바뀌면 둘 다 재생성합니다. 일반 update도 관리 env와 앱 링크를 다시 확인합니다.

### 확인과 업데이트

`sudo bash scripts/verify.sh`에서 관리 컨테이너 running/healthy, 관리 `/healthz` 200, 비로그인 logout 403 및 인증 요구 헤더 부재, 공개 웹메일 관리 경로 404, 공개 웹메일에서 관리 컨테이너·dockerapi 연결 차단, 관리 앱 링크를 확인합니다. 접근 목록에 의해 `/healthz`가 403이면 해당 항목은 건너뜀으로 표시하므로 허용 IP의 브라우저에서도 확인합니다. 관리자 로그인 뒤 상태와 계정 정보가 mailcow 화면과 같은지도 확인합니다.

`sudo bash scripts/update.sh -y`는 켜진 관리 컨테이너의 env를 다시 만들고 같은 이미지로 올린 뒤 앱 링크를 유지합니다. mailcow 갱신을 빼려면 `--skip-mailcow-update`를 붙입니다. 관리 선택을 false로만 바꾸면 실행 중인 관리 컨테이너를 지우지 않고 끄기 절차를 경고합니다.

### 자동화용 API 키

사람 관리자로 로그인한 뒤 **설정 · 기록 → API 키**에서 이름, 권한, 허용 IP·CIDR, 만료일을 정해 발급합니다. 이름은 고유하며 폐기한 이름도 재사용할 수 없습니다. 허용 IP를 비우면 모든 IP에서 사용할 수 있고, 만료를 지정하지 않으면 무기한입니다. 만료일은 선택한 날짜의 KST 마지막 시각을 기준으로 합니다. 발급된 원문은 성공 화면에서 한 번만 표시하므로 안전한 비밀 저장소에 보관하세요. 닫은 뒤 다시 조회할 수 없습니다. 응답을 잃었으면 목록에서 해당 키를 폐기하고 새 이름으로 발급합니다.

- **읽기 전용**: 관리 API의 GET만 허용합니다. 로그·관리자 목록 등 운영 정보도 읽을 수 있습니다.
- **전체**: 로그인·API 키 관리 API를 제외한 모든 관리 API를 사용할 수 있습니다. 계정 삭제·메일 정리·릴레이·변경 기록 되돌리기도 포함됩니다. 변경 요청은 기존 JSON·etag·확인 이름 등의 계약을 그대로 따라야 합니다.

두 권한 모두 로그인과 키 목록 조회·발급·폐기를 할 수 없습니다. 키 요청은 쿠키 없이 `X-Mailadmin-API-Key` 헤더에 발급받은 메일어드민 키를 넣습니다. query/body/cookie로 전달하지 마세요. 아래 주소·키는 합성 예시입니다. 실제 키를 명령 기록이나 로그에 남기지 않도록 비밀 저장소에서 주입한 환경변수를 사용하세요.

```bash
curl --fail-with-body 'https://mailadmin.example.test/api/admin/aliases' \
  --header "X-Mailadmin-API-Key: ${MAILADMIN_API_KEY}"
```

`MAILADMIN_API_KEY`에는 발급된 `mak_v1_...` 형식 키를 주입합니다. 관리 프록시의 `ADMIN_ACCESS_LIST`도 계속 적용되며 키의 허용 IP는 프록시 신뢰 설정을 거친 클라이언트 IP로 판정합니다. 사용 기록은 키당 60초에 한 번 저장하므로 비정상 종료 시 최근 최대 60초의 마지막 사용 기록이 유실될 수 있습니다.

폐기는 API 키 목록에서 선택하고 키 이름을 입력해 확인합니다. 폐기는 되돌릴 수 없으며 완료 뒤 새 요청은 거부됩니다. 폐기 전에 인증된 요청은 끝날 수 있습니다. 유출이 의심되면 즉시 폐기하고 별도 이름으로 재발급하세요. 원문은 저장하지 않고 해시·메타데이터·폐기 기록을 관리 데이터 볼륨의 `/data/api-keys/keys.json`에 보관합니다(디렉터리 0700, 파일 0600). 이 파일을 삭제하거나 과거 백업으로 덮어써 폐기 상태를 되살리지 마세요. 관리 앱 한 개만 실행하는 구성을 지원합니다.

**서버 연결 키**는 사용자에게 발급하는 키와 별개입니다. `webmail_generate_admin_env`는 mailcow 디렉터리의 `mailcow.conf`에 있는 읽기·쓰기 키 **`API_KEY` 하나**를 읽어 `/home/webmail/webmail-admin.env`의 `MAILCOW_API_KEY`로 전달합니다. 파일 권한은 0600이며 공개 `webmail.env`에는 넣지 않습니다. 생성기는 mailcow 키를 새로 발급하거나 `mailcow.conf`를 수정하지 않습니다. 값에 CR/LF·제어문자가 있으면 키 값을 출력하지 않고 생성에 실패하며 기존 관리 env를 보존합니다. 이 env와 `mailcow.conf`를 출력·커밋·공개 백업하지 마세요. mailcow 서버 키를 클라이언트 요청 헤더에 넣어서는 안 됩니다.

`API_KEY`가 없거나 비어 있으면 `MAILCOW_API_KEY` 줄을 생략하고 API 키 기능만 꺼집니다. 사람 로그인은 유지되며 키 화면에 서버 연결 설정 필요가 표시되고 발급할 수 없습니다. 서버 키의 설정·회전은 별도 운영 변경으로 수행한 뒤 위의 env 재생성·관리 컨테이너 재생성 절차로 반영하세요. mailcow 키의 허용 IP에는 관리 앱 컨테이너의 출발지가 허용돼 있어야 합니다. 실제 배포 전 격리 VM에서 서버 키 연결·허용 IP와 프록시 헤더 전달을 확인해야 합니다.

### 관리 화면 끄기

2단계(`WEBMAIL_ADMIN_DOVEADM_ENABLE`·`WEBMAIL_ADMIN_RELAY_ENABLE`)를 켰다면 먼저 아래 [2단계 끄기와 릴레이 항목 보존](#2단계-끄기와-릴레이-항목-보존) 절차로 두 값을 `false`로 바꾸고 끕니다. 두 값 중 하나라도 `true`로 남아 있으면 아래 `webmail_prepare`가 `admin stage 2 requires WEBMAIL_ADMIN_ENABLE=true`로 멈춥니다.

`.env`의 `WEBMAIL_ADMIN_ENABLE=false`를 먼저 설정하고 다음 순서로 실행합니다. `ADMIN_ACCESS_LIST`는 프록시 제거가 끝날 때까지 유지합니다.

```bash
(cd /home/webmail && sudo docker compose --profile admin stop webmail-admin && sudo docker compose --profile admin rm -f webmail-admin)
sudo bash scripts/webmail-cutover.sh remove-admin-host
sudo bash scripts/admin-app-link.sh remove /home/mailcow-dockerized
sudo bash -c 'source "$1/scripts/lib/webmail-env.sh"; webmail_prepare "$1/.env" /home/mailcow-dockerized /home/webmail' bash "$PWD"
(cd /home/webmail && sudo docker compose up -d webmail)
sudo bash -e -c '
  set +x
  set -a; source "$1/.env"; set +a
  source "$1/scripts/lib/webmail-env.sh"
  source "$1/scripts/lib/waf.sh"
  waf_reconcile "${NPMPLUS_DIR:-/home/npmplus}"
  docker exec npmplus nginx -t
  if [ "$WAF_NPMPLUS_RESTART_REQUIRED" = true ]; then
    docker restart npmplus
  else
    docker exec npmplus nginx -s reload
  fi
' bash "$PWD"
sudo bash scripts/verify.sh
```

위 WAF 재적용은 바뀐 `.env`를 읽어 관리 주소 예외도 제거합니다. 설정 검증에 실패하면 reload하지 않고 원인을 확인합니다.

`LOGO_DIR`가 비어 공개 웹메일은 기본 글자 로고를 표시합니다. 관리 주소가 닫혔고 컨테이너가 없는지 확인합니다. `webmail-admin-data`와 `webmail-brand` 볼륨은 남습니다. 실제 이름에는 compose 프로젝트 접두가 붙습니다. 전체 `teardown.sh`도 관리 기록·로고 볼륨을 보존하고 이름을 안내합니다. 별도 확인 없이 `down -v`나 볼륨 삭제를 실행하지 않습니다.

### Toolkit 제거와 mailcow 업데이트

`TOOLKIT_ENABLE=false`는 설치·갱신만 건너뜁니다. 관리 화면에서 Toolkit 대응 기능을 모두 확인하고 서버별 제거 승인을 받은 뒤 진행합니다. 기존 컨테이너·데이터·API 키를 update가 자동 삭제하지 않습니다. 아래 명령은 스택 저장소 루트에서 실행하며 백업 폴더는 아직 없는 경로를 지정합니다.

```bash
TOOLKIT_BACKUP_DIR=/root/toolkit-backup-$(date +%Y%m%d-%H%M%S)
sudo env TOOLKIT_BACKUP_DIR="$TOOLKIT_BACKUP_DIR" bash scripts/toolkit-remove.sh backup
sudo test -s "$TOOLKIT_BACKUP_DIR/toolkit-backup.json"
sudo stat -c '%a %n' "$TOOLKIT_BACKUP_DIR/config.yml"
```

`verified backup saved` 성공 메시지와 `config.yml` 권한600을 확인합니다. 도구는 데이터 폴더가 비어 있지 않은지와 config·compose 조각·nginx 경로·PHP 인증 연결·Redis 앱 링크의 백업 및 해시를 검증합니다. 백업 내용을 대화·로그에 출력하지 마세요. 성공 확인 후 스택 `.env`에서 `TOOLKIT_ENABLE=false`로 직접 바꾸고, 같은 셸에서 같은 백업 경로로 제거합니다. `remove`에는 위치 인자를 붙이지 않습니다.

```bash
sudo env TOOLKIT_BACKUP_DIR="$TOOLKIT_BACKUP_DIR" bash scripts/toolkit-remove.sh remove
sudo bash scripts/verify.sh
```

remove는 백업을 다시 검증한 뒤 앱 링크·컨테이너·compose 조각·nginx 경로·PHP 인증 연결을 제거하고 nginx를 reload합니다. 공개 웹을 임시로 켠 경우에만 앱 메뉴에서 Toolkit이 사라지고 관리 화면이 남았는지, 허용 IP에서 로그인한 뒤 `https://mailcow.example.com/toolkit/`이 404인지 확인합니다(`example.com`은 실제 도메인으로 바꿈). mailcow API 키는 변경하지 않으며 `/home/mailcow-toolkit` 설치·데이터 폴더와 백업 폴더를 남깁니다.

복구하려면 실제 백업 폴더를 위치 인자로 전달합니다. 아래 예의 경로를 보관한 경로로 바꿉니다.

```bash
sudo bash scripts/toolkit-remove.sh restore /root/toolkit-backup-20261017-020000
```

복구 성공 후 스택 `.env`에서 `TOOLKIT_ENABLE=true`로 직접 바꾸고 실행합니다.

```bash
(cd /home/mailcow-dockerized && sudo docker compose up -d toolkit-mailcow)
sudo bash toolkit/app_link.sh add /home/mailcow-dockerized
(cd /home/mailcow-dockerized && sudo docker compose exec -T nginx-mailcow nginx -s reload)
sudo bash scripts/verify.sh
```

앱 메뉴에 Toolkit이 돌아오고 `/toolkit/`이 열리는지 확인합니다. 백업 이후 설치 파일·데이터·앱 링크가 달라졌으면 도구는 복구를 거부하므로 변경 내용을 먼저 확인합니다.

mailcow 판을 바꿀 때는 관리자 로그인과 TOTP 판별, 관리자 JSON API, dockerapi 공유·필터 읽기, 실제 IP 전달, 공개 웹메일 격리를 시험 VM에서 확인합니다. 로고·변경 기록 볼륨도 별도로 백업합니다.

### 메일함 전체 읽기 공유

`MAIL_SHARE_WHOLE_MAILBOX=false`가 기본값입니다. 서버 `.env`에서 `true`로 켜면 setup·update가 `extra.conf`에 `plugin { acl_defaults_from_inbox = yes }` 관리 블록을 넣습니다. **켜는 순간 기존 받은편지함 공유도 소유자의 메일함 전체로 넓어지므로, 켜기 전에 기존 공유 목록을 확인하세요.** 웹메일·관리 화면 설치 여부와 무관한 Dovecot 설정입니다.

`bash scripts/apply-dovecot-share-mode.sh apply -y`로 적용하고 `--check`로 관리 블록과 `doveconf -n`의 값을 확인합니다. 내용이 같으면 쓰기·reload가 없으며, 변경 전 백업과 설정 검사 실패 시 원복을 지원합니다. `extra.conf`는 `0600 root:root`로 유지합니다. 실제 reload는 열린 IMAP·POP 연결을 한 번 끊고 메일 프로그램이 다시 연결합니다.

끄려면 `.env`를 `MAIL_SHARE_WHOLE_MAILBOX=false`로 바꾸고 update 또는 `bash scripts/apply-dovecot-share-mode.sh --revert -y`를 실행합니다. **설정만 되돌아가며, 켜져 있던 동안 새 폴더에 복사된 자체 권한은 남습니다.** 관리 화면의 공유 빼기·남은 권한 정리로 제거하세요. 키가 없는 기존 `.env`에는 새 적용 단계를 추가하지 않습니다.

### 2단계: 메일 정리·용량 재확인·릴레이 허용 IP

두 기능은 각각 선택하며 기본 꺼짐입니다. `WEBMAIL_ADMIN_ENABLE=true`가 필수이고, 관리 끔 상태에서 아래 선택값만 켜면 설정 오류로 멈춥니다.

| 변수 | 기본값 | 동작 |
|---|---|---|
| `WEBMAIL_ADMIN_DOVEADM_ENABLE` | `false` | 메일 정리·용량 재확인용 내부 HTTP API |
| `WEBMAIL_ADMIN_DOVEADM_KEY` | 빈 값 | 위 기능이 켜졌을 때만 64자리 hex 키를 생성해 스택 `.env`에 권한600으로 저장. 출력·커밋 금지 |
| `WEBMAIL_ADMIN_RELAY_ENABLE` | `false` | Postfix/Rspamd 릴레이 파일 두 개 연결 |

사용자 공지와 변경 시간대를 정하고 Dovecot `extra.conf`, Postfix `extra.cf`, Rspamd `options.inc`, 스택 `.env`를 비공개 백업에 보관합니다. 시험 VM에서 확인한 Dovecot 2.3.21.1은 `doveadm reload`로 API를 켜고 끌 수 있으며 열린 IMAP·POP 연결을 한 번 끊습니다(`Server shutting down.`). 메일 프로그램은 다시 연결합니다. 릴레이의 최초 파일 방식 전환은 Postfix를 재시작하고 Rspamd를 새 마운트로 한 번 재생성하므로 시간대를 정해 진행합니다. 이후 목록 변경은 Postfix reload와 Rspamd map 자동 갱신을 사용합니다.

`.env`에서 원하는 선택값을 true로 바꾼 뒤 저장소 루트에서 실행합니다. 관리 컨테이너는 같은 이미지이며 서버 코드를 새로 반영했다면 먼저 이미지를 빌드합니다.

```bash
sudo bash -c 'source "$1/scripts/lib/webmail-env.sh"; webmail_prepare "$1/.env" /home/mailcow-dockerized /home/webmail' bash "$PWD"
(cd /home/webmail && sudo docker compose --profile admin up -d --wait --wait-timeout 180 webmail-admin)
# 릴레이 기능을 켰다면 새 앱이 healthy가 된 뒤 최초 전환 (이미 전환했으면 검사만)
sudo bash scripts/apply-relay-file-mode.sh apply -y
sudo bash scripts/verify.sh
```

`webmail_prepare`는 필요한 키만 생성하고 `apply-dovecot-admin-api.sh apply -y` 또는 `--revert -y`를 실행한 뒤 env·override를 만듭니다. setup·update도 같은 준비를 합니다. 같은 Dovecot 블록이면 파일 쓰기·reload가 없습니다. 키와 선택값이 없는 기존 `.env`에서는 2단계 작업을 하지 않습니다.

관리 블록을 쓰면 키 보호를 위해 `extra.conf`를 `0600 root:root`로 둡니다.

관리 env의 `DOVEADM_URL`은 `http://dovecot:12346`이며 `dovecot`은 mailcow 내부망의 서비스 별칭입니다. 클라이언트가 `/doveadm/v1`을 붙입니다. 허용 명령은 `search,expunge,quota get,quota recalc,mailbox list,acl get`입니다. `extra.conf` 관리 블록은 키와 HTTP 리스너를 두고, 허용 목록은 `remote 0.0.0.0/1`·`remote 128.0.0.0/1`·`remote ::/1`·`remote 8000::/1` 네 블록 안에 각각 설정합니다. IP로 들어오는 doveadm 연결에만 허용 목록을 적용해 mailcow replicator의 unix 소켓 연결은 그대로 둡니다. 기존 전역 허용 목록 블록은 적용 시 키를 유지한 새 형식으로 갱신하고 reload하며, `--check`는 새 형식만 통과합니다. 포트12346은 호스트에 게시하지 않습니다. `DOVEADM_KEY`는 관리 env에만 넣고 공개 웹메일에는 전달하지 않습니다.

야간 검색 색인을 켜면 아래 [야간 검색 색인](#13-야간-검색-색인)에 적힌 다섯 명령만 추가로 허용합니다.

릴레이는 `/home/mailcow-dockerized/data/conf/postfix/extra.cf`와 `data/conf/rspamd/local.d/options.inc`가 모두 있을 때만 연결합니다. 특히 mailcow 기본 상태에서 `options.inc`가 없으면 빈 파일을 만들지 않고 두 마운트와 `RELAY_FILES`를 비운 뒤 경고합니다. 기능은 `RELAY_DISABLED`로 꺼지고 verify의 파일 검사는 실패로 표시됩니다. 설정을 검토해 두 파일을 준비하거나 선택값을 false로 되돌립니다.

릴레이를 켜면 `postfix/mailstack-relay`와 `rspamd/mailstack-relay` 전용 하위폴더만 `/run/relay/postfix`와 `/run/relay/rspamd`에 `rw,z`로 연결합니다. 원래 설정 폴더는 `/run/relay/legacy/postfix`와 `/run/relay/legacy/rspamd`에 RO로 연결해 전환 전 목록만 읽습니다. `RELAY_FILES`는 `/run/relay/postfix/mynetworks,/run/relay/rspamd/local_addrs.map`입니다. 폴더는 `root:64250`·2775, map은 `1000:64250`·0664로 setup/update가 맞춥니다. 예전 extra/options 쓰기 ACL은 제거하고 전용 폴더 안에서만 원자 교체합니다. SELinux는 공유 `:z` 라벨을 사용하며 실제 Rocky enforcing 환경에서 AVC와 두 서비스의 읽기, 앱의 교체 권한을 검증해야 합니다. 자세한 전환·실패·원복 절차는 아래 “관리 화면 릴레이 IP의 파일 방식 전환” 절을 따릅니다.

검증은 `apply-dovecot-admin-api.sh --check`, 관리 컨테이너 안 두 릴레이 파일의 존재·읽기, 시험 메일함 개수·용량, 두 릴레이 목록의 일치 여부를 포함합니다. 메일 정리의 삭제는 휴지통으로 옮기지 않으므로 기준일·대상·개수를 확인해야 합니다.

### 2단계 끄기와 릴레이 항목 보존

원하는 선택값을 false로 바꾼 뒤 같은 `webmail_prepare` → 관리 profile up → verify 순서로 실행합니다. doveadm 관리 블록은 `--revert -y`로 제거하고 reload합니다. 릴레이는 파일 연결만 해제하며 이미 저장한 허용 IP는 자동 삭제하지 않습니다. 연결을 끄기 전 새 형식의 변경 기록으로 IP를 되돌릴 수 있습니다. 전체 레이아웃 원복은 아래 전용 전환 스크립트의 명시적 `--revert -y` 절차를 따릅니다.

`apply-postfix-edge.sh apply`는 기본 고정 목록 뒤에 관리 화면이 더한 릴레이 IP를 보존합니다. `--revert`는 망 분리 표식과 중계 제외 항목만 제거합니다. 관리 릴레이 IP가 있으면 기본 허용 목록과 함께 표식 밖 `mynetworks`로 남기므로 관리 항목을 지우지 않습니다. 관리 릴레이 IP가 없으면 기존 되돌리기 동작을 유지합니다. 해석할 수 없는 항목이나 별도 `mynetworks`와의 충돌은 자동 병합하지 않고 멈춥니다. 전체 teardown도 Dovecot 관리 블록을 먼저 제거하며 관리 기록·로고 볼륨은 보존합니다.

### 신뢰 발신 장비 (발신자 + IP 짝)

`MAIL_TRUSTED_SENDER_ENABLE=false`가 기본값입니다. `true`로 켜고 setup/update를 실행하면 SMTP 발신자와 접속 IP가 **같은 짝**으로 목록에 있을 때만 `MAILSTACK_TRUSTED_SENDER` 점수 -100을 더합니다. 강제 수락이나 검사 생략이 아니므로 바이러스(+2000), 발신자 차단 등 기존 검사는 계속 적용됩니다. IP 대역(CIDR)은 지원하지 않습니다. 관리 화면이 켜져 있으면 '운영 · 보안 → 신뢰 발신 장비'에서 짝과 발신자별 메모를 관리합니다. 규칙 기능은 웹메일·관리 화면 설치 없이도 먼저 적용할 수 있습니다.

선적용은 **`scripts/apply-rspamd-trusted-sender.sh` 파일 하나만 복사**해서 실행할 수 있습니다. Bash, Python 3, `getent`, POSIX ACL 도구(`getfacl`·`setfacl`, Debian/Ubuntu의 `acl` 패키지), 실행 중인 mailcow Rspamd와 Docker Compose가 필요합니다. `MAILCOW_DIR` 기본값은 `/home/mailcow-dockerized`입니다. 호스트 그룹 64250이 이미 존재하거나 NSS 조회가 실패하면 적용을 거부합니다. 다른 이름 있는 ACL도 자동 변경하지 않고 거부합니다.

```bash
# 공개 저장소에는 합성 값만 사용합니다. 실제 seed는 서버의 비공개 파일로 준비합니다.
cat > /tmp/trusted-example.map <<'MAP'
# mailstack trusted senders v1
#@sender reports@example.com memo=백업 리포트
reports@example.com|192.0.2.10
reports@example.com|2001:db8::1
MAP
sudo env MAILCOW_DIR=/home/mailcow-dockerized bash scripts/apply-rspamd-trusted-sender.sh apply -y --seed /tmp/trusted-example.map
sudo env MAILCOW_DIR=/home/mailcow-dockerized bash scripts/apply-rspamd-trusted-sender.sh --check
```

seed는 `data/conf/rspamd/override.d/mailstack-trusted/trusted_senders.map`이 **없을 때만** 읽습니다. 기존 파일이 있으면 seed가 달라도 덮어쓰지 않습니다. 선적용 뒤 관리 화면에서 수정한 목록도 나중 스택 설치·업데이트가 그대로 이어받습니다. seed 없이 처음 적용하면 첫 줄만 있는 빈 목록을 만듭니다. 파일은 첫 줄 `# mailstack trusted senders v1`, 발신자마다 `#@sender <소문자 주소> memo=<80자 이하 메모>`, 그 뒤 `<소문자 주소>|<IP>` 줄 순서입니다. 발신자·IP를 각각 정렬하고 중복 없이 끝 줄바꿈 하나를 둡니다. IPv4는 앞자리 0 없는 점 표기, IPv6는 압축 소문자 표기이며 대역·공백·제어문자는 허용하지 않습니다. 표준 형식이 아닌 seed 또는 기존 목록은 전체를 오류로 처리합니다.

스크립트는 `override.d/multimap.conf`를 표식과 함께 통째로 관리합니다. 같은 이름의 표식 없는 파일이 있으면 중단합니다. `rspamadm configtest`가 실패하면 원래 규칙·권한으로 복구합니다. 규칙 파일이 바뀌거나 삭제될 때만 Rspamd를 한 번 재시작하며, 목록만 바꾸면 재시작하지 않습니다. 목록은 Rspamd가 자동으로 다시 읽습니다. 재시작하는 몇 초 동안 수신은 잠시 지연될 수 있습니다. 재시작 자체가 실패하면 디스크의 규칙은 유지되므로 원인을 고친 후 `docker compose restart rspamd-mailcow`를 다시 실행합니다.

**옛 발신자만 보는 화이트리스트 줄은 이 스크립트가 지우지 않습니다.** 서버별 `custom/global_smtp_from_whitelist.map`을 별도로 백업하고 대상 줄만 제거해야 짝 검사로 좁혀집니다. 적용 실패 시 옛 줄을 자동 복구하지도 않습니다. 다른 multimap 규칙 보존, 짝 불일치·빈 발신자·바이러스 거절, 목록 변경 자동 반영은 시험 VM/서버에서 따로 확인합니다.

관리 컨테이너에는 목록 전용 폴더만 `/run/trusted:rw,z`로 연결하고 그룹 64250을 추가합니다. 관리 env `TRUSTED_SENDER_FILE`은 켬이면 `/run/trusted/trusted_senders.map`, 끔이면 빈 값입니다. 폴더의 그룹 ACL `g:64250:rwx`와 기본 ACL `d:g:64250:rw`, 파일의 `g:64250:rw`로 Rspamd 재시작 후에도 관리 화면이 파일을 원자 교체할 수 있게 합니다. **SELinux 주의:** mailcow Rspamd는 상위 `override.d`를 `:Z`로 연결하므로 관리 컨테이너의 하위 폴더 `:z`와 라벨이 충돌할 수 있습니다(릴레이와 같은 주의 사항). SELinux를 켠 서버는 반영 전에 Docker SELinux 설정·AVC(`ausearch -m avc --input-logs`)를 확인하고, Rspamd 재시작 뒤에도 관리 컨테이너의 node UID로 목록 읽기·쓰기·rename이 되는지 시험합니다. 거부가 있으면 반영을 멈추고 라벨을 확인합니다.

끄려면 `.env`를 `MAIL_TRUSTED_SENDER_ENABLE=false`로 바꾸고 update를 실행합니다. 관리 env/override를 수동 생성하는 경우에도 `webmail_prepare` 후 관리 컨테이너를 재생성해야 메뉴와 연결이 해제됩니다. 직접 규칙만 되돌리려면 아래 명령을 사용합니다. **규칙만 제거하며 목록 파일·폴더는 남깁니다.** teardown도 컨테이너를 내리기 전에 같은 되돌리기를 실행합니다. 단, **전체 teardown은 기존 동작대로 mailcow 설치 디렉터리까지 지우므로 목록도 삭제됩니다.** 전체 제거 전에 보관할 목록은 설치 경로 밖으로 백업합니다. 키도 관리 규칙도 없는 옛 `.env`에는 새 적용 단계를 실행하지 않습니다.

```bash
sudo env MAILCOW_DIR=/home/mailcow-dockerized bash scripts/apply-rspamd-trusted-sender.sh --revert -y
```

## 13. 야간 검색 색인

설치·업데이트는 Dovecot의 문자셋 별칭을 적용하여 Outlook 한국어 메일의 `ks_c_5601-1987`을 `cp949`로 읽도록 합니다. 제목과 본문 검색·색인에 반영되며, 이미 색인된 메일은 다시 색인해야 합니다. 재색인 방법은 운영자가 판단하며 저장소에서는 별도 재색인 도구를 제공하지 않습니다.

자동 색인이 건너뛴 메일 폴더를 매일 KST 시간 창 안에서 한 번에 하나씩 색인합니다. 기본 창은 **03:00~06:00**이며, 06:00 이후에는 새 폴더를 시작하지 않고 진행 중인 폴더는 마무리합니다. 완료 시각을 06:00으로 강제하지 않습니다. 창 안에서 관리 앱이 늦게 기동하면 그날 미실행분을 시작하고, 창 밖이면 다음 날까지 기다립니다.

색인 HTTP 요청이 600초를 넘기거나 연결이 끊기면, 해당 폴더를 60초마다 재측정합니다. 미색인 메일이 0통이면 완료합니다. 색인 수가 한 번 늘 때마다 10분 정체 확인 시간을 다시 계산합니다. 10분간 색인 수가 늘지 않거나 유효한 측정값을 얻지 못하면 해당 폴더를 실패로 기록하고 다음 폴더를 확인합니다. 실패 폴더는 다음 예약에서 우선 처리합니다.

휴지통·스팸함은 폴더 이름이 아닌 special-use(`\Trash`·`\Junk`) 설정으로 제외합니다. 공유(`Shared/`)·가상(`WebmailVirtual/`) 폴더와 이름에 `*` 또는 `%`가 들어간 폴더도 제외합니다. 제외된 폴더의 미색인 메일은 이 작업으로 처리되지 않습니다.

### 켜기·끄기와 적용

관리 화면과 doveadm 관리를 먼저 켭니다(`WEBMAIL_ADMIN_ENABLE=true`, `WEBMAIL_ADMIN_DOVEADM_ENABLE=true`). 스택 저장소의 `.env`에서 다음 값을 설정합니다. 켜기 기본값은 `false`이며 setup·update가 선택값을 자동으로 바꾸지 않습니다.

```dotenv
MAIL_FTS_NIGHTLY_ENABLE=true
MAIL_FTS_NIGHTLY_START=03:00
MAIL_FTS_NIGHTLY_END=06:00
```

시각은 서버 시간대와 무관하게 `Asia/Seoul`(KST)의 `HH:MM`입니다. 시작과 끝은 달라야 합니다(`START != END`). 시작이 끝보다 늦으면 자정을 넘는 창입니다(예: `22:00`~다음 날 `06:00`). 실행 일자는 창이 시작된 KST 날짜로 저장하므로 자정 전후에 재시작해도 같은 창에서 두 번 실행하지 않습니다. 종료 시각부터는 새 폴더를 시작하지 않고 진행 중인 폴더의 완료를 기다립니다. 끄려면 `MAIL_FTS_NIGHTLY_ENABLE=false`로 바꿉니다. 설정 후 스택 저장소 루트에서 기존 update를 실행합니다. mailcow 자체를 갱신하지 않는 경우는 다음과 같습니다.

```bash
sudo ./scripts/update.sh -y --skip-mailcow-update
sudo bash scripts/apply-dovecot-admin-api.sh --check
```

update가 관리 env를 재생성하고 컨테이너와 Dovecot 허용 목록을 적용합니다. 허용 목록 적용만 별도로 해야 하면 같은 루트에서 `sudo bash scripts/apply-dovecot-admin-api.sh apply -y`를 사용합니다. 이것만 실행하면 관리 env의 예약 설정은 갱신되지 않습니다.

켜면 기존 여섯 명령에 `index`, `mailbox status`, `user`, `fts-flatcurve stats`, `mailbox metadata get` 다섯 개를 추가합니다. **허용 목록 변경에 필요한 Dovecot reload는 접속 중인 IMAP·POP 세션을 끊습니다.** 사용자 공지 후 반영하고 대량 import·복사·이동 등 메일 작업과 겹치지 않게 합니다. 야간 색인 실행 자체에는 reload가 없습니다.

시험에서는 대량 import 도중 reload와 겹쳐 쿼터가 실제 20,013통 대신 13통으로 남은 사례가 있었습니다(원인 확정용 대조 시험은 하지 않음). 쿼터 어긋남이나 `Quota is now desynced` 경고가 있으면 대량 작업 종료 후 해당 계정만 재계산하고 확인합니다. 주소와 설치 경로는 실제 값으로 바꿉니다.

```bash
cd /home/mailcow-dockerized
docker compose exec -T dovecot-mailcow doveadm quota recalc -u user@example.test
docker compose exec -T dovecot-mailcow doveadm quota get -u user@example.test
```

### 운영 현황의 '검색 색인' 읽기

카드는 보기 전용입니다. 예약 켜짐·꺼짐, KST 시간 창, 다음 예약, 마지막 실행 시작·끝, 폴더별 마지막 측정 합계를 보여줍니다. 새로고침은 저장된 결과만 읽으며 전수 측정을 추가 실행하지 않습니다.

| 표시 | 의미·조치 |
|---|---|
| 미실행 | 저장된 실행 기록이 없습니다. 예약 켜짐과 다음 창을 확인합니다. 상태 손상 초기화 직후에도 이렇게 보입니다 |
| 실행 중 | 측정 또는 순차 색인 중입니다. 현재 폴더가 표시되면 그 폴더를 처리하고 있습니다 |
| 종료 시각 초과·마무리 중 | 끝 시각을 지났지만 현재 작업을 기다립니다. 앱을 재시작해도 원격 색인이 멈추는 것은 아닙니다 |
| 완료 | 이번 실행이 정상 종료됐습니다. 제외 폴더나 이후 새로 도착·이동한 메일까지 모두 색인됐다는 뜻은 아닙니다 |
| 시간 창 종료 | 시간 창이 끝나 측정 또는 남은 폴더 처리를 마치지 못했습니다. 다음 날 재측정해 이어갑니다 |
| 일부 실패 | 일부 측정·색인이 실패했습니다. 상세의 계정·폴더와 실패 사유를 확인합니다 |
| 종료 확인 필요 | 이전 실행의 원격 색인 잠금이 남아 있습니다. 다음 예약에서 재측정 후 자동 해제합니다 |
| 상태 손상 | 저장된 상태를 읽을 수 없어 자동 작업을 막았습니다. 원격 종료 확인 후 손상 상태 복구가 필요합니다 |
| 측정 미완료 | 전수 측정을 끝내지 못해 미확인 폴더 수·잔량을 알 수 없습니다. 합계를 확정 총수로 읽지 않습니다 |
| 오래된 측정 | 마지막 측정이 24시간을 넘겼습니다. 현재 잔량으로 보지 말고 예약·앱 상태를 확인합니다 |

미색인 추정은 각 폴더의 `메일 수 − 색인 수`를 바탕으로 한 마지막 측정값입니다. 전체 실시간 잔량이 아닙니다. 미측정·실패 폴더는 합계에서 빠지므로 **합계 0통이어도 측정 실패 수와 제외 폴더를 함께 확인**합니다. '색인 상세'에서 미색인 상위 20개와 실패·미측정·제외 사유, 폴더별 측정 시각·샤드 수를 볼 수 있습니다. 수동 복구한 폴더는 다음 예약 재측정 전까지 '미측정 · 수동 복구 · 실행 결과 미확인'으로 남을 수 있습니다.

### 이전 실행의 잠금 자동 복구

이전 실행의 잠금이 남아 있으면 다음 예약이 해당 폴더를 60초마다 재측정합니다. 미색인 수가 0이 되거나 색인 수가 10분간 늘지 않으면 잠금을 해제하고 남은 실행을 계속합니다. 10분 동안 측정값을 얻지 못하면 해당 폴더를 실패로 기록하고 잠금을 해제합니다. 재시작 기록에 처리 중인 폴더가 없으면 바로 해제합니다. 카드의 '마지막 자동 복구'에 해제 시각과 측정 실패 여부가 표시됩니다.

### '종료 확인 필요' 수동 복구

상태 파일이 손상됐거나 예약을 기다리기 전에 복구해야 할 때에는 아래 수동 절차를 사용합니다. HTTP 연결이나 관리 앱이 종료된 뒤에도 Dovecot의 원격 색인은 계속될 수 있습니다.

1. 카드의 대상 계정·폴더와 발생 시각을 기록합니다. 스택 `.env`를 `MAIL_FTS_NIGHTLY_ENABLE=false`로 바꾸고 `/home/webmail`에서 `sudo docker compose --profile admin stop webmail-admin`으로 예약 프로세스를 멈춥니다. 이 단계도 원격 색인을 중단하지는 않습니다.
2. Mailcow 호스트에서 Dovecot 컨테이너의 `doveadm-server` 프로세스와 CPU 사용을 간격을 두고 확인합니다. 다음 명령을 반복해 PID·누적 CPU 시간의 증가와 작업 종료를 살핍니다. 프로세스 제목만으로 대상 계정·폴더를 식별할 수 없으므로 PID가 없다는 사실만으로 종료를 단정하지 않습니다.

   ```bash
   cd /home/mailcow-dockerized
   docker top "$(docker compose ps -q dovecot-mailcow)" -eo pid,ppid,pcpu,time,args
   docker stats --no-stream "$(docker compose ps -q dovecot-mailcow)"
   ```

3. 기록한 해당 폴더의 메일 수·색인 수를 직접 대조합니다. `Archive`와 예시 주소는 해당 값으로 바꾸며, 폴더에 `*`·`%`가 있으면 패턴으로 여러 폴더가 조회될 수 있으므로 그대로 쓰지 않습니다. 실행 중에는 수치가 증가할 수 있습니다. 색인 수가 메일 수에 도달했는지, 프로세스와 CPU 활동이 끝났는지 함께 확인합니다. 불일치나 실패가 남으면 그 상태와 종료 확인 근거를 기록합니다.

   ```bash
   docker compose exec -T dovecot-mailcow doveadm mailbox status -u user@example.test 'messages guid uidvalidity' 'Archive'
   docker compose exec -T dovecot-mailcow doveadm fts flatcurve stats -u user@example.test 'Archive'
   ```

4. 원격 작업이 끝났음을 확인한 뒤 스택 루트에서 위 update를 실행해 예약 꺼짐을 적용하고 관리 컨테이너를 다시 올립니다. 이후 아래 명령으로 **요약만 먼저 확인**합니다. `--by`에는 담당자 이름, `--reason`에는 대상·확인 시각·프로세스와 수치 대조 근거를 적습니다. `--remote-stopped`는 운영자가 원격 종료를 확인했다는 선언이며 도구가 대신 확인해 주지 않습니다.

   ```bash
   docker exec webmail-admin node bin/fts-unlock.js --by operator --reason '원격 종료와 대상 폴더 수치 확인' --remote-stopped
   ```

   `--yes`가 없으면 요약을 출력한 뒤 `CLI_CONFIRM_REQUIRED`(종료 코드 2)로 끝나며 상태·잠금은 바꾸지 않습니다. 대상과 상태가 맞으면 같은 인수에 `--yes`를 붙여 해제합니다.

   ```bash
   docker exec webmail-admin node bin/fts-unlock.js --by operator --reason '원격 종료와 대상 폴더 수치 확인' --remote-stopped --yes
   ```

5. '상태 손상'이면 같은 종료 확인을 거친 뒤 위 요약 명령과 실제 해제 명령에 `--reset-damaged`를 추가합니다. 손상 원본은 관리 컨테이너의 `/data/fts-nightly/state.json.damaged-<시각>`에 보존하고 빈 상태로 복구합니다. `/data`의 영속 저장소와 보존 파일을 지우지 않습니다. 해제 결과의 `locked: false`, `indexBlocked: false`를 확인하고 카드를 다시 조회합니다. 다시 켜려면 `.env`를 `true`로 바꾸고 같은 update를 적용합니다. 복구 자체가 즉시 색인을 실행하지는 않습니다.

### 부하와 실측 범위

시험 VM의 합성 메일 기준으로 2만 통 폴더는 약 150초, 50,002통 폴더는 **371.6초**로 색인 요청의 600초 제한 안에 완료됐습니다. 228~232개 폴더 전수 측정은 약 35~55초였습니다. 메일 크기·내용·기존 샤드와 서버 성능에 따라 달라지며 운영 메일의 완료 시간을 보장하는 값은 아닙니다.

색인 중 CPU 코어 하나를 거의 가득 사용했습니다. 동시 색인은 한 번에 한 폴더입니다. 5만 통 시험의 색인 디스크는 완료 후 약 24MiB 증가했고, 끝의 optimize 순간에는 약 49MiB로 약 두 배가 필요했습니다. 여유 공간을 확보하세요. 실행 중 폴더의 이동·삭제가 잠시 늦어질 수 있으며, **대량 MOVE의 목적지에는 새 미색인 적체가 생길 수 있습니다.**

전수 측정은 하루 1회이며 처리할 폴더는 전후에 다시 측정합니다. 연결이 끊기거나 이전 실행의 잠금이 남으면 해당 폴더만 추가로 측정합니다. 메일어드민 **한 개만 실행하는 구성**을 전제로 하며 관리 컨테이너 두 개의 동시 실행은 지원하지 않습니다. 여러 관리자가 카드를 열어도 측정 빈도는 늘지 않습니다.

### 되돌리기

1. 진행 중이거나 종료 확인이 필요한 작업은 위 절차로 원격 종료부터 확인합니다. `.env`의 `MAIL_FTS_NIGHTLY_ENABLE=false`를 적용하고 같은 update를 실행합니다.
2. doveadm 허용 목록에서 야간 색인용 다섯 명령만 빠집니다. 기존 `search`, `expunge`, `quota get`, `quota recalc`, `mailbox list`, `acl get` 여섯 개와 키·remote 구조는 유지합니다. **이 기능만 끌 때 `apply-dovecot-admin-api.sh --revert`를 쓰면 기존 관리 기능까지 꺼지므로 사용하지 않습니다.** 허용 목록 축소도 reload와 세션 단절을 수반합니다.
3. 앱 판도 되돌려야 하면 배포 전에 보관한 이전 이미지의 태그·다이제스트로 `/home/webmail/docker-compose.yml`의 해당 `image:`를 복원하고 `cd /home/webmail` 후 `sudo docker compose --profile admin up -d --no-build`로 다시 올립니다. 기존 이미지 복귀에 `build`를 섞지 않습니다. 예약 꺼짐을 유지하고 관리·웹메일 상태를 확인합니다.
4. 관리 컨테이너의 `/data/fts-nightly`는 복구·조사와 이후 재적용을 위해 보존합니다. 이미 생성된 검색 색인은 그대로 둬도 됩니다. 메일이나 색인 파일을 삭제하는 작업은 되돌리기에 필요하지 않습니다.

### 메일 중복 검사 위치

설치·업데이트는 `scripts/apply-dovecot-dedupe.sh apply -y`로 mailcow의 기본 Message-ID 중복 검사를 `global_sieve_before`로 옮기고 `global_sieve_after`의 기존 검사는 마커 안에서 주석 처리합니다. 관리·개인 필터의 `stop`, `fileinto`, `redirect`보다 먼저 검사하여 같은 수신자에게 복제된 메일을 걸러냅니다. 첫 사본은 다음 필터로 통과하며 키·기간은 바꾸지 않습니다(기본 mailcow 기간 1분). 두 호스트 파일을 백업한 뒤 실행 파일에 복사·`sievec`하며 reload·재시작은 하지 않습니다. 기존 before에 명령이 있거나 after의 upstream 중복 블록이 예상과 다르면 무변경 중단합니다. `MAILCOW_DIR=/home/mailcow-dockerized bash scripts/apply-dovecot-dedupe.sh --check`로 호스트·컨테이너 일치를 확인하고, `--revert -y`로 before 블록 제거와 after 원문 복원을 합니다(다음 설치·업데이트 시 다시 적용). 실제 배달 검증은 고유 Message-ID의 합성 메일로 첫 사본 보존과 후속 중복 제거를 확인합니다.

### LMTP 같은 수신자 순차 배달 (동시 1)

설치·업데이트는 `scripts/apply-postfix-lmtp-concurrency.sh apply -y`로 `extra.cf`의 관리 블록과 실행 중인 Postfix에 `lmtp_destination_concurrency_limit = 1`을 설정합니다. `lmtp_destination_recipient_limit`은 변경하지 않습니다(mailcow 기본값 1 유지).
같은 수신자에게 병렬 배달하면 `global_before` 중복 검사가 서로의 배달을 확인하지 못하므로 동시 1을 기본으로 사용합니다. 2026-10-26 정체 원인은 팀 Sieve 재발송이었으며 팀 별칭 전환으로 해소됐습니다.

남은 `lmtp-serial` 블록은 먼저 `MAILCOW_DIR=/home/mailcow-dockerized bash scripts/apply-postfix-lmtp-serial.sh --revert -y`로 제거해야 합니다. 새 스크립트는 해당 블록이 남아 있으면 무변경 중단하며, 기존에 수동 적용한 정확한 세 줄(`# BEGIN mailstack lmtp-concurrency (2026-10-26 장애 대응)`, `lmtp_destination_concurrency_limit = 50`, `# END mailstack lmtp-concurrency`)과 기존 관리 블록의 값 50·1을 흡수해 동시 1로 맞춥니다. 다른 값·수정된 마커·블록 밖 같은 키는 무변경 중단합니다. 파일과 적용 직전 명시 설정을 백업하고 `postfix check` 후 reload만 수행하며, 실패하면 실행 직전 상태로 복원합니다. `MAILCOW_DIR=/home/mailcow-dockerized bash scripts/apply-postfix-lmtp-concurrency.sh --check`는 파일·실제 값이 모두 1인지 확인합니다. `--revert -y`는 관리 블록을 제거하고 최초 적용 전 런타임 설정을 복원합니다(수동 50을 흡수했다면 런타임 복원값도 50). 기존 관리 블록의 `original-main.cf` 주석은 그대로 유지합니다. 다음 설치·업데이트에서도 동시 1을 다시 적용합니다.

### Rspamd 일반 검사 프로세스 4개

설치·업데이트는 `scripts/apply-rspamd-worker-normal.sh apply -y`로 `data/conf/rspamd/override.d/worker-normal.custom.inc`에 `count = 4;` 관리 블록을 유지합니다. 파일이 없으면 만들고, 기존 파일의 다른 내용·소유자·권한은 보존합니다. 기존에 수동 적용한 두 줄(`# 2026-10-26 장애 대응: 검사 프로세스 1 -> 4`와 바로 다음 `count = 4;`)만 블록으로 흡수합니다. 다른 값, 여러 count, 수정된 마커가 있으면 변경 없이 중단합니다. 변경 전 파일은 같은 디렉터리의 `.bak-worker-normal-*`로 백업합니다. 최초 생성 시 백업은 빈 파일입니다.

```bash
sudo env MAILCOW_DIR=/home/mailcow-dockerized bash scripts/apply-rspamd-worker-normal.sh apply -y
sudo env MAILCOW_DIR=/home/mailcow-dockerized bash scripts/apply-rspamd-worker-normal.sh --check
# 아래 일회성 정리도 필요하면 먼저 수행한 뒤 한 번만 재시작합니다.
cd /home/mailcow-dockerized && sudo docker compose restart rspamd-mailcow
```

스크립트는 재시작을 실행하지 않고 변경 시 재시작 필요 안내만 출력합니다. `--check`와 verify는 **파일의 관리 블록만** 확인하며 실행 중인 프로세스 수는 확인하지 않습니다. `--revert -y`는 관리 블록만 제거하고 백업을 남깁니다(생성된 빈 파일은 유지). 되돌린 설정 반영에도 Rspamd 재시작이 필요하며 다음 설치·업데이트는 다시 적용합니다.

일부 서버에만 한때 수동으로 추가한 백신 검사 생략 줄은 레포에서 관리하지 않습니다. 다음 일회성 명령은 `local.d/antivirus.conf`의 clamav 블록에서 `max_size = 20971520;` 다음에 넣었던 주석·whitelist 두 줄과, `local.d/external_services.conf`의 oletools 블록에서 `retransmits = 1;` 다음에 넣었던 주석·whitelist 두 줄만 제거합니다. 두 원문이 각각 한 번 있는지 먼저 확인하고 `.bak-remove-skipsieve` 백업을 남깁니다. 두 파일이 추가 뒤 바뀌지 않았다면 같은 폴더의 원본 `*.bak-skipsieve-20261026`으로 각각 덮어써도 결과는 같습니다. **제거 후 `docker compose restart rspamd-mailcow`가 필요하며 HUP으로는 반영되지 않습니다.** 이 정리는 setup·update에서 자동 실행하지 않습니다.

```bash
sudo python3 -c 'from pathlib import Path; import shutil; root=Path("/home/mailcow-dockerized/data/conf/rspamd/local.d"); pairs=[("antivirus.conf", "  # 2026-10-26 Dovecot Sieve 재발송 사본(172.22.1.250)은 원본 수신 때 검사됨 - 건너뜀\n"), ("external_services.conf", "  # 2026-10-26 Dovecot Sieve 재발송 사본은 건너뜀\n")]; rows=[(root/name, (comment + "  whitelist = \"/etc/rspamd/custom/dovecot_trusted.map\";\n").encode()) for name,comment in pairs]; data=[(p,block,p.read_bytes()) for p,block in rows]; assert all(raw.count(block)==1 and not Path(str(p)+".bak-remove-skipsieve").exists() for p,block,raw in data), "원문/백업 확인 필요: 변경하지 않음"; [(shutil.copy2(p,str(p)+".bak-remove-skipsieve"),p.write_bytes(raw.replace(block,b"",1))) for p,block,raw in data]'
```


### 템플릿 서버 설정 (1단계)

개인 템플릿은 사용자 메일함의 `Templates`와 하위 `Templates/공유`에 메일로 저장하는 구조입니다. 이 폴더는 Thunderbird 등 다른 IMAP 프로그램에서도 일반 폴더로 보이며, 본문·첨부를 포함한 용량은 사용자 메일함 용량에 포함됩니다. 웹메일에서 템플릿 저장·불러오기·변수 채우기·공유를 사용할 수 있습니다. 회사 공용 템플릿은 웹메일 DB에 저장하며, 관리 화면에서 작성·대상을 관리하고 웹메일에서 읽기·불러오기·내 템플릿으로 복사할 수 있습니다.

`WEBMAIL_ENABLE=true`인 setup·update는 `scripts/apply-dovecot-template-groups.sh apply -y`를 실행합니다. 별도 토글 없이 `extra.conf`에 다음 관리 블록을 넣어 로그인 사용자의 도메인을 ACL 그룹으로 사용합니다.

```conf
# BEGIN mailstack template-groups (apply-dovecot-template-groups.sh)
plugin {
  acl_groups = %d
}
# END mailstack template-groups
```

`bash scripts/apply-dovecot-template-groups.sh --check`는 블록과 `doveconf -n`의 실효 설정을 확인합니다. apply는 멱등이며 내용이 같으면 추가 백업·reload가 없습니다. 변경 전 `extra.conf.bak.*`를 남기고 설정 검사 또는 reload가 실패하면 원문을 복원합니다. 다른 설정은 보존하고 `extra.conf` 권한은 0600으로 유지합니다. 컨테이너 재시작 없이 Dovecot reload만 하며 열린 IMAP·POP 연결은 한 번 끊길 수 있습니다. 관리 블록 밖에 `acl_groups`가 있거나 표식이 손상·중복되면 무변경 중단하므로 직접 확인 후 재실행하세요.

템플릿 공유의 단위는 `Templates/공유` 하나이며, 이 서버의 활성 사용자(`user=<주소>`) 또는 같은 도메인 전체(`group=<도메인>`)에 읽기 전용 `lr` 권한을 주는 구조입니다. `anyone`·`authenticated`는 사용하지 않습니다. 다른 도메인은 그룹에 해당하지 않습니다. 메일함 전체 공유가 켜져 있으면 INBOX 공유를 받은 사람은 공유 폴더 밖의 템플릿도 읽을 수 있습니다. INBOX 공유 회수는 그 상속 접근을 없애지만, 템플릿 폴더에 따로 준 공유는 유지합니다.

관리 화면의 공유 목록·스냅숏·변경 기록에는 템플릿의 실제 ACL도 계속 표시합니다. 관리의 **공유 빼기·남은 권한 정리·공유 기록 되돌리기**는 `Templates` 및 `Templates/…`의 명시적 ACL을 변경하지 않습니다. 과거 기록에 템플릿 ACL 변경이 들어 있어도 복원 때 현재 템플릿 ACL을 보존합니다. 메일 정리는 미리보기 개수·실행 직전 재확인·삭제·삭제 후 확인 모두에서 같은 트리를 제외합니다. `Templates-old`, `Archive/Templates` 등은 이 보호 대상이 아닙니다.

`apply-dovecot-webmail.sh`의 AllMail 가상 폴더는 `Templates`와 `Templates/*`를 제외합니다. 이 AllMail을 쓰는 전체편지함·통합 검색에도 템플릿 메일이 섞이지 않습니다. `Templates-old`는 제외하지 않습니다.

신규 템플릿 폴더의 ACL 초기화 실패 뒤 빈 폴더 삭제도 실패하거나 폴더가 비어 있지 않으면 503과 `TEMPLATE_FOLDER_RECOVERY_REQUIRED` 경고를 남깁니다. 자동 재판별이나 재정리는 하지 않습니다.
해당 계정의 `Templates/공유` ACL을 `doveadm acl get -u <계정> 'Templates/공유'`로 확인하고 원하지 않는 항목을 `doveadm acl delete`로 제거한 뒤 재시도하세요. 생성 실패 대상이 `Templates`이면 그 폴더도 같은 방법으로 확인합니다.

템플릿 설정을 되돌릴 때는 다음 순서를 지킵니다.

1. 반영 전 스택 snapshot, `/home/webmail` 소스 tar, `before-<HEAD>` 이미지 tag와 Dovecot `extra.conf` 사본을 확보합니다.
2. **스택을 이전 HEAD로 되돌리기 전에, 현재 HEAD의 새 스크립트가 있는 상태에서 먼저** `bash scripts/apply-dovecot-template-groups.sh --revert -y`로 관리 블록을 제거하고 reload합니다.
3. 스택을 이전 HEAD로 되돌립니다.
4. 이전 HEAD의 `bash scripts/apply-dovecot-webmail.sh apply -y`로 AllMail 정의를 원복하고, 이전 HEAD의 `bash scripts/apply-webmail-dbuser.sh apply`로 회사 공용 템플릿 DB 권한을 회수합니다. 공지 권한은 이전 HEAD의 구성대로 유지하며 표·데이터는 삭제하지 않습니다.
5. `$WEBMAIL_DIR`을 반영 전 소스 tar로 복원하고 `mailstack-webmail:before-<반영할 HEAD>` 이미지를 `mailstack-webmail:local`로 다시 tag합니다. 이전 HEAD의 스택 저장소 루트에서 위 **「공지 변경 이전 버전으로 되돌리기」 3단계의 명령 블록 전체**를 실행합니다. 그 블록으로 경로 변수·스택 환경과 `webmail-env.sh`·edge/log-archive 함수를 준비한 뒤, 이미지 빌드 없이 웹메일·켜져 있던 관리 컨테이너를 재생성합니다.

사용자 `Templates` 폴더·메일·ACL은 삭제하지 않고 일반 폴더로 남깁니다. `acl_groups` 제거 후 도메인 그룹 ACL은 어느 사용자에게도 맞지 않아 효력이 없어집니다. 복원 뒤 `verify.sh`, 웹메일 로그인·메일 발송 1통, 공유 메일함 보기를 확인합니다. 중간 실패는 원인을 해결한 뒤 같은 HEAD의 update를 재실행합니다. 운영 반영은 별도 승인 후 수행합니다.


### Netfilter 멈춤 감시

netfilter의 옵션 갱신과 로그 감시가 겹치면 `max_attempts` 조회 오류 뒤 로그 감시 또는 autopurge 스레드가 멈출 수 있습니다. 컨테이너는 실행 중이어도 새 차단이나 기존 차단 해제를 처리하지 못할 수 있습니다. setup·update는 `/usr/local/sbin/mailcow-netfilter-watchdog`와 `/etc/cron.d/mailcow-netfilter-watchdog`를 설치하여 매분 확인합니다.

감시 도구는 compose 서비스 라벨 `netfilter-mailcow`로 실행 중인 컨테이너를 찾고, 현재 시작 시각 이후 로그에 `Error reading log line from pubsub` 또는 `Exception in thread`가 있으면 해당 컨테이너를 재시작합니다. 후자는 autopurge를 포함한 어느 스레드든 처리되지 않은 예외가 난 경우를 감지합니다. 로그는 전체를 변수에 보관하지 않고 스트림으로 끝까지 읽어 판정합니다. 재시작하면 **기존 차단 목록이 초기화됩니다**(upstream 동작). 컨테이너가 없거나 여러 개면 재시작하지 않으며, 동시 감시는 잠금으로 중복 재시작을 막습니다. 정상 주기는 기록하지 않고, 재시작 결과·감지한 문구와 대상 조회 개수 문제를 `logger -t mailcow-netfilter-watchdog`로 기록합니다.

```bash
# 수동 감시·필요 시 재시작
sudo /usr/local/sbin/mailcow-netfilter-watchdog
# 읽기 전용 검사: 오류 또는 대상 확인 불가이면 비 0 종료
sudo /usr/local/sbin/mailcow-netfilter-watchdog --check
sudo journalctl -t mailcow-netfilter-watchdog
```

설치·업데이트를 반복해도 cron을 중복 생성하지 않습니다. cron 내용이 스택 형식과 다르면 보존하고 경고합니다. 기존 임시 감시의 `/etc/cron.d/netfilter-watchdog`와 `/root/scripts/netfilter-watchdog.sh`는 알려진 원문의 SHA-256과 정확히 일치할 때만 `/root/backups/mailcow-netfilter-watchdog/`(권한 0700)에 원래 경로의 `/`를 `_`로 바꾼 이름과 `.bak.<날짜시각>`을 붙여 백업 후 제거합니다. cron이 백업을 실행하지 않도록 백업은 `/etc/cron.d` 밖에 저장합니다. 수정본은 보존·경고하므로 중복 감시가 남았는지 직접 확인하세요.

감시를 끄려면 `sudo rm /etc/cron.d/mailcow-netfilter-watchdog`를 실행합니다. 완전히 제거하려면 이어서 `sudo rm /usr/local/sbin/mailcow-netfilter-watchdog`를 실행합니다. setup·update를 다시 실행하면 재설치됩니다. 롤백은 cron을 먼저 끈 뒤 스택을 적용 전 HEAD로 되돌립니다. 임시 감시 백업은 조사·복구용으로 보존합니다.

### 메일 감시의 보관기 관측 한계

메일 감시는 최초 시작 및 실제로 관측한 보관기 성공 시각의 null·역행에서 5분/1시간 준비 시간을 다시 적용합니다. 그 사이에 보관기가 재시작되어 null 구간을 놓친 경우는 성공 시각 1필드로 판별할 수 없어 수치가 실제보다 적게 집계되고 이상 알림이 늦거나 빠질 수 있습니다. 없는 발송량을 만들어 거짓 이상 알림을 발생시키는 방식은 아닙니다.

### 메일 감시와 외부 반송 수신자 억제

감시는 5분마다 SMTP 발송 **접수 시도 메시지**를 집계합니다. 수신자가 많은 BCC도 메시지 1통이며, `status=sent` 배달 줄이나 재시도를 발송량에 더하지 않습니다. 계정·전체 발송은 5분과 1시간 창을 동시에 판정하고, 큐는 mailcow `mailq/all`의 고유 queue id 수입니다. 릴레이 수신은 허용 목록에 속하는 실제 IP별 메시지 수이고 거부는 RCPT/SMTP 거절 사건 수입니다. 같은 이상은 기본 60분 동안 반복 알림을 억제하며, 확인된 이상이 해소되면 수신처별로 한 번 알립니다. 송신 주소는 `postmaster@DOMAIN`이며 기존 쿼터 알림과 독립적입니다.

초기에는 감시와 자동 억제가 모두 꺼져 있습니다. 처음 관측하거나 보관기 성공 시각의 null·역행을 관측하면 5분/1시간 창을 각각 준비합니다. 부분 조회·자료 손실·수집 실패를 0건이나 해소로 바꾸지 않습니다. 마지막 성공 수집 시각은 연속 수집의 증명이 아니므로, 관측 사이에 보관기 재시작을 놓치면 집계가 적어지고 알림이 늦거나 빠질 수 있습니다. 무사건 구간에서도 성공 관측이 창 끝에 도달하고 관련 공백이 없을 때만 정상 0으로 판정합니다.
감시는 새로 완료된 5분 칸만 읽고 최근 12칸을 상태에 저장해 5분·15분·1시간 값을 합산합니다. 처음 관측할 때는 백필하지 않으며, 재시작 뒤 밀린 칸은 최근 60분 안에서 오래된 순서로 읽어 칸마다 저장합니다. 보관기 성공 시각이 현재 창 끝에 도달하지 않으면 이전 정상값으로 판정하지 않습니다. 최근 QID 중복 키는 최대 50,000건, 감시 상태 파일은 최대 16MiB이며 상한 초과는 `COLLECTION_STATE_LIMIT`(확인 불가)입니다. 첫 등장이 창 밖으로 밀려난 뒤에도 최근에 같은 QID 키가 관측되었다면 다시 세지 않으므로, 이 경우에는 1시간 로그를 매번 다시 읽는 방식보다 1건 적을 수 있습니다.

반송은 출력 로그의 `status=bounced`와 별도 `dsn=5.x.x`를 수신자별로 수집합니다. 자동 일시 억제는 **5.1.1(주소 없음), 5.1.10(null MX로 메일을 받지 않는 도메인)** 두 코드에만 적용하며 기본 1시간입니다. 5.1.6·용량·정책 오류는 자동 대상이 아닙니다. 기간은 새 반송 사건 시각부터 계산하고 재수집으로 늘리지 않습니다. 반송 수집은 5분마다 실행하며 끝 시각은 현재 시각과 보관기 Postfix 마지막 성공 수집 시각 중 이른 값입니다(5분 경계로 내리지 않음). 보관기 성공 시각이 반송 사건을 지난 첫 정상 주기에 수집하며, 다음 주기는 5분 겹침과 중복 제거를 적용합니다. 시작·끝 시각이 있는 보관 로그 빈 구간과 겹쳐도 읽을 수 있는 반송은 처리하고 완료 시각을 진전시킵니다. 겹친 빈 구간은 시작·끝·사유가 같은 기록을 중복 없이 최근 최대 20개 보관하며, 반송 목록 API의 `collection.gaps`·`gapCount`·`lastGapAt`과 반송 탭 경고로 알립니다. 빈 구간 사이의 반송은 빠졌을 수 있습니다. 시작 또는 끝이 없는 열린 빈 구간은 `ARCHIVE_GAP`으로 중단하고, 그 밖의 로그 손실·시각 범위·자료 변경 오류도 완료 시각을 진전시키지 않습니다. 성공 시각 null·확인 불가 또는 완료 시각보다 역행한 경우 완료 시각을 진전시키지 않습니다. 최초 수집 끝 직전 5분부터 시작하며 과거 자료를 일괄 재생하지 않습니다. 해제하면 현재 수동·자동 억제를 풀지만 이후 새 반송이 생기면 다시 자동 억제될 수 있습니다. 활성 억제 항목은 해제한 뒤 삭제합니다.

수동 억제는 RCPT별 `550 5.7.1`, 자동 억제는 재시도 가능한 `450 4.7.1`을 반환합니다. 수동이 우선하며 자동 설정을 꺼도 수동 억제는 유지됩니다. localpart의 대소문자·plus 주소를 합치지 않고 정확한 주소에만 적용합니다. 지원하지 않는 SMTPUTF8/따옴표 주소는 자동 억제하지 않습니다. 내부·alias 도메인 전체와 localhost는 제외하며 내부 도메인 캐시는 5분마다 갱신합니다. 실패·만료·자료 미준비 시에는 `DUNNO`로 다른 Postfix 규칙을 계속 평가합니다. 이미 큐에 들어간 메일과 내부 주소를 통한 외부 forwarding은 이 RCPT 억제의 대상이 아닙니다. 일부 SMTP 클라이언트는 한 수신자 거부에도 전송을 취소할 수 있고, 기존 SMTP 오류 한도를 넘으면 연결이 종료될 수 있으므로 모든 BCC의 부분 배달을 보장하지는 않습니다. 기존 오류 보안 한도는 변경하지 않습니다.

설치 시 별도 활성 플래그 없이 **admin 활성·보관기 활성·mailcow 서버 API 키**가 모두 있을 때만 내부 포트 10040을 연결합니다. Compose에 선언된 Postfix/admin의 공통 네트워크 IPv4와 실행 중인 컨테이너의 주소·listener env를 대조하여 `BOUNCE_POLICY_BIND`·`BOUNCE_POLICY_PEER`를 생성·검증합니다. 주소 선언 누락·불일치는 추측하지 않고 기존 hook을 제거한 뒤 설치/update를 실패로 중단합니다. 조건이 빠지면 bind/peer를 비우고 기존 hook을 revert하며, 이 revert가 실패하면 설치/update를 실패로 중단합니다. 보관기를 먼저 준비하고 admin이 기동한 다음 정책을 apply하며, 정상 apply 실패는 설치/update를 중단합니다. 포트는 공인/NPM에 게시하지 않고 실제 Postfix peer만 허용합니다.

`verify.sh`는 관리 API 무인증 403, 저장 권한, 보관기 성공 수집 필드, owned block/live restriction/실제 peer와 DUNNO 응답을 검사합니다. 성공 시각 null은 warm-up으로 표시하고, 입력 필드 자체가 없는 구형 보관기는 실패로 표시합니다. 실제 25/465/587/588/재주입 포트의 restriction override가 있으면 자동으로 덮어쓰지 않고 설치를 중단하여 포트별 검토가 필요합니다. Postfix 이미지의 Bash/TCP probe와 실제 다중 RCPT 배달은 격리 VM 수용 시험에서 확인해야 합니다.

설정·수집·알림·반송 상태는 admin 볼륨의 `/data/mail-monitor`에 보관합니다(디렉터리 0700, 파일 0600). 백업 시 볼륨과 Postfix 설정·적용 스크립트의 비공개 `.bak-bounce-policy-*` 백업을 함께 보존합니다. 반송 보관은 기본 최근 30일/10,000주소/16MiB이며 활성 수동 억제는 나이 때문에 지우지 않습니다. 용량 초과는 완료 시각 진전을 중단하고 오류로 표시합니다. 원본 로그·본문·제목은 이 상태 파일에 저장하지 않습니다.

롤백은 새 스크립트가 남아 있을 때 `MAILCOW_DIR=... WEBMAIL_DIR=... bash scripts/apply-postfix-bounce-policy.sh --revert -y`를 먼저 실행하여 owned block과 live recipient chain을 복구·reload한 뒤 이전 admin 이미지로 돌아갑니다. 관리 데이터는 삭제하지 않습니다. 적용·제거 실패 시 원래 파일과 live 값을 함께 복구하며, 복구 reload까지 실패했다는 경고가 나오면 보존된 백업으로 수동 복구하고 정상 SMTP·기존 relay 거부를 확인해야 합니다. 런타임 주소 추가·해제·만료에는 Postfix reload/restart/postmap이 없습니다.
61f91a6로 되돌릴 때에는 **이전 이미지로 바꾸기 전에**, 새 admin을 정지한 같은 구간 안에서 `state.json`의 새 `collection` 필드와 `bounces.json`의 `collection.gaps` 필드만 제거해야 합니다. 구버전은 이 필드와 4MiB 초과 상태를 거부합니다. 아래는 root 셸에서 실행하는 예이며 `ROLLBACK_IMAGE`는 실제 보관한 **61f91a6 이미지 태그**로 지정합니다. 현재 Compose·소스·local 이미지 태그는 아직 새 버전인 상태여야 합니다. `settings.json`은 건드리지 않으며, 두 상태 파일의 incident/outbox/notifications·반송 이력·발송 억제 시각을 그대로 보존합니다. 반송의 빈 구간 기록을 모르는 이전 버전(297e15c 포함)도 `collection.gaps`를 거부하므로 이 필드 제거가 필요합니다.

```bash
WEBMAIL_DIR=/home/webmail
ROLLBACK_IMAGE=mailstack-webmail:before-7e2c269
STATE_VOLUME=$(docker inspect webmail-admin --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}')
[ -n "$STATE_VOLUME" ] || { echo '중단: /data named volume을 확인하세요.'; exit 1; }
ROLLBACK_BACKUP=$(mktemp -d /root/mail-monitor-rollback.XXXXXX)
chmod 700 "$ROLLBACK_BACKUP"
docker image inspect "$ROLLBACK_IMAGE" >/dev/null || exit 1
docker compose --project-directory "$WEBMAIL_DIR" --profile admin stop webmail-admin || exit 1
if ! docker run --rm -i --network none --user 0 --entrypoint node \
  --mount "type=volume,src=$STATE_VOLUME,dst=/rollback-data" \
  --mount "type=bind,src=$ROLLBACK_BACKUP,dst=/rollback-backup" \
  "$ROLLBACK_IMAGE" --input-type=module <<'NODE'
import * as fs from 'node:fs/promises';
let schema={};
try{schema=await import('/app/server/admin/mail-monitor-state.js');}
catch{console.error('구 검증 함수 사용 불가: 제거한 키 부재·직렬화 크기만 검사');}
const staged=[];
for(const [name,max,valid] of [['state',4*1024*1024,schema.validMonitorState],['bounces',16*1024*1024,schema.validBounces]]){
  const file='/rollback-data/mail-monitor/'+name+'.json';
  const stat=await fs.lstat(file);
  if(!stat.isFile()||stat.isSymbolicLink())throw new Error('중단: '+name+'.json 일반 파일 필요');
  const raw=await fs.readFile(file);
  await fs.writeFile('/rollback-backup/'+name+'-new.json',raw,{mode:0o600,flag:'wx'});
  const value=JSON.parse(raw);
  if(name==='state')delete value.collection;
  else if(value.collection)delete value.collection.gaps;
  const body=Buffer.from(JSON.stringify(value)+'\n');
  if((name==='state'?Object.hasOwn(value,'collection'):Object.hasOwn(value.collection??{},'gaps'))||body.length>max)
    throw new Error('롤백 중단: '+name+' 호환 필드 제거 또는 구버전 크기 상한 확인 필요');
  if(typeof valid==='function'){
    if(!valid(value))throw new Error('롤백 중단: '+name+' 구 상태 스키마 검사 실패');
  }else console.error(name+' 구 검증 함수 없음: 키 부재·크기만 검사, 전체 스키마 검증 미실행');
  const tmp=file+'.rollback-'+process.pid;
  const handle=await fs.open(tmp,'wx',0o600);
  try{await handle.chown(stat.uid,stat.gid);await handle.writeFile(body);await handle.sync();}
  finally{await handle.close();}
  staged.push({file,tmp});
}
for(const {file,tmp} of staged)await fs.rename(tmp,file);
const dir=await fs.open('/rollback-data/mail-monitor','r');
try{await dir.sync();}finally{await dir.close();}
console.log('두 호환 상태 각각 원자 저장 완료: 원본 별도 보존, 권한 0600·소유자 유지');
NODE
then
  echo '롤백 중단: 상태 삭제·과거 상태 덮어쓰기 금지. 새 버전을 유지합니다.'
  docker compose --project-directory "$WEBMAIL_DIR" --profile admin up -d --no-build webmail-admin
  exit 1
fi
```

구 검증 함수를 사용할 수 없으면 위 명령은 state의 `collection`·bounces의 `collection.gaps` 키 부재와 직렬화 크기(각 4MiB·16MiB)만 검사하며 전체 스키마 검증을 대신했다고 보지 않습니다. 두 파일을 모두 백업·검사한 뒤 같은 관리 앱 정지 구간 안에서 각각 원자 저장합니다. collection 제거 뒤에도 4MiB를 넘으면 **원본을 삭제하거나 과거 상태로 덮어쓰지 말고 롤백을 중단하여 새 버전을 유지**합니다. 실패 후 원본 복원이 필요하면 admin 정지 상태에서 `$ROLLBACK_BACKUP/state-new.json`과 `$ROLLBACK_BACKUP/bounces-new.json`을 각각 같은 소유자·0600으로 원자 복원합니다. 이 호환화는 감시 증분 칸/중복 키와 반송 빈 구간 기록만 버리며, 새 버전으로 재업그레이드하면 warm-up부터 시작합니다. 성공한 경우에만 앞서 설명한 새 정책 스크립트의 `--revert -y`와 원래 restriction/callback 제거 확인을 수행하고 이전 소스·환경·이미지로 복귀합니다. 복귀 후 관리 인증을 거친 `/api/admin/monitor/status`·`/api/admin/monitor/notifications`의 200과 실제 감시 tick 완료를 확인합니다. 호환화 실패 시에는 정책 revert 및 이전 이미지 교체를 진행하지 않습니다.
이전 이미지·소스·환경으로 복귀한 뒤 verify 전에 `MAILCOW_DIR=/home/mailcow-dockerized WEBMAIL_ENV_FILE=/home/rocky/mailcow-npmplus-stack/.env bash /home/rocky/mailcow-npmplus-stack/scripts/apply-webmail-dbuser.sh`로 구버전의 정확한 DB 권한 집합을 복원합니다(표·자료는 삭제하지 않음).
61f91a6 이상의 감시 포함 버전으로 되돌릴 때는 새 정책 `--revert` → 이전 이미지·소스·환경·DB 권한 복원 → 그 버전의 `apply-postfix-bounce-policy.sh` 실행(apply) → 해당 버전 verify·SMTP 정상 배달 확인 순서로 진행합니다. 감시가 없는 버전으로 되돌릴 때는 정책 revert만 수행합니다.

### Force SSL과 HTTP-01 갱신

Force SSL을 켜도 정규화된 URI가 `/.well-known/acme-challenge/` 아래의
한 단계 토큰(`[A-Za-z0-9_-]+`)이면 80에서 NPMplus의 certbot webroot
(`/data/tls/certbot/acme-challenge`)로 직접 응답합니다. 예외 조건은 다음과 같습니다.

```nginx
if ($uri ~ "^/\.well-known/acme-challenge/[A-Za-z0-9_-]+$") { break; }
```

없는 토큰은 404, 유효한 토큰은 200이며 HTTPS로 전환하지 않습니다.
원본 `$request_uri`의 접두사가 아니라 location 선택에 쓰는 `$uri`를 검사합니다.
경로 정규화 후 일반 앱 경로가 되거나 토큰이 여러 단계/빈 값/끝 슬래시를 포함하면
301을 유지합니다. 정상 토큰의 query string은 `$uri`에 포함되지 않습니다.
일반 HTTP 경로의 301, 기존 443 방화벽 정책, 앱 인증/ACL은 유지합니다.
Advanced Config에 같은 location을 추가하지 마세요.

아래는 정규화된 URI와 정규식에 대한 **정적 판정**이며 실 nginx HTTP 실측이 아닙니다.
토큰 `token_1-2`가 존재한다고 가정합니다. upstream 0은 기대값이며 VM 로그로 확인해야 합니다.

| 요청 경계 | 정규화된 URI | 기대 HTTP | 기대 처리 |
|---|---|---|---|
| `/.well-known/acme-challenge/token_1-2` | 동일 | 200 | challenge 파일만, upstream 0 |
| `/.well-known/acme-challenge/missing-token` | 동일 | 404 | 파일 없음, upstream 0 |
| `/.well-known/acme-challenge/../../admin` | `/admin` | 301 | 앱 경로 우회 차단, upstream 0 |
| `/.well-known/acme-challenge/%2e%2e/%2e%2e/admin` | `/admin` | 301 | 앱 경로 우회 차단, upstream 0 |
| `//.well-known/acme-challenge/token_1-2` | `/.well-known/acme-challenge/token_1-2` | 200/없는 토큰 404 | 정상 토큰 별칭 — challenge 파일만 응답, upstream 0 |
| `/.well-known%2Facme-challenge/token_1-2` | `/.well-known/acme-challenge/token_1-2` | 200/없는 토큰 404 | 정상 토큰 별칭 — challenge 파일만 응답, upstream 0 |
| `/.well-known/acme-challenge/token%2Fadmin` | `/.well-known/acme-challenge/token/admin` | 301 | 추가 경로 단계 차단, upstream 0 |
| `/.well-known/acme-challenge/token_1-2/` | 동일 | 301 | 끝 슬래시 차단, upstream 0 |
| `/.well-known/acme-challenge/token_1-2?check=1` | `/.well-known/acme-challenge/token_1-2` | 200 | challenge 파일만, upstream 0 |
| `/.well-known/acme-challenge/` | 동일 | 301 | 빈 토큰 차단, upstream 0 |

기본 `merge_slashes on`에서 정상 토큰이 되는 별칭을 거절하려고 `$request_uri` 조건을
추가하지 않습니다. VM에서는 표의 모든 변형을 `curl --path-as-is`로 전송하고,
실 HTTP 상태와 앱 upstream 접근 로그가 각각 0건인지 확인해야 합니다.

setup/update는 `npmplus/templates/_common.conf`를 runtime의 `templates/`에
배치하고, 관리되는 `docker-compose.override.yml`에서 읽기 전용으로 마운트합니다.
기본 compose의 사용자 설정을 통째로 복사하지 않습니다. 이미지 digest와
**마운트 없는 이미지 원본**의 SHA256이 승인 값과 다르면 적용 전에 중단합니다.
이미지 업그레이드 때 새 원본을 검토하고 템플릿·허용 digest·원본 SHA256을 함께
갱신해야 합니다. 경고를 무시하거나 직접 compose up으로 검증을 우회하지 마세요.
기존 override가 관리 파일이 아니거나 같은 target에 다른 mount가 있으면 중단합니다.
SELinux에서 bind 읽기가 거부되면 중단하고 정책을 확인하세요. permissive로 바꾸지 않습니다.

템플릿 내용 변경만으로 NPMplus가 기존 호스트를 재생성하지는 않습니다.
최초 적용/변경 때 활성 proxy·redirection·dead host를 기존 cookie API로 하나씩
동일 값 재저장합니다. **적용 중 NPM 설정을 동시에 편집하지 마세요.**
호스트마다 GET 전체를 0700 백업 디렉터리의 0600 파일로 저장하고,
PUT 뒤 GET에서 최상위 `modified_on` 외 모든 필드가 같은지 확인합니다.
ACL·locations·meta 차이나 nginx 검사 실패가 있으면 그 호스트를 복원하고 중단합니다.
복원 자체가 실패하면 수동 복구가 필요하다고 보고합니다. 로그에는 자격/호스트
설정 본문을 남기지 않으며, 백업을 공개 저장소나 외부 시스템으로 옮기지 않습니다.

전체 성공 후 runtime의 `.acme80-state.json`을 기록합니다. 같은 템플릿/이미지의
재실행은 GET과 conf 검사만 하며 PUT이나 추가 컨테이너 교체를 하지 않습니다.
승인된 이미지의 원본 템플릿이 같고 state의 이미지 digest만 바뀐 경우에도 먼저
GET/conf 검증을 수행합니다. 통과하면 PUT 없이 state의 digest만 갱신하며,
실패하면 기존 동일 값 재저장·복구 경로를 사용합니다.
파일 변경 때는 기존 archive drain/WAF compose 경로로 NPMplus를 재생성하므로
짧은 웹 중단이 있습니다. 기존 update의 마지막 DNS 캐시 재시작은 별개입니다.
`REGENERATE_ALL=true`나 env 해시 파일 삭제는 custom conf까지 지울 수 있어 사용하지
않습니다. 기존 설치에서 env+TV 해시가 다르면 전체 재생성을 유발할 수 있으므로
이 작업은 중단하고 운영자가 원인을 확인해야 합니다.

stream·default·disabled host는 재저장 대상이 아닙니다. default host의 별도 HTTPS
전환은 바뀌지 않으므로 미등록 Host의 HTTP-01 지원을 보장하지 않습니다.
mailcow의 acme 컨테이너는 기존처럼 비활성 상태이고, NPM 인증서 공유/갱신 후
재적용 경로를 그대로 씁니다. 이 경로를 mailcow ACME로 프록시하지 않습니다.

적용 후 시험 환경에서 443을 외부에 차단한 채 다음을 확인하세요.
`HOST`, `SERVER_IP`, `CERT_ID`는 비공개 실행 환경에서 지정합니다.

```bash
curl --noproxy '*' --max-time 10 --resolve "$HOST:80:$SERVER_IP" -sS -D - -o /dev/null \
  "http://$HOST/.well-known/acme-challenge/missing-token"
# 404, Location/WWW-Authenticate 없음. 시험 토큰은 200과 정확한 본문 확인 후 삭제.
curl --noproxy '*' --max-time 10 --resolve "$HOST:80:$SERVER_IP" -sS -D - -o /dev/null \
  "http://$HOST/ordinary-path?check=1"
# 301, Location은 같은 경로/query의 https URL.
docker exec npmplus certbot --config /etc/certbot.ini renew \
  --cert-name "npm-$CERT_ID" --dry-run --no-random-sleep-on-renew
```

모든 대상 HTTP-01 lineage에서 dry-run exit 0이어야 합니다. 차단된 외부 위치에서
443 연결 실패도 함께 확인하고, 시험 때문에 443을 임시 개방하지 마세요.
GET/HEAD·query·X-Forwarded-Proto와 `curl --path-as-is`의 정규화/인코딩 경계도
검증해야 합니다. NPM의 Renew API는 먼저 인증서 revoke를 시도하므로 dry-run
대용으로 쓰지 마세요. 같은 조건의 실제 발급 및 롤백 시험 전 운영 검증 완료로
처리하지 않습니다.

실패 시 출력한 `/root/npmplus-acme80-backup-<timestamp>-<unique>/`를 보존하세요.
실패 호스트 복원 확인 여부를 검토한 뒤, 기존 스택 환경과 WAF/archive helper를
로드한 관리 셸에서 다음 함수를 사용합니다(`BACKUP_DIR`은 해당 백업 경로).

```bash
# setup/update와 같은 환경 및 WAF key 선택을 사용한 관리 셸에서 실행.
# WEBMAIL_STACK_ENV, webmail_options/webmail_load_config, waf_options와
# WAF_BOUNCER_KEY_RESOLVED를 기존 관리 절차대로 준비해야 합니다.
source scripts/lib/webmail-env.sh
source scripts/lib/waf.sh
npmplus_acme_rollback "${NPMPLUS_DIR:-/home/npmplus}" "$BACKUP_DIR"
```

롤백은 파일이 적용 직후 기록한 해시와 같은지 확인하여 다른 운영자 변경을
덮지 않습니다. 이전 override·템플릿·state를 복원하고 archive 경유로 NPMplus를
재생성한 뒤, 처리했던 호스트만 백업 값으로 순차 복원·GET 비교·nginx 검사합니다.
API로 복원이 안 되면 DB를 직접 편집하지 말고 백업과 실패 type/ID로 수동 복구를
진행하세요. 일반 301/HTTPS·ACL과 stream/default hash도 전후 비교합니다.
최초 도입을 롤백하면 challenge의 원래 301 문제도 돌아옵니다.

## 웹메일 OTP 저장·키 준비

OTP는 별도 `mailstack_webmail.otp_accounts`/`otp_policy` 표에 저장합니다.
메일 프로그램의 POP3·IMAP·SMTP 설정이나 mailcow 자체 TFA 표는 변경하지 않습니다.
이 절의 저장·키 준비만으로 웹메일의 OTP 로그인 화면이 활성화되지는 않습니다.

setup/update는 스키마 준비 후 `WEBMAIL_OTP_KEY`(32byte hex)와
`WEBMAIL_OTP_KEY_VERSION=1`을 스택 `.env`에 생성하고 보존합니다.
스택 `.env`, 공개 `webmail.env`, 관리 `webmail-admin.env`는 0600이어야 합니다.
같은 키/버전을 두 앱에 전달하며 기존 DB·doveadm 인증키를 재사용하지 않습니다.
키가 잘못됐거나 버전이 없으면 중단합니다. 등록된 OTP 행이 하나라도 있는데
키가 비었으면 **새 키를 만들지 않고 setup/update를 중단**합니다.
원래 키를 복구해야 하며 DB 조회 실패를 빈 등록 목록으로 간주하지 않습니다.
정상 설치/업데이트 경로에서 키가 누락된 앱을 기동하지 않도록 준비합니다.

등록 시드는 AES-256-GCM 암호문, 12byte nonce, 16byte tag, 키 버전으로 저장합니다.
이메일과 계정 세대를 AAD에 묶습니다. 계정 세대 `version`은 매 등록·해제·초기화 때
교체되는 128bit 난수이며 암호화키 식별 숫자 `key_version`과 다릅니다.
로그인 코드의 마지막 성공 time step은 같은 transaction의 조건부 갱신으로 소비합니다.
QR은 서버의 `qrcode` 1.5.4(MIT)로 로컬 SVG를 생성하며 외부 QR 서비스에 시드를 보내지 않습니다.

### 마이그레이션과 백업

`apply-webmail-notices-db.sh apply`는 기존 자료를 보존하면서 두 표와 기본 OFF 정책을
추가합니다. 반복 실행은 기존 정책·등록·세대를 덮어쓰지 않습니다. 이어서 키를 준비하고
`apply-webmail-dbuser.sh apply`로 웹메일·관리 계정의 컬럼별 최소 권한을 적용한 뒤
정상 setup/update 경로로 env와 앱을 재생성합니다. 각 스크립트의 `--check`는 읽기 전용입니다.
키 상태는 설정을 읽은 관리 셸에서 `webmail_ensure_otp_key --check`로 확인하며 값을 출력하지 않습니다.

변경 전 이미지·소스·env와 OTP 두 표의 dump를 저장소 밖 0700 디렉터리에 백업합니다.
DB dump와 같은 버전의 스택 키/env를 **함께** 보관해야 합니다. dump/env 파일은 0600으로
하고 백업 중 공개·관리 앱의 OTP 변경을 멈춰 snapshot이 섞이지 않게 합니다.
키 없이 암호문만 보관한 백업은 복구 가능한 OTP 백업이 아닙니다.
키·QR·수동 입력 시드·인증 코드는 로그, 명령 인자, git 또는 공개 캡처에 넣지 않습니다.

### 롤백과 장애

롤백은 앱을 먼저 멈추고 이전 소스·이미지·렌더 env와 이전 grants를 복원합니다.
OTP 두 표·정책·암호문·스택의 새 키/버전은 삭제하지 않습니다. 구버전 grants 스크립트로
추가 권한을 회수해도 표의 자료는 남겨 둡니다. 스택 env 복원 시 OTP 키 두 항목은 보존합니다.
이전 앱이 OTP를 지원하지 않으면 공개 웹메일은 정지/유지보수 상태를 유지합니다.
OTP 지원 앱으로 다시 배포하거나 보호 해제의 명시 승인을 받기 전에는 구버전 공개 앱을 열지 않습니다.

재업그레이드 전에 롤백으로 정지한 관리 앱을 먼저 시작하고 healthy 상태를 확인합니다.
update의 Compose dry-run도 `--wait`를 사용하므로 관리 앱이 정지된 채로 있으면
`container webmail-admin exited (0)`으로 중단될 수 있습니다. `docker start`는 기존
컨테이너의 이미지·환경으로 시작하므로, 먼저 롤백 대상 이미지·렌더 env가 해당 컨테이너에
반영됐는지 확인합니다. 공개 웹메일은 위의 정지/유지보수 상태를 유지합니다.
스택 저장소 루트의 호스트 셸에서 실행합니다.

```bash
sudo docker start webmail-admin
sudo docker inspect --format '{{.State.Health.Status}}' webmail-admin
```

출력이 `healthy`인지 확인합니다. `starting`이면 기동 완료 후 inspect 명령을 다시 실행하고,
`healthy` 이외 상태에서는 재업그레이드를 진행하지 않습니다. 확인 뒤 정상 업데이트 경로로
OTP 지원 버전을 다시 적용합니다.

```bash
sudo bash scripts/update.sh --skip-mailcow-update
```

재적용 시 같은 키로 남아 있는 등록을 복원하고 정책을 자동 OFF로 바꾸지 않습니다.

키가 사라졌으면 먼저 백업의 원래 키를 복원합니다. 복원이 불가능하면 관리자 승인 하에
maintenance 상태에서 전체 등록을 초기화하고 계정 세대를 교체한 뒤 새 키로 재등록해야 합니다.
이 때도 전체 강제 정책은 유지하며 암호만 로그인으로 자동 fallback하지 않습니다.

OTP 인증 연결 후 DB·키 복호화 장애로 503이 나는 동안에는 보호된 메일 API도 막힙니다.
웹메일은 이미 주소록·공지·공용 템플릿에 같은 mailcow MariaDB를 사용하므로 새 DB 서비스를
추가하는 것은 아닙니다. 다만 OTP 상태는 매 요청 읽으므로 기존 주소록 캐시와 달리
DB 장애의 즉시 차단 범위가 모든 보호 API로 넓어집니다. `/healthz`만으로 인증 준비를
판정하지 말고 스키마·권한·키 check와 합성 로그인/API 확인을 함께 수행합니다.

웹메일 설정의 **2단계 인증**에서 인증 앱을 등록하고 6자리 코드로 확인합니다. 설정에서 끌 때에도 현재 코드가 필요합니다. 관리 설정에서 **전체 강제**를 켜면 미등록 사용자는 다음 웹메일 요청/로그인에서 등록을 마쳐야 합니다. 강제를 해제해도 이미 등록한 사용자의 2단계 인증은 유지됩니다. 인증 앱을 사용할 수 없으면 관리자가 계정 상세에서 초기화합니다. 관리 사람 로그인과 full API 키는 정책 변경·초기화를 할 수 있고 read 키는 조회만 가능합니다. 변경 기록에는 관리자 또는 API 키 이름이 남습니다.

사용자 정의 관리 화면/API에서 계정을 삭제하거나 주소를 바꾼 뒤에는 이전 주소의 OTP 등록을 정리합니다. 새 주소로 인증 앱 등록을 이관하지 않습니다. OTP 정리만 실패하면 이미 수행한 삭제/주소 변경은 유지되고 결과는 `partial`, 실패 단계는 `otp`로 표시됩니다. 관리 OTP 상태 API로 이전 주소를 조회한 뒤 `POST /api/admin/otp/accounts/:addr/reset`에 현재 `version`과 `confirm:true`를 보내 재시도합니다. 현재 메일함이 없으면 남은 OTP 행을 정리하고, 같은 주소의 메일함이 다시 생겼으면 그 계정의 OTP를 초기화합니다. 대상 계정의 존재를 먼저 확인하세요. mailcow 기본 화면/API에서 직접 삭제·주소 변경한 경우와 별칭 전환은 이 자동 정리 범위에 없으므로 주소 재사용 전에 관리 OTP 초기화로 남은 등록을 정리해야 합니다.

### 관리 화면 릴레이 IP의 파일 방식 전환

setup/update는 새 관리 앱이 healthy가 된 뒤 기존 릴레이 설정을 전용 파일로 한 번 전환합니다.
이 최초 전환에는 Postfix 재시작과 Rspamd 재생성으로 짧은 SMTP 중단이 있습니다. 원본 설정은
`data/conf/postfix/.relay-file-mode-backup.*`에 권한/ACL과 함께 보관합니다. 전환 전에는 목록만
읽을 수 있고 변경 요청은 `409 RELAY_CONVERSION_PENDING`으로 막습니다.

전환 뒤 Postfix의 `extra.cf` 관리 블록은 `/opt/postfix/conf/mailstack-relay/mynetworks` 패턴
파일을 참조하고, Rspamd `local_addrs`는 `/etc/rspamd/mailstack-relay/local_addrs.map`을
참조합니다. Rspamd에는 전용 폴더를 `/etc/rspamd/mailstack-relay:ro,z`로 붙여 custom의 재귀 권한 변경을 피하며, 관리 앱은 같은 호스트 폴더를 RW,z로 사용합니다. 이후 추가·삭제·새 기록 되돌리기는 파일을 원자 교체하고 Postfix만 reload합니다.
Rspamd는 map을 자동 갱신하며 반영·복원은 최대 1분 걸릴 수 있습니다. 기존 연결에는 이전
정책이 남을 수 있으므로 삭제 검증은 새 SMTP 연결에서 인증 없는 외부 릴레이 거부로 확인합니다.
`mailcow_networks.map`은 mailcow 시작 시 재생성되므로 이 기능에서 수정하지 않습니다.

앱의 성공 확인은 파일 내용 대조, reload 명령 exit 0, 두 컨테이너 running입니다. Rspamd 메모리
반영 증명은 아닙니다. `postconf -h mynetworks`는 파일 참조를 확인하며 IP 확장 결과를 보여주지
않습니다. 배포 검증에서는 컨테이너 StartedAt 불변, 실제 SMTP 허용/거부 및 Rspamd local 판정을
별도로 확인해야 합니다. 파일 쓰기 권한은 두 전용 하위폴더에만 주고 legacy 설정 폴더는 RO입니다.

`postfix/mailstack-relay/conversion.json`이 있으면 전환을 반복하지 않습니다. marker와 map 또는
참조가 다르면 자동으로 덮어쓰지 않고 실패하므로 운영 담당자가 확인해야 합니다. 전환 실패 시
원본 설정과 신규 파일 존재 상태를 복원하고 두 서비스를 재시작하며 setup/update는 실패합니다.
일반 IP 변경 실패 시에는 백업 map 복원과 Postfix reload만 시도하고 감사 기록에 partial 및
restored 결과를 남깁니다. 자동 restart 대체 경로는 없습니다.

전환 전 방식의 변경 기록은 보존하지만 되돌릴 수 없습니다(`409 NOT_REVERTIBLE`). 새 기록만
현재 hash를 대조하여 되돌립니다. 전체 레이아웃을 원복할 때는 유지보수 시간에
`MAILCOW_DIR=<mailcow 경로> WEBMAIL_DIR=<관리 앱 경로> bash scripts/apply-relay-file-mode.sh --revert -y`
를 사용합니다. 이 절차는 최초 백업의 과거 IP가 아니라 **현재 map의 IP**를 인라인 설정으로
옮기고 두 서비스를 재시작합니다. 그 뒤 이전 앱의 이미지/env/mount로 되돌리세요. 감사 기록과
백업은 삭제하지 않습니다. `--check`는 전환 완료와 참조·파일 일관성을 읽기만 검사합니다.

### 계정별 사내 IP에서만 IMAP·POP3·SMTP 허용

계정 수정의 **사내 IP에서만 IMAP·POP3·SMTP 허용**은 기본 꺼짐입니다.
켜면 기존 **웹메일 로그인 예외 IP** 목록을 사내 허용 목록으로 재사용합니다. 별도 IP 목록을
만들지 않으며 IPv4·IPv6 주소와 CIDR을 지원합니다. 이 공통 목록을 바꾸면 켜진 모든 계정에
다음 인증부터 적용됩니다. 체크를 켠 채 목록이 비어 있으면 외부 프로토콜 인증은 모두 거부되고
관리 화면에 빈 목록 경고가 표시됩니다. 경고 상태로 저장할 수 있습니다.

기존 IMAP·POP3·SMTP 켜기/끄기와 별개인 추가 조건입니다. 이 옵션을 켜거나 업데이트해도
꺼진 프로토콜을 자동으로 켜지 않습니다. 프로토콜 자체가 꺼져 있으면 사내 IP에서도 사용할 수
없습니다. 계정 상세에서 현재 제한 여부를 확인할 수 있고, 변경은 기존 계정 수정과 동일한
관리 사람 로그인·full API 키 권한을 요구합니다. read 키는 수정할 수 없습니다. 변경·되돌리기는
기존 변경 기록에 남습니다. API 필드는 `protocolInternalOnly`이며 생략한 PATCH는 이 값을
바꾸지 않습니다. 다른 관리자가 변경한 etag로 저장하면 409이므로 새 상태를 읽어 확인하세요.

IMAP·POP3·SMTP **인증 시도**에 적용하며 SMTP AUTH 단계에서 판정합니다. 인증 뒤 RCPT에서만
거부하는 방식이 아닙니다. 기본 암호와 앱 암호 모두 대상이며, 외부 master 로그인도 대상 계정의
설정을 따릅니다. 이미 인증한 연결을 강제로 끊거나 공유 ACL을 바꾸지는 않습니다.
웹메일·SOGo의 내부 IMAP 경로는 검증된 두 컨테이너의 정확한 실제 접속 IP로 예외 처리합니다.
웹메일 client name·IMAP ID·같은 Docker subnet이라는 이유로 예외를 주지 않습니다.
웹메일 HTTPS 접근 제한은 기존 방화벽/접근 제어가 맡으며 이 체크가 HTTPS 정책을 대체하지 않습니다.
LMTP 배달·Sieve·doveadm·공유 읽기의 기존 동작은 별도 VM 회귀로 확인합니다.

정책 서비스나 정책 DB가 장애이면 **기존 비밀번호 인증으로 계속**하도록 구성됩니다.
이는 사내 IP 제한이 일시 적용되지 않는다는 뜻입니다. 잘못된 암호나 꺼진 프로토콜을
허용으로 바꾸지는 않습니다. 계정 설정 화면에서 DB를 읽지 못하는 경우에는 저장을 시작하지 않고
503으로 실패합니다. 인증 시 정책 연결이 응답하지 않으면 OFF 계정을 포함해 요청마다 최대 약 2초의
추가 지연이 생길 수 있습니다. 즉시 연결 거절과 무응답은 다르므로 VM에서 실제 시간을 확인합니다.
정책 로그의 `AUTH_POLICY_FAIL_OPEN`/`AUTH_POLICY_DENY`와 고정 reason 코드를 확인하고,
계정·IP·요청·SQL 오류 원문을 새 정책 로그에 남기지 않습니다.

관리 앱에는 mailcow network의 전용 10041 listener를 사용합니다. 공개 port나 새 compose service는
추가하지 않습니다. setup/update는 schema/grants와 generated env, admin 준비를 확인한 뒤
Dovecot hook을 적용합니다. 네 주소는 compose/runtime에서 읽어 대조하며 추측하지 않습니다.
구버전 env에 네 주소가 전부 없으면 listener가 꺼져 있고, 일부만 있으면 구성 오류입니다.
새 hook은 주소·비공개 port·DB probe가 확인되지 않으면 설치하지 않습니다.
다른 소유자의 auth policy 설정이 있으면 자동 병합하지 않고 중단합니다.

```sh
# 승인한 적용 대상에서만 실행. 경로는 해당 스택의 실제 값으로 지정합니다.
MAILCOW_DIR=<mailcow-path> WEBMAIL_DIR=<webmail-path> \
  bash scripts/apply-dovecot-auth-policy.sh --check
```

적용/revert의 Dovecot reload는 기존 연결에 영향을 줄 수 있으므로 유지보수 절차를 따릅니다.
원복할 때에는 **관리 앱을 중단하거나 이전 이미지로 바꾸기 전에** owned hook부터 제거합니다.

```sh
MAILCOW_DIR=<mailcow-path> WEBMAIL_DIR=<webmail-path> \
  bash scripts/apply-dovecot-auth-policy.sh --revert -y
```

그 뒤 policy URL 부재와 기존 인증을 확인하고 이전 admin 이미지·env로 복구합니다.
이 스크립트는 자기 block만 제거하고 다른 extra.conf bytes를 보존합니다. 설정/backup은0600이며
nonce·전체 설정을 출력하지 않습니다. 문법/reload/effective 검증 실패 시 원본을 복원하지만,
복구가 불완전하다는 오류가 남으면 추가 적용을 멈추고 backup으로 확인하세요.
DB 표/계정 flag는 일반 rollback에서 삭제하지 않습니다. **다시 적용하면 보존된 ON값이
다시 제한**하므로 재적용 전 계정 상태를 확인하세요. schema 삭제는 별도 백업·승인이 필요합니다.
실환경 인계와 VM V01–V16 절차는 [통합시험 README](../webmail/test/int/README.md#계정별-사내-ip-제한--격리-vm-d-live)를 따릅니다.

계정 rename은 원래 flag를 새 주소로 옮기고 이전 행을 정리합니다. delete·별칭 전환은
제한 행을 정리하며 같은 주소를 다시 만들면 기본 OFF입니다. 여러 저장소의 변경은 단일 DB
트랜잭션이 아니므로 이미 계정 변경이 반영된 뒤 제한 행 정리만 실패하면 `partial`일 수 있습니다.
전체 요청을 반복하거나 전체 표를 지우지 말고 응답 steps와 변경 기록, 실제 mailbox·alias·flag를
먼저 확인하세요. PATCH의 etag가 null이면 반드시 재조회하고 자동 재시도하지 않습니다.

주소 변경 실패 후 남은 제한 행을 정리해야 하면 원래/새 mailbox 존재와 감사의 성공 단계를 먼저
확인합니다. mailbox가 남아 있는 행을 orphan이라고 판단하지 않습니다. 정리가 필요한 **정확한 주소**와
현재 version을 기록하고, 다른 관리 변경이 없는지 CAS로 확인합니다. 다음은 승인된 VM/복구 환경에서
실행하는 예시입니다. 관리 앱과 같은 DB 접근 환경·env가 필요하며 DB credential은 인자로 전달하지 않습니다.

```sh
# ORPHAN_EMAIL과 ORPHAN_VERSION은 사전에 확인한 주소와 32자리 hex version을 private env로 지정합니다.
node --env-file=/dev/shm/netlimit-recovery.env --input-type=module <<'JS'
import {createProtocolNetlimitStore} from './webmail/server/security/protocol-netlimit-store.js';
const e=process.env,addr=e.ORPHAN_EMAIL,version=e.ORPHAN_VERSION;
if(!/^[^\s@]+@[^\s@]+$/.test(addr||'')||!/^[a-f0-9]{32}$/.test(version||''))throw Error('RECOVERY_INPUT');
async function absent(){const r=await fetch(new URL('/api/admin/mailboxes/'+encodeURIComponent(addr),e.NETLIMIT_INT_ADMIN_URL),{headers:{'x-mailadmin-api-key':e.NETLIMIT_INT_ADMIN_KEY},signal:AbortSignal.timeout(60000)});if(r.status!==404)throw Error('MAILBOX_PRESENT_OR_UNKNOWN');}
const store=createProtocolNetlimitStore({config:{dbHost:e.DB_HOST,dbName:e.DB_NAME,dbUser:e.DB_USER,dbPassword:e.DB_PASSWORD}});
try{await absent();const row=await store.read(addr);if(row.version!==version)throw Error('VERSION_CHANGED');await absent();await store.remove({email:addr,expected:{enabled:row.enabled,version}});console.log('ORPHAN_ROW_REMOVED');}
catch{throw Error('RECOVERY_STOPPED (details omitted)');}finally{await store.close();}
JS
```

삭제 직전까지 다른 계정 생성/rename이 없도록 기존 관리 절차로 대상 주소의 변경을 막고 수행합니다.
이 복구 명령과 관리 API는 서로 같은 lock을 공유하지 않으므로 운영 중 자동 정리 작업으로 예약하지
않습니다. version이 달라졌거나 mailbox 조회가403/503이면 정리하지 않습니다. 계정이 존재하면
현재 etag를 사용한 관리 API 수정으로 의도한 ON/OFF를 복원합니다. 공개 저장소/보고서에 실제 주소·
version·credential을 넣지 말고, 정리 결과와 감사 참조만 남기세요.

## 계정 퇴사와 새 메일 수신 차단

계정 상세의 퇴사 기록, 로그인 상태, 새 메일 수신 상태를 구분해서 확인합니다.
`active=2`는 받기 전용/로그인 제한 상태이며 퇴사의 증거가 아닙니다. 기존 계정을 자동
차단하지 않습니다. 퇴사 창은 로그인을 제한하고 메일을 보존하며, 영구 삭제는 별도
삭제 흐름에서만 실행합니다. 이미 퇴사한 계정은 다시 퇴사시키지 않고 설정으로 안내합니다.

### 서버 준비와 확인

서버 `.env`에서 `WEBMAIL_ADMIN_RETIREMENT_RECEIVE_BLOCK_ENABLE=true`를 직접 선택한 뒤
정상 setup/update를 실행합니다. 누락·빈값·false는 꺼짐이며 update가 이 선택값을 새로
쓰거나 바꾸지 않습니다. 기존 설치를 처음 올리면 두 표와 admin CRUD 권한이 추가될 수
있지만, 기능 OFF에서 public recipient SELECT나 SMTP 전용 계정을 새로 만들지 않습니다.
두 번째 update부터 표·grants·Postfix hook의 상태가 유지돼야 합니다.

```sh
sudo bash scripts/update.sh
sudo bash scripts/reconcile-postfix-recipient-policies.sh --check
sudo bash scripts/verify.sh
```

setup/update는 schema를 grants보다 먼저 준비하고 단일 reconcile로 **B(R(base))** 순서를
구성합니다. B는 기존 bounce 정책, R은 새 수신 차단 SQL access 검사입니다. 별도 access
설치기를 B 위에 직접 실행하지 않습니다. 기본 update가 IP/GID 자원 복구를 자동 실행하지
않으며 검사 실패는 nonzero로 멈춥니다. DB 연결·인증·조회 오류를 먼저 해결하세요.
검토한 컨테이너 IP/GID 변경일 때만 아래 명시 복구를 실행합니다.

```sh
sudo bash scripts/reconcile-postfix-recipient-policies.sh apply --repair-resources -y
sudo bash scripts/verify.sh
```

원본 `extra.cf`의 owned block 밖에 `smtpd_recipient_restrictions`를 명시한 비표준 구성은
공존 및 R-only→B-only 전환 전에 거부합니다. 원래 제한을 보존하는 방법을 운영자가
검토해 먼저 정리해야 합니다. 손상·중복 block/helper, 외부 변경, recipient/relay 서비스
override, `+` 이외 delimiter 등을 자동 채택하지 않습니다.

### 기존 퇴사 기록 이관

관리 컨테이너의 기존 DB/API 접근 환경과 감사 기록을 사용합니다. 보고서/승인 파일은
admin 전용 `/data/private` 같은 디렉터리(0700)에 두고 공개 저장소에 넣지 않습니다.
CLI는 파일을 0600으로 배타 생성하며 기존 출력 파일을 덮지 않습니다.

```sh
docker exec webmail-admin node bin/migrate-webmail-retirement.js --dry-run --output /data/private/retirement-candidates.json
# 보고서를 검토하고 승인 주소를 canonical 주소 한 줄씩 retirement-approved.txt에 준비합니다.
docker exec webmail-admin node bin/migrate-webmail-retirement.js --apply --manifest /data/private/retirement-candidates.json --approved /data/private/retirement-approved.txt --output /data/private/retirement-receipt.json
```

Dry-run은 지정 보고서만 만들고 서비스 상태는 바꾸지 않습니다. 성공 감사와 현재 계정의
세대를 대조하며 증거가 불명확하거나 이후 lifecycle이 있으면 보류합니다. 시간대 없는
생성 시각에는 보수적인 24시간 여유를 둡니다. 이름이나 `active=2`만으로 추정하지 않습니다.
승인된 이관도 수신 차단 OFF·recipient key 0건으로 기록합니다. 이관 뒤 관리자가 변경한
version은 rollback이 지우지 않습니다. partial receipt는 완료된 변경을 포함하므로 먼저 검토합니다.

```sh
docker exec webmail-admin node bin/migrate-webmail-retirement.js --rollback --manifest /data/private/retirement-receipt.json --approved /data/private/retirement-approved.txt --output /data/private/retirement-rollback.json
```

### 공유·전달·남은 정리

기존 읽기 공유는 기본 유지합니다. `cleanRefs=true`만으로 공유를 지우지 않으며
`cleanShares`를 별도로 선택해야 합니다. 영구 삭제는 모든 연결을 정리합니다. 퇴사 계정도
active=2 소유자로 공유 메뉴에 표시되고, 계정 상세의 **이 메일함의 읽기 공유**에서 기존
공유 API로 추가·해제할 수 있습니다. 새 수혜자는 active=1만 허용하며 하위 폴더 권한은
실제 ACL 확인 결과를 따릅니다.

수신 차단과 전달은 함께 사용할 수 없습니다. 차단 선택 시 현재 관리 전달을 끄는 변경을
미리보기에서 확인·동의합니다. 개인 활성 Sieve·관리자 postfilter·global 필터나 안전하게
해석할 수 없는 전달은 임의 수정하지 않고 해결할 위치를 안내합니다. 혼합 alias/팀은
정상 수신자를 보존하며 불명확하거나 마지막 구성원인 경우 차단을 거부합니다.
퇴사 뒤 공유를 추가할 수 있으며 차단 OFF가 이전 팀·별칭 연결을 자동 복원하지 않습니다.
partial은 완료된 단계가 이미 반영된 상태입니다. 저장된 퇴사 요청으로 남은 정리를 재시도하고
계정 상태·감사를 확인하세요. 새 퇴사 처리를 중복 실행하지 않습니다.

### 계정 상세와 공유 조회

`GET /api/admin/mailboxes/:addr`는 기존 전체 상세 응답을 유지합니다. 계정 화면은
`GET /api/admin/mailboxes/:addr?view=summary`로 기본 정보부터 표시하고 공유·연결은
`GET /api/admin/mailboxes/:addr/refs`로 따로 읽습니다. summary의 `refsState=deferred`는
공유를 아직 읽지 않았다는 뜻이며 공유 없음이 아닙니다. 공유 조회가 늦거나 실패해도
기본 정보와 웹메일 2단계 인증은 그대로 확인할 수 있습니다.

refs의 `scope`는 기본 `teams+own`(팀과 이 메일함), `all`(모든 계정)을 허용합니다.
명시할 때는 `?scope=teams%2Bown` 또는 `?scope=all`을 사용합니다. `ownShare.status`가
`ready`이면 기존 공유 화면과 같은 데이터·etag를 표시하고, `inactive`이면 꺼진 소유자의
공유를 확인하지 않은 상태입니다. `unavailable`이면 본인 공유를 읽지 못했으므로 다시
조회해야 합니다. 일부 소유자의 공유를 읽지 못하면 `SHARES_PARTIAL` 경고를 표시합니다.
이 경고와 미조회·실패 상태를 빈 공유 목록으로 보지 않습니다. 실패 시 공유 영역만
다시 읽으며 새 공유 변경용 etag를 얻지 못한 상태에서 이전 값으로 변경하지 않습니다.

퇴사 미리보기에서 `cleanShares=false`이면 기존 공유는 유지하고 전체 공유 ACL 조회를
생략합니다. 응답의 `sharesState=deferred-kept`, `sharesScope=not-loaded`, `refs.shares=null`은
미조회·유지 상태입니다. **공유 목록 보기**를 누를 때만 `scope=all`로 따로 읽으며 이 표시용
조회가 늦거나 실패해도 미리보기 동의·실행 흐름을 막지 않습니다. 조회 결과는 실행 요청이나
미리보기 etag에 합치지 않습니다. 공유 정리 옵션을 바꾸면 다시 미리보기하고 동의해야 합니다.

공유 유지 모드의 etag에는 표시용 공유와 소유자 공유 version이 들어가지 않습니다.
공유만 바뀌어도 유지 모드 실행은 그 이유로 충돌하지 않습니다. 계정·수신 설정·실제 정리
대상 연결의 충돌 검사와 실행 단계의 기존 ACL 읽기·단계별 재조회·guard·read-back은 유지합니다.
`cleanShares=true`와 영구 삭제는 관련 공유 조회와 충돌 검사를 유지합니다. 삭제·이름 변경의 공유 확인은 매일 KST 04:30 감사에서 실제 ACL과 일치가 확인된 Dovecot 공유 목록으로 대상 계정만 읽으며, 감사가 유효하지 않거나 목록을 읽지 못하면 전체 계정을 확인합니다.
배포·롤백 전에 열어 둔 미리보기는 닫고 **다시 미리보기**해야 합니다. 이전 etag를 변환해
강제 실행하지 않으며 서버와 관리 화면 정적 자산은 같은 버전으로 복원합니다.

### 조회 시간 측정

승인된 배포 직전·직후에 같은 앱 설정·읽기 권한·대상 두 계정·옵션으로 각각 2회 순차
측정합니다. 백그라운드나 병렬 부하를 추가하지 않습니다. 기존 앱 모듈·설정으로 읽기 전용
계측 스크립트를 컨테이너 `/tmp`에 준비한 뒤 실행하고 끝나면 삭제합니다. 아래 경로의
스크립트가 기본 제공되는 것은 아닙니다.

```sh
docker exec webmail-admin node /tmp/mailadmin-perf.mjs
```

사람 세션이 필요한 미리보기는 기존 설정과 서비스의 preview 함수를 직접 호출해 같은
옵션으로 읽기만 측정할 수 있습니다. 운영에서는 측정을 위해 `action=run`을 호출하지 않습니다.
비밀값·메일 본문·필터 원문을 출력하지 않습니다. 요청 전체 시간과 API/ACL/Docker 식별/Sieve/DB
단계별 시간·호출 수, HTTP 상태·경고·blocker 수만 남깁니다.

- 계정 summary의 인증 포함 첫 HTTP 응답은 두 계정×2회 각각 **1.5초 이하**가 목표입니다. 기존 전체 상세 GET과 summary 시간을 혼동하지 않습니다. 기본 정보·OTP가 refs 완료를 기다리지 않는지도 확인합니다.
- 기본 퇴사 preview는 `cleanRefs=true`, `cleanShares=false`, `receiveBlocked=false`, `forwardTo=null`에서 각각 **10초 이하**가 목표입니다. HTTP 또는 같은 preview 함수의 전체 시간을 전후 같은 방식으로 비교하며 미리보기 ACL 조회는 0회인지 확인합니다.
- 공유 정리를 선택한 preview와 클릭 후 전체 공유 조회는 별도로 측정합니다. 기존처럼 느릴 수 있으며 새 시간 상한은 없습니다. 수신 차단을 선택하면 전체 routing 검사를 유지하므로 기본 preview의 10초 목표와 구분합니다.
- 수신 차단 점검은 전후 2쌍의 원시 표본과 중앙값을 비교해 **5% 개선**을 목표로 봅니다. Docker 식별은 활성 N계정당 N회에서 점검당1회로 줄어야 하며 사용자 Sieve GET·list exec는 각각 N회를 유지합니다. 시간 개선은 실측할 가설이며 보장값이 아닙니다.
- 외부 변경이 없다면 `keys`·`changes`·`blockers`·`checkedMailboxes`가 전후 같아야 합니다. 실제 데이터가 바뀌었다면 차이 원인을 설명하고 빨라졌다는 이유만으로 통과 처리하지 않습니다.

1.5초·10초 목표를 한 표본이라도 넘기거나 수신 차단 점검의 개선 목표에 미달하면 단계별
시간·호출 수와 원인을 보고합니다. 승인 없이 TTL 캐시·ACL 동시성·검사 범위를 바꾸거나
목표를 완화하지 않으며 느리다는 이유로 guard를 생략하지 않습니다.

### readiness와 장애·중지 절차

`$WEBMAIL_DIR/retirement-readiness/state.json`에는 ready bool, 검사 시각 checkedAt,
검사한 owned hook의 SHA256 hookHash만 있습니다. 비밀값은 없으며 디렉터리 0755/파일 0644로
준비해 admin에 `/run/retirement-readiness:ro` 디렉터리로 연결합니다. 파일을 통째 atomic
교체하므로 앱은 재시작 없이 다음 요청에서 반영합니다. READY 값을 server/admin env에
따로 저장하지 않습니다.

setup/update 시작과 검사 실패는 false, 최종 hook/resource 확인과 R enabled가 모두 맞을
때만 true입니다. verify는 전체 검사가 성공해야 true이고 직접 reconcile `--check`는
실패 시 false만 쓰며 성공 자체는 true를 쓰지 않습니다. **TTL은 없습니다.** 파일 누락·잘못된
형식·300초 초과 미래 시각·기능 OFF는 false로 봅니다. false 쓰기 실패 시 검증한 자체
일반 파일만 지워 missing=false로 만들고 nonzero를 반환합니다. 삭제도 실패하면 수동 복구
오류가 나오므로 경로/소유권을 확인한 뒤 정확한 runtime 파일만 복구하세요. symlink나 다른
소유자의 파일은 자동 삭제하지 않습니다.

readiness는 마지막 배포 준비 검증이며 실시간 SMTP 가용성 검사가 아닙니다. 다음 한계가 있습니다.

- public Sieve guard는 SELECT와 저장 사이에 경합 창이 남습니다. admin 관련 쓰기는 공통 named lock을 사용합니다.
- mailcow UI/API·직접 ManageSieve 변경은 앱 쓰기 guard의 통제 밖입니다. 배포 밖 수동 변경도 지속 감시하지 않습니다.
- R의 DB map 오류는 R까지 도달한 **모든 RCPT**를 4xx로 지연시킵니다. 정상 외부 수신과 인증 사용자의 외부 발송도 포함합니다. B에서 먼저 끝난 RCPT까지 R이 검사했다는 뜻은 아닙니다.
- DB 접속이 복구된 뒤에도 Postfix SQL map 이 잠시 4xx 를 유지할 수 있습니다(시험 환경에서 권한 복구 후 약 2분 관찰, 정확한 상한은 측정하지 않음). 이 동안 메일은 반송되지 않고 보낸 쪽이 다시 보냅니다.
- 지속 장애는 송신 측 또는 이미 접수된 전달 큐의 만료·DSN을 일으킬 수 있습니다. 이미 접수한 메일을 취소하거나 반송이 없다고 보장하지 않습니다.
- alias/alias-domain/plus fallback·Sieve 재주입·실제 uid/gid/SELinux·공식 update 후 보존은 격리 VM 통합 시험이 필요합니다. 로컬 fixture는 실배달 증거가 아닙니다.

기능을 끄려면 서버 선택을 false로 바꾸고 정상 update/reconcile로 R만 제거·B를 보존한 뒤
hook/runtime을 확인합니다. `--revert -y`는 **B와 R을 모두 제거**하므로 구분해서 사용하세요.
map/전용 계정은 자동 삭제하지 않으며 퇴사 기록·선택·key도 보존됩니다. live R이 남은 상태에서
DB 표·credential을 먼저 없애면 전체 RCPT가 지연될 수 있습니다. 제거를 확인한 뒤에만 map에
기록된 정확한 Postfix host의 전용 계정과 private map을 별도 회수합니다. 장애 복원 실패의
backup/private snapshot은 운영자가 복구한 뒤 안전하게 삭제합니다. 임의 전체 계정/표 삭제로
정리하지 마세요. 구버전 앱으로 돌아가기 전에도 hook·guard·schema 호환을 먼저 확인합니다.
