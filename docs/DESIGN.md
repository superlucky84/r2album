# r2album 아키텍처 및 상세 설계서 (DESIGN)

> 관련 문서: [`REQUIREMENTS.md`](./REQUIREMENTS.md) | [`IMPLEMENT.md`](./IMPLEMENT.md) | [`MANUAL_TEST_CHECKLIST.md`](./MANUAL_TEST_CHECKLIST.md)

---

## 1. 시스템 아키텍처 개요

`r2album`은 단일 Cloudflare Workers 배포 단위로 정적 CSR SPA(`lithent`)와 서버리스 API(Hono)를 함께 서빙합니다.

```mermaid
flowchart TB
    Browser["Browser (Lithent CSR SPA)<br/>Virtual Scroll · Lightbox · Photo Frame · Admin Uploader"]

    subgraph CF["Cloudflare Edge (Single Domain)"]
        Assets["Workers Static Assets<br/>(index.html, JS, CSS — Free Unlimited)"]
        Worker["Cloudflare Worker API (Hono)<br/>/auth/* · /api/*"]
        D1[("Cloudflare D1 (SQLite)<br/>images, albums, tags, image_tags, allowed_users")]
        R2[("Cloudflare R2 (Private Bucket)<br/>thumb/{id}.webp · display/{id}.webp")]
    end

    Google["Google OAuth 2.0<br/>(accounts.google.com / oauth2.googleapis.com)"]

    Browser -->|"GET /, /admin (정적 파일)"| Assets
    Browser -->|"/auth/google/* (로그인)"| Worker
    Worker <-->|"OAuth Code 교환 & ID 검증"| Google
    Browser -->|"/api/images, /api/admin/*"| Worker
    Browser -->|"/api/media/thumb/:id, /api/media/display/:id"| Worker
    Worker <-->|"SQL 쿼리 (정렬/필터/구간조회)"| D1
    Worker <-->|"R2 Native Binding (put/get/delete)"| R2
```

### 디렉토리 구조 (제안)
```text
r2album/
├── docs/
│   ├── REQUIREMENTS.md
│   ├── DESIGN.md
│   ├── IMPLEMENT.md
│   └── MANUAL_TEST_CHECKLIST.md
├── migrations/
│   ├── 0001_init.sql
│   ├── 0002_user_approval.sql
│   └── 0003_video_support.sql  # images.media_type, duration_ms, mime_type 추가
├── scripts/
│   └── e2e-local.mjs           # 빌드 SPA + Wrangler Miniflare D1/R2 로컬 E2E 스크립트
├── src/
│   ├── shared/                 # 클라이언트/워커 공용 타입·상수·유틸
│   │   ├── types.ts
│   │   └── constants.ts
│   ├── worker/                 # Cloudflare Worker (Hono API)
│   │   ├── index.ts            # 라우터 조립 및 에러 핸들러
│   │   ├── env.ts              # Bindings 타입 (DB, MEDIA_BUCKET, Secrets, MAX_STORAGE_BYTES)
│   │   ├── validation.ts       # WebP 매직 바이트·캡션·태그·앨범·이메일 검증
│   │   ├── auth/
│   │   │   ├── google.ts       # OAuth URL 생성, 코드 교환, userinfo/ID 검증
│   │   │   ├── session.ts      # HMAC-SHA256 HttpOnly 쿠키 서명/검증
│   │   │   └── middleware.ts   # requireAuth, requireAdmin
│   │   └── routes/
│   │       ├── auth.ts         # /auth/google, /auth/callback, /auth/logout, /api/me
│   │       ├── images.ts       # /api/images (구간·연도·EXIF필터), /api/images/ids, /api/filters
│   │       ├── media.ts        # /api/media/:variant/:id (Private R2 스트리밍)
│   │       └── admin.ts        # /api/admin/images (업로드/수정/일괄수정/삭제), albums, users, stats
│   └── client/                 # Lithent CSR SPA
│       ├── index.tsx           # 엔트리 + App 마운트
│       ├── App.tsx             # 인증 가드, 라우터(/, /admin, /login), 헤더 업로드 진행 배지
│       ├── api/                # Typed fetch wrapper (client.ts, admin.ts)
│       ├── stores/
│       │   ├── galleryStore.ts # 청크 캐시, 연도 메타, generation 무효화 스토어
│       │   └── uploadStore.ts  # 전역 백그라운드 업로드 큐 + Wake Lock + beforeunload
│       ├── lib/
│       │   ├── exif.ts         # 순수 바이너리 JPEG EXIF DateTimeOriginal & Orientation 파서
│       │   ├── imageResize.ts  # Canvas WebP 변환 (2048px display + 480px thumb)
│       │   ├── videoTranscode.ts # mediabunny + WebCodecs 초절약 MP4 변환 (540p/24fps/650k) + 썸네일/촬영일 추출
│       │   ├── lightboxSwiper.ts # jaSwiper 핵심 물리/관성/트랙패드 휠 기반 3-슬롯 스와이퍼 엔진
│       │   ├── virtualGrid.ts  # 반응형 컬럼·연도 섹션·청크 범위 순수 계산 로직
│       │   ├── shuffle.ts      # Fisher-Yates 중복 없는 셔플 큐
│       │   ├── format.ts       # 바이트·날짜·태그 포맷 유틸
│       │   └── router.ts       # SPA 히스토리 라우터 헬퍼
│       └── components/
│           ├── LoginView.tsx
│           ├── GalleryView.tsx
│           ├── VirtualGrid.tsx # 연도 섹션 헤더 + 모바일 1줄 Sticky 연도 바 + 가상 그리드
│           ├── FilterBar.tsx   # 앨범·연도·태그 필터 + 액자 모드 버튼
│           ├── LightboxModal.tsx
│           ├── PhotoFrameMode.tsx
│           └── admin/
│               ├── AdminView.tsx
│               ├── StorageGauge.tsx
│               ├── UploadDropzone.tsx
│               ├── ImageManageTable.tsx
│               ├── AlbumManager.tsx
│               ├── UserAllowlistManager.tsx
│               └── ConfirmModal.tsx
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
├── wrangler.example.jsonc      # Wrangler 설정 템플릿 (로컬에서 wrangler.jsonc로 복사, git 제외)
└── .dev.vars.example           # 로컬 개발 전용 시크릿 템플릿 (.dev.vars로 복사, git 제외)
```

---

## 2. 설계 결정 체크리스트 (Decision Checklist)

| ID | 상태 | 결정 항목 | 선택안 / 제안 및 근거 | 검증 연결 |
|---|---|---|---|---|
| `DC-1` | [x] | **렌더링 전략** | **CSR SPA + Cloudflare Workers 올인원** 확정. 비공개 앱이라 SEO가 불필요하며, 정적 SPA 파일은 CDN 무료 서빙으로 서버 연산·트래픽을 최소화함. | `Phase 1`, `M-10` |
| `DC-2` | [x] | **이미지 저장 포맷/해상도** | **브라우저 EXIF 추출 + 표시용 WebP(`max 2048px`, `q=0.82`) + 썸네일 WebP(`max 480px`, `q=0.75`)** 확정. 원본 미보관으로 장당 ~300KB 수준(10GB 기준 약 3만 장+) 달성. | `Phase 4`, `M-4` |
| `DC-3` | [x] | **허용 사용자 관리 방식** | **확정: `BOOTSTRAP_ADMIN_EMAIL` 환경변수 + D1 `allowed_users` 테이블 + `/admin` UI 관리.** 최초 관리자 1명만 환경변수에 두고, 추가 `admin`/`viewer` 이메일은 재배포 없이 `/admin`에서 즉시 초대/해제 가능하도록 함. | `Phase 2`, `Phase 4`, `M-2`, `M-9` |
| `DC-4` | [x] | **Private R2 이미지 서빙** | **Worker 스트리밍 (`/api/media/:variant/:id`) + `Cache-Control: private, max-age=31536000, immutable`** 확정. 세션 쿠키 검증으로 비공개 유지하면서 고정 URL(UUID) 덕분에 브라우저 캐시 히트율 극대화. | `Phase 3`, `M-3` |
| `DC-5` | [x] | **업로드 전송 경로** | **확정: Worker R2 네이티브 바인딩 업로드(`POST /api/admin/images`, multipart로 thumb+display+metadata 전송, 클라이언트 동시성 3 큐).** WebP 변환 후 장당 ~300KB로 매우 가벼워 Worker 제한 대비 안전하고, R2 S3 Secret Key 별도 관리가 불필요하며 R2+D1 원자적 롤백이 단순함. | `Phase 3`, `Phase 4`, `M-4` |
| `DC-6` | [x] | **EXIF 우선 정렬 키** | D1에 `taken_at INTEGER NOT NULL`(epoch ms; EXIF `DateTimeOriginal` 우선, 없으면 `uploaded_at` 동일값), `has_exif_date INTEGER NOT NULL` 저장. 복합 인덱스 `(taken_at DESC, id DESC)`로 안정적인 구간 페이징 보장. | `Phase 3`, `M-4`, `M-6` |
| `DC-7` | [x] | **Virtual Scroll 구간 Fetch** | 고정 청크 크기 **`CHUNK_SIZE = 40`** 기준. 뷰포트에 걸리는 `[startIndex, endIndex]`를 청크 번호로 변환해 미캐시 청크만 `/api/images?offset=...&limit=40` 요청(overscan ±1청크). 필터 변경 시 캐시 초기화. | `Phase 5`, `M-6` |
| `DC-8` | [x] | **액자 롤링 전환 및 셔플** | **2-레이어 더블 버퍼(`slotA`/`slotB`)** 로 다음 이미지 `new Image()` 프리로드 완료 후 CSS `opacity` 크로스페이드(+ 선택적 Ken Burns). 랜덤 모드는 `/api/images/ids`로 받은 필터 범위 전체 ID에 Fisher-Yates 셔플 큐 적용. | `Phase 6`, `M-8` |
| `DC-9` | [x] | **Lithent 컴포넌트/테스트 규약** | 복잡한 상태 컨테이너(`VirtualGrid`, `PhotoFrameMode`, `UploadDropzone`)는 `mount`+`state`, 단순 UI는 `lmount`+`lstate` 사용(컴포넌트 내 모드 혼용 금지). 모든 리스트 `key` 필수. 테스트는 `vitest` + `lithent/test` + `@testing-library/dom`. | `Phase 4~7` |
| `DC-10` | [x] | **로컬 개발 서버 구성** | **확정: `wrangler.jsonc` Static Assets + 개발 시 `vite`(프론트 HMR, `/api` 및 `/auth`를 `wrangler dev`로 프록시) 병행 실행.** Vite 8 + `@lithent/lithent-vite` 조합의 플러그인 호환성 위험을 피하면서, 배포 시에는 `vite build` → `wrangler deploy`로 단일 Cloudflare Worker에 통합됨. | `Phase 1`, `M-10` |
| `DC-11` | [x] | **OAuth 가입 신청 & 관리자 승인 플로우** | **확정: `allowed_users`에 `status('pending' \| 'approved' \| 'rejected')`와 `name` 컬럼 추가(`migrations/0002_user_approval.sql`).** 미등록 Google 계정이 OAuth 콜백에 도달하면 대기열 상한(`MAX_PENDING_USERS = 100`) 내에서 `status='pending'`으로 자동 등록 후 `/login?status=pending` 리다이렉트(세션 쿠키 미발급). `approved` 상태만 세션 발급·API 허용. | `Phase 2`, `Phase 3`, `Phase 4`, `M-11` |
| `DC-12` | [x] | **R2 무료 티어 9.5 GB 하드캡 & 설정 분리** | **확정: `R2_STORAGE_HARD_CAP_BYTES = 9,500,000,000` (9.5 GB decimal, `MAX_STORAGE_BYTES`로 조정 가능).** R2 쓰기 전 누적 바이트 초과 시 `507 STORAGE_LIMIT_EXCEEDED`로 차단. 개인 D1 ID·이메일 보호를 위해 `wrangler.example.jsonc`만 Git 추적하고 실제 `wrangler.jsonc`는 `.gitignore` 처리. | `Phase 9`, `M-12` |
| `DC-13` | [x] | **관리자 대량 정리(최대 500건) & D1/R2 청크 분할** | **확정: 관리자 페이지당 `40/100/200/500`장 선택 + 촬영일 없음 필터(`hasExifDate=false`) + `POST /api/admin/images/bulk-update`(앨범·`takenAt`·태그 추가/제거).** Cloudflare D1의 쿼리당 100바인드 제한과 R2 1,000키 제한을 피하기 위해 D1 `IN` 쿼리는 50건, 멀티로우 태그 삽입은 40쌍(80파라미터), R2 삭제는 500키 단위로 분할 실행. | `Phase 9`, `M-12` |
| `DC-14` | [x] | **타임존 반영 연도별 Virtual Scroll & 1줄 Sticky 연도 바** | **확정: `offset=0` 및 `/api/filters?tzOffset=` 응답에 `years: [{ year, count }]` 포함.** `virtualGrid.ts`가 연도별 섹션 높이·행 배치를 사전 계산해 3만 장에서도 `CHUNK_SIZE = 40` Lazy Fetch를 유지. `?year=YYYY&tzOffset=`는 `idx_images_taken_desc`를 타는 UTC 범위 쿼리로 처리하며, 모바일에서도 1줄을 유지하는 슬림 Sticky 연도 바(`연도 칩` + `YYYY년 액자`)를 제공. | `Phase 9`, `M-13` |
| `DC-15` | [x] | **전역 백그라운드 업로드 스토어** | **확정: `src/client/stores/uploadStore.ts` 싱글턴(`globalUploadStore`)으로 업로드 큐를 컴포넌트 외부로 분리.** 탭/갤러리 이동 중에도 업로드 지속, 상단 헤더 진행 배지(`업로드 N/M`), 업로드 중 자동 Screen Wake Lock 및 `beforeunload` 이탈 경고·`overscroll-y-contain` 적용. | `Phase 9`, `M-12` |
| `DC-16` | [x] | **동영상 초절약 인코딩 & 브라우저 변환** | **확정: `mediabunny` + WebCodecs 동적 import로 MP4(H.264 + AAC, `faststart`), 긴 변 최대 `960px`(540p, 짝수 정렬, 업스케일 금지), `24fps`, 비디오 `650 kbps`, 오디오 `64 kbps` 모노(분당 ~5.5 MB, 변환 후 최대 `80 MB`, 사전 OOM 방지 18분 상한)로 변환.** Safari 등 Canvas WebP 인코딩 미지원 브라우저는 썸네일을 JPEG(`image/jpeg`)로 자동 폴백한다. 변환 동시성은 `1`(모바일 메모리/발열 보호), 구버전/런타임 `AudioEncoder` 실패 시 오디오 passthrough(`copy`) → `discard` 순 폴백 적용. | `Phase 10`, `M-14` |
| `DC-17` | [x] | **동영상 스트리밍 업로드 & Private R2 Range 서빙** | **확정: 2단계 스트리밍 업로드(`PUT /api/admin/videos/upload/:id` raw `video/mp4` 스트림 R2 저장 + D1 `staged_videos` 추적 → `POST /api/admin/videos/complete` WebP/JPEG 썸네일+메타 확정) + `/api/media/video/:id` HTTP `Range`(`206 Partial Content`, `416` `no-store`) 서빙.** Worker 128 MB 메모리 한도를 피하기 위해 `FixedLengthStream`으로 R2에 직접 스트리밍하며 첫 청크에서 MP4 `ftyp`를 검증한다. `staged_videos`는 9.5 GB 하드캡 합산에 포함되고 24시간 TTL 경과 시 자동 정리되며, D1 오류 시 R2·D1 모두 롤백한다. | `Phase 10`, `M-14` |
| `DC-18` | [x] | **미디어 타입 필터 & 액자 모드 음소거 영상** | **확정: `/api/images`, `/api/images/ids`, `/api/filters`에 선택 파라미터 `mediaType=image\|video` 추가 + `FilterBar`의 `전체`/`사진만`/`동영상만` 필터.** 액자 모드(`PhotoFrameMode`)는 필터 범위에 영상이 포함되면 `<video muted playsinline autoplay>`로 재생 후 `ended` 시 다음 슬라이드로 전환하며, `사진만` 필터로 진입 시 사진만 롤링한다. | `Phase 10`, `M-15` |
| `DC-19` | [x] | **라이트박스 3-슬롯 스와이퍼 (`jaSwiper` 물리 이식)** | **확정: `jaSwiper` 전체(2,124줄 전체 DOM 바운딩 기반)를 그대로 붙이지 않고, 핵심 물리/제스처 로직(실시간 `translate3d` 드래그 추적, 수평/수직 방향 잠금, 끝단 `1/4` 고무줄 저항, 속도 기반 관성 flick, 맥북 트랙패드 수평 휠 스텝 알고리즘 `handleWheelStep`, `dragIgnoreSelector`)을 `src/client/lib/lightboxSwiper.ts` 3-슬롯(`[prev, current, next]`) 엔진으로 경량 이식.** 3만 장 가상 스크롤 청크 캐시와 인접 3슬롯 지연 로딩을 유지하며, `prev`/`next`의 영상 슬롯은 WebP 썸네일만 표시해 불필요한 MP4 다운로드를 차단한다. | `Phase 11`, `M-16` |

---

## 3. 데이터 모델 (Cloudflare D1 — SQLite)

```sql
-- migrations/0001_init.sql

CREATE TABLE allowed_users (
  email TEXT PRIMARY KEY,              -- 소문자 정규화 이메일
  name TEXT NOT NULL DEFAULT '',       -- Google OAuth 표시 이름 (migrations/0002_user_approval.sql)
  role TEXT NOT NULL CHECK (role IN ('admin', 'viewer')),
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('pending', 'approved', 'rejected')),
  note TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE albums (
  id TEXT PRIMARY KEY,                 -- UUID v4 또는 nanoid
  name TEXT NOT NULL UNIQUE,
  description TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE images (
  id TEXT PRIMARY KEY,                 -- UUID v4 (R2 키 식별자 겸용)
  album_id TEXT REFERENCES albums(id) ON DELETE SET NULL,
  caption TEXT DEFAULT '',
  original_filename TEXT NOT NULL,
  taken_at INTEGER NOT NULL,           -- EXIF 촬영일 우선 (epoch ms), 없으면 uploaded_at
  has_exif_date INTEGER NOT NULL DEFAULT 0, -- 1: EXIF 추출 성공, 0: 업로드 시각 대체
  uploaded_at INTEGER NOT NULL,        -- 업로드 시각 (epoch ms)
  uploaded_by TEXT NOT NULL,           -- 업로더 이메일
  width INTEGER NOT NULL,              -- 표시용 이미지 가로 px
  height INTEGER NOT NULL,             -- 표시용 이미지 세로 px
  display_key TEXT NOT NULL,           -- 예: display/{id}.webp 또는 video/{id}.mp4
  thumb_key TEXT NOT NULL,             -- 예: thumb/{id}.webp
  display_bytes INTEGER NOT NULL,
  thumb_bytes INTEGER NOT NULL,
  media_type TEXT NOT NULL DEFAULT 'image' CHECK (media_type IN ('image', 'video')), -- migrations/0003_video_support.sql
  duration_ms INTEGER NOT NULL DEFAULT 0,   -- 동영상 재생 길이(ms), 이미지는 0
  mime_type TEXT NOT NULL DEFAULT 'image/webp' -- image/webp | video/mp4
);

CREATE TABLE tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE            -- 소문자/트림 정규화 태그명
);

CREATE TABLE image_tags (
  image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (image_id, tag_id)
);

-- 핵심 조회 인덱스
CREATE INDEX idx_images_taken_desc ON images (taken_at DESC, id DESC);
CREATE INDEX idx_images_album_taken_desc ON images (album_id, taken_at DESC, id DESC);
CREATE INDEX idx_images_media_taken_desc ON images (media_type, taken_at DESC, id DESC);
CREATE INDEX idx_image_tags_tag ON image_tags (tag_id, image_id);
```

### R2 오브젝트 키 규칙
- 표시용 이미지 WebP: `display/{imageId}.webp`
- 표시용 동영상 MP4: `video/{imageId}.mp4` (`images.display_key`에 저장)
- 썸네일 WebP(이미지·동영상 공용): `thumb/{imageId}.webp`
- 이미지/동영상 수정 시 바이너리를 덮어쓰지 않고 불변(immutable) ID를 유지하므로, 브라우저 HTTP 캐시 무효화 문제가 발생하지 않습니다.

---

## 4. 인증 및 보안 계약 (Google OAuth 2.0 + RBAC)

### 4.1 OAuth 흐름
1. `GET /auth/google`:
   - 랜덤 `state` (CSRF 방지) 및 PKCE `code_verifier`/`code_challenge` 생성.
   - 짧은 만료(10분)의 `HttpOnly; SameSite=Lax; Secure` 임시 쿠키에 `state` + `code_verifier` 저장 후 Google OAuth 인가 URL로 리다이렉트 (`scope=openid email profile`).
2. `GET /auth/google/callback`:
   - 쿼리 `state`와 쿠키 `state` 일치 검증.
   - Google Token Endpoint로 `code` + `code_verifier` + `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` 교환.
   - ID Token / UserInfo에서 `email`, `email_verified === true`, `name`, `picture` 검증.
   - 허용 목록 확인 (`DC-11`):
     - `email.toLowerCase() === env.BOOTSTRAP_ADMIN_EMAIL.toLowerCase()` → `role = 'admin'` 즉시 로그인 허용.
     - D1 `allowed_users`에 `status = 'approved'`로 존재 → 해당 `role`로 로그인 허용.
     - `status = 'rejected'`로 존재 → 세션 쿠키 없이 `/login?error=rejected` 리다이렉트.
     - `status = 'pending'`으로 이미 존재 → 세션 쿠키 없이 `/login?status=pending` 리다이렉트.
     - 미등록 신규 계정 → `pending` 건수가 `MAX_PENDING_USERS(100)` 미만이면 `(email, name, role='viewer', status='pending', created_at=now, updated_at=now)` 등록 후 `/login?status=pending` 리다이렉트; 상한 초과 시 `/login?error=signup_closed` 리다이렉트.
   - 서명된 세션 토큰(JWT 또는 HMAC-SHA256 Payload: `{ email, role, name, exp }`, 유효기간 7일)을 `HttpOnly; SameSite=Lax; Secure; Path=/` 쿠키(`r2album_session`)로 설정 후 `/`로 리다이렉트.
3. `POST /auth/logout`:
   - `r2album_session` 쿠키 즉시 만료 처리.

### 4.2 접근 제어 정책
- `/auth/*`, `/api/me`: 비로그인 허용 (`/api/me`는 미로그인 시 `{ authenticated: false }` 반환).
- `/api/images*`, `/api/filters`, `/api/media/*`: **`requireAuth`** (`admin` 또는 `viewer` 필수, 미인증 시 `401`).
- `/api/admin/*`: **`requireAdmin`** (`role === 'admin'` 필수, 미인증 `401`, `viewer`는 `403`).
- 정적 SPA 라우트(`/`, `/admin`): SPA 껍데기만 반환하며, 실제 데이터/이미지는 인증 API를 통해서만 로드된다. `/admin` 진입 시 클라이언트에서 `role !== 'admin'`이면 `/`로 리다이렉트하고, 서버에서도 모든 변경 API를 `requireAdmin`으로 강제 차단한다.

---

## 5. HTTP API 계약

### 5.1 인증 & 필터 조회 (Authenticated)
| Method | Endpoint | 설명 | 응답 핵심 필드 |
|---|---|---|---|
| `GET` | `/api/me` | 현재 세션 및 권한 조회 | `{ authenticated, user?: { email, name, role } }` |
| `GET` | `/api/filters` | 앨범 목록(이미지 수 포함) + 태그 목록 + 연도별 장수 (`?tzOffset=&mediaType=`) | `{ albums: AlbumSummary[], tags: TagSummary[], years?: YearGroupSummary[], totalImages, totalPhotos?, totalVideos? }` |
| `GET` | `/api/images` | 구간별 미디어 메타데이터 조회 (`?offset=0&limit=40&albumId=&tag=&year=&mediaType=&hasExifDate=&tzOffset=`) | `{ total, offset, limit, items: ImageItem[], years?: YearGroupSummary[] }` |
| `GET` | `/api/images/ids` | 액자 롤링용 필터 범위 전체 ID/메타 경량 목록 (`?albumId=&tag=&year=&mediaType=&tzOffset=`) | `{ total, items: FrameItem[] }` (`id, mediaType, durationMs, caption, takenAt, width, height, thumbUrl, displayUrl`) |
| `GET` | `/api/media/:variant/:id` | Private R2 미디어 스트리밍 (`variant`: `thumb` \| `display` \| `video`) | `image/webp` 또는 `video/mp4` + `Cache-Control: private, max-age=31536000, immutable` + `ETag` (`video`는 `Accept-Ranges: bytes`, HTTP `Range` `206 Partial Content` 지원) |

> `ImageItem` 필드: `{ id, mediaType: 'image' \| 'video', durationMs: number, albumId, albumName, caption, tags: string[], takenAt, hasExifDate, uploadedAt, width, height, thumbUrl, displayUrl }` (`displayUrl`은 이미지 `/api/media/display/:id`, 동영상 `/api/media/video/:id`)
> `limit` 최대값은 서버에서 `500`으로 상한 제한(clamp)합니다(관리자 페이지당 `40/100/200/500`건 선택 지원, D1 `IN` 쿼리는 내부 50건 청크 분할).

### 5.2 관리자 API (`requireAdmin`)
| Method | Endpoint | 설명 |
|---|---|---|
| `GET` | `/api/admin/stats` | 총 미디어 수(사진/동영상 포함), 총 사용 바이트(`display_bytes + thumb_bytes`), 무료 10GB 대비 사용률 |
| `POST` | `/api/admin/images` | 이미지 1건 업로드 (`multipart/form-data`: `display` WebP, `thumb` WebP, `metadata` JSON `{ originalFilename, takenAt, hasExifDate, width, height, albumId?, tags?, caption? }`) |
| `PUT` | `/api/admin/videos/upload/:id` | 동영상 바이너리 스트리밍 업로드 (`Content-Type: video/mp4`, `Content-Length <= 80 MB`, 첫 청크 `ftyp` 검증, 9.5 GB 하드캡 사전 확인 후 `video/{id}.mp4`로 R2 직접 스트리밍) |
| `POST` | `/api/admin/videos/complete` | 스테이징된 동영상 확정 (`multipart/form-data`: `thumb` WebP <= 512 KB, `metadata` JSON `{ id, originalFilename, takenAt, hasExifDate, width, height, durationMs, albumId?, tags?, caption? }`) — R2 `head()` 검증 + 9.5 GB 재확인 + D1 기록(실패 시 R2 롤백) |
| `DELETE` | `/api/admin/videos/upload/:id` | 미확정 스테이징 동영상 R2 객체 정리 (클라이언트 업로드 취소/실패 시 호출, 이미 D1 등록된 ID는 차단) |
| `PATCH` | `/api/admin/images/:id` | 캡션, 앨범, 태그 목록, `takenAt` 수정 |
| `DELETE` | `/api/admin/images/:id` | 이미지 삭제 (R2 2개 객체 + D1 레코드 제거) |
| `POST` | `/api/admin/images/bulk-delete` | 다중 선택 이미지 일괄 삭제 (`{ ids: string[] }`, 최대 500건/요청, D1 50건·R2 500키 청크 분할) |
| `POST` | `/api/admin/images/bulk-update` | 다중 선택 이미지 일괄 앨범 이동 · 촬영일(`takenAt`) 설정 · 태그 추가/제거 (`{ ids: string[], albumId?: string \| null, takenAt?: number, addTags?: string[], removeTags?: string[] }`, 최대 500건/요청) |
| `POST` / `PATCH` / `DELETE` | `/api/admin/albums` (`/:id`) | 앨범 생성, 이름/설명 수정, 삭제(소속 이미지는 `album_id = NULL` 유지) |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/admin/users` (`/:email`) | 허용/대기 사용자 목록 조회(`pending` 우선 정렬 + `pendingCount`), 직접 사전 등록(`approved`), 승인/거절/역할 변경(`PATCH`: `status`, `role`, `note`), 제거 (`BOOTSTRAP_ADMIN_EMAIL`은 삭제·강등 불가) |

---

## 6. 프론트엔드 핵심 모듈 설계 (Lithent CSR SPA)

### 6.1 클라이언트 이미지 최적화 파이프라인 (`src/client/lib/`)
1. **EXIF 추출 (`exif.ts`):**
   - JPEG APP1(EXIF) 세그먼트에서 `DateTimeOriginal` (0x9003) / `CreateDate` (0x9004) 및 `Orientation` (0x0112)을 파싱한다. (경량 라이브러리 `exifr`의 mini/lite 파서 또는 자체 순수 바이너리 파서 사용)
   - EXIF가 없으면 `hasExifDate = false`, `takenAt = Date.now()`(또는 업로드 시 서버 시각).
2. **WebP 변환 (`imageResize.ts`):**
   - `createImageBitmap(file, { imageOrientation: 'from-image' })`로 회전이 자동 반영된 비트맵 생성(미지원 브라우저는 `<img>` + orientation 보정 fallback).
   - 표시용: 긴 변 최대 `2048px` (원본이 더 작으면 확대하지 않음), `image/webp`, quality `0.82`.
   - 썸네일: 긴 변 최대 `480px`, `image/webp`, quality `0.75`.
   - 크기 검증: 표시용 최대 `5MB`, 썸네일 최대 `500KB` 초과 시 품질 단계적 하향 또는 오류 안내.
3. **전역 백그라운드 업로드 큐 (`uploadStore.ts` + `UploadDropzone.tsx`):**
   - 다중 선택 파일을 앱 전역 스토어(`globalUploadStore`)에서 동시성 `3`으로 순차 변환 → 업로드하며 파일별 상태(`queued` → `processing` → `uploading` → `done` | `error`)와 용량 절감률을 표시한다.
   - 탭이나 갤러리로 이동해도 백그라운드에서 계속 진행되며, 상단 헤더에 진행 배지(`업로드 N/M`)를 표시하고 진행 중 자동으로 Screen Wake Lock 및 `beforeunload` 이탈 경고를 활성화한다.

### 6.2 연도별 Virtual Scroll + 구간 Fetch (`VirtualGrid.tsx` + `virtualGrid.ts`)
- **순수 계산 모듈 (`virtualGrid.ts`):**
  - 컨테이너 너비에 따른 반응형 컬럼 수(`2~6열`), 정사각 고정 카드 높이, 행 간격(`gap`)과 서버가 반환한 타임존별 연도 장수(`years: [{ year, count }]`)로 각 연도 섹션의 `headerTop`/`gridTop`/`bottom` 및 전체 가상 높이 `totalHeight`를 계산한다(연도 메타 미제공 시 플랫 그리드로 안전 폴백).
  - `scrollTop`, `viewportHeight`로부터 보이는 연도 헤더(`visibleHeaders`)와 카드 셀(`visibleCells`) 및 필요한 청크 번호 목록 `chunkIndex = Math.floor(index / 40)`(overscan ±1청크)을 산출한다.
- **모바일 1줄 Sticky 연도 바:**
  - 상단 글로벌 헤더 바로 아래(`sticky top-[57px]`)에 고정되며, 왼쪽 가로 스와이프 연도 칩(`2026년`, `2025년`, …)으로 원하는 연도 섹션에 즉시 점프하고 오른쪽 버튼으로 현재 보고 있는 연도의 액자 모드를 원클릭 실행한다.
- **캐시 및 중복 요청 방지:**
  - `Map<number, ImageItem[]>` 청크 캐시 + `Set<number>` in-flight 요청 추적 + 빠른 스크롤 시 `requestAnimationFrame` 스로틀링.
  - 아직 로딩 중인 슬롯은 스켈레톤 카드를 렌더링해 레이아웃 흔들림(CLS)을 방지한다.
  - 앨범/연도/태그 필터 변경 시 `scrollTop = 0`, 청크 캐시·in-flight 토큰(요청 세대 번호 `generation`)을 증가시켜 이전 필터의 늦은 응답을 무시한다.

### 6.3 전체화면 액자 롤링 모드 (`PhotoFrameMode.tsx`)
- **진입/종료:** 갤러리 상단 `액자 모드` 버튼 또는 Sticky 연도 바 / 각 연도 섹션 헤더의 `YYYY년 액자` 버튼 클릭 시 오버레이 마운트 + Fullscreen API 요청(`ESC` 또는 닫기 버튼으로 종료, Screen Wake Lock API 지원 브라우저에서는 화면 꺼짐 방지 요청).
- **데이터 소스:** 현재 선택된 필터(전체 / 특정 앨범 / 특정 연도 / 특정 태그 및 조합) 기준으로 `/api/images/ids`를 1회 조회.
- **재생 모드:**
  - `sequential`: 최신순(또는 오래된순) 순환.
  - `random`: `shuffle.ts`의 Fisher-Yates 셔플 큐로 모든 사진을 중복 없이 1회씩 보여준 뒤 재셔플(직전 마지막 사진과 새 큐 첫 사진이 겹치지 않도록 보정).
- **더블 버퍼링 크로스페이드 & 음소거 영상 재생 (`DC-18`):**
  - 화면에 `layerA`, `layerB` 두 개의 미디어 레이어를 겹쳐 배치.
  - 이미지 슬라이드: 다음 사진 URL을 `new Image()`로 프리로드(`decode()` 포함) 완료한 뒤 비활성 레이어에 바인딩하고 `opacity: 0 -> 1` 전환(전환 시간 `1200ms`, 기본 `Fade + Ken Burns`), `intervalSec` 타이머 후 다음 슬라이드로 진행.
  - 영상 슬라이드(`mediaType === 'video'`): `<video muted playsinline autoplay>`로 비활성 레이어에 바인딩해 음소거 자동재생하고, 재생 완료(`ended`) 시 다음 슬라이드로 전환(일시정지 시 `pause()`, 재개 시 `play()`, `error` 시 최대 3회 연속 스킵 후 사용자 안내 토스트). 필터에서 `사진만` 선택 시 사진만 롤링.
  - 프리로드/재생 실패 시 최대 3회 연속 스킵 후 사용자 안내 토스트 표시.
- **컨트롤 HUD:** 마우스/터치 움직임 시 하단 반투명 컨트롤바(재생/일시정지, 이전/다음, 순차/랜덤 토글, 전환 간격 `3s/5s/10s/30s`, 전환 효과 `Fade` / `Fade + Ken Burns`, 캡션·촬영일 표시 토글)가 나타나고 3초 무조작 시 자동 숨김.

### 6.4 클라이언트 동영상 초절약 변환 파이프라인 (`videoTranscode.ts`, `DC-16`)
1. **동적 로드:** `mediabunny`를 동영상 파일 선택 시에만 `import('mediabunny')`로 동적 로드해 초기 갤러리 번들을 늘리지 않는다.
2. **초절약 인코딩 프로파일 (용량 최우선):**
   - 컨테이너: MP4 (`Mp4OutputFormat({ fastStart: 'in-memory' })`, `moov` 앞배치로 즉시 스트리밍 재생).
   - 비디오: H.264(`avc`), 긴 변 최대 `960px`(짝수 정렬, 업스케일 금지), `frameRate: 24`, `bitrate: 650_000`(650 kbps), 회전 메타데이터 자동 정규화.
   - 오디오: AAC `64_000`(64 kbps), 모노(`numberOfChannels: 1`). 구버전 iOS Safari 등 `AudioEncoder` 미지원 브라우저에서는 오디오 트랙을 passthrough(복사)하거나 재인코딩 불가 시 안내 폴백.
   - 크기 상한: 변환 결과 `<= 80 MB` (`VIDEO_MAX_BYTES`), 초과 시 사용자에게 명확한 길이/용량 초과 안내.
3. **촬영일 & 썸네일 추출:**
   - 컨테이너 태그(`creationDate` / QuickTime `mvhd`)에서 촬영 시각 추출(없으면 `hasExifDate = false`).
   - 첫 유효 프레임(예: `0.1s` 또는 `0s`)을 Canvas로 캡처해 `480px` WebP 썸네일(`q=0.75`) 생성.
4. **전역 업로드 큐 연동 (`uploadStore.ts`):**
   - 이미지는 기존 동시성 `3`을 유지하고, 동영상 변환은 모바일 메모리·발열 보호를 위해 **순차(동시성 `1`)** 처리하며 변환 진행률(`0~100%`)과 원본 대비 용량 절감률을 표시한다.

### 6.5 라이트박스 3-슬롯 스와이퍼 (`lightboxSwiper.ts` + `LightboxModal.tsx`, `DC-19`)
- **3-슬롯 윈도우 구조:** 전체 3만 장 DOM을 만들지 않고 `[prevItem, item, nextItem]` 최대 3개 슬롯만 가로 flex 트랙(`w-full shrink-0`)에 배치하고 기준 위치를 `translate3d(-100%, 0, 0)`으로 유지한다. 경계 이동 시 `GalleryView`가 `ensureIndex(idx - 1)`, `ensureIndex(idx)`, `ensureIndex(idx + 1)`로 인접 청크를 선조회한다.
- **`jaSwiper` 핵심 물리 경량 이식 (`lightboxSwiper.ts`):**
  - 터치/마우스 드래그 시 `translate3d` 실시간 추적 및 모바일 수평/수직 방향 잠금(`abs(dx) > abs(dy)`).
  - 첫/마지막 항목 경계 초과 드래그 시 **`1/4` 고무줄 저항감** 적용.
  - 드래그 종료 시 거리 임계치(폭의 20%, `40px~110px` 범위) 또는 **속도 기반 관성(flick)** 으로 이전/다음 스냅 결정.
  - **맥북 트랙패드 수평 휠 스텝 알고리즘**(`WHEEL_SMOOTHING_TIME = 40`, `WHEEL_MIN_SPEED = 6`, `WHEEL_INTENT_RATIO = 1.7`, `WHEEL_GESTURE_GAP = 150`, `WHEEL_RAMP_GUARD = 200`)으로 1 스와이프 = 1 슬라이드 이동 보장.
  - **`dragIgnoreSelector`** (`video, button, input, [data-swiper-ignore]`)로 동영상 컨트롤바·시크바 조작 시 스와이프 시작을 차단.
  - 좌우 화살표 클릭 / 키보드 `ArrowLeft`·`ArrowRight`도 동일한 `280ms cubic-bezier(0.22, 1, 0.36, 1)` 슬라이드 애니메이션 후 3-슬롯 기준 위치로 무음 리셋.
- **동영상 트래픽 절약:** `prev`/`next` 슬롯의 동영상은 MP4를 프리로드하지 않고 WebP 썸네일(`thumbUrl`) + 재생 배지만 표시하며, `current` 슬롯에 도달했을 때만 `<video controls playsinline preload="metadata">`를 마운트한다.

---

## 7. 운영 정책 (Operational Policies)

- **시크릿 & 환경변수 목록:**
  - Secrets (Cloudflare Workers Secrets / 로컬 `pnpm dev` 전용 `.dev.vars`, git 제외): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET`
  - Vars (`wrangler.example.jsonc` → 개인 복사본 `wrangler.jsonc`, git 제외): `BOOTSTRAP_ADMIN_EMAIL`, `APP_ORIGIN` (로컬/프로덕션 OAuth 리다이렉트 기준), 선택 `MAX_STORAGE_BYTES` (기본 `9,500,000,000`)
- **업로드 안전 제한:**
  - 이미지: Worker에서 파일당 `display <= 5MB`, `thumb <= 512KB`, MIME 타입 `image/webp` 매직 바이트(`RIFF....WEBP`) 검증.
  - 동영상: Worker에서 파일당 `video <= 80MB` (`VIDEO_MAX_BYTES`), `thumb <= 512KB`, 첫 청크 ISO BMFF/MP4 `ftyp` 매직 바이트 검증 및 `FixedLengthStream` 기반 O(1) 메모리 R2 스트리밍. 미확정 스테이징 실패 시 `DELETE /api/admin/videos/upload/:id`로 정리.
  - **무료 티어 과금 방지 하드캡:** R2 누적 저장 용량이 안전 한도(`9.5 GB` / `9,500,000,000 bytes`, `MAX_STORAGE_BYTES`로 조정 가능)를 초과하는 업로드는 이미지·동영상 모두 R2 쓰기 전에 `507 STORAGE_LIMIT_EXCEEDED`로 즉시 차단.
  - `caption <= 500자`, `tags <= 20개`(각 30자 이내), `albumName <= 60자`.
- **파괴적 작업 보호:**
  - 이미지 단건/일괄 삭제, 앨범 삭제, 허용 사용자 삭제는 관리자 UI에서 명시적 확인 모달을 거친다.
  - `BOOTSTRAP_ADMIN_EMAIL`은 자기 자신을 삭제하거나 `viewer`로 강등할 수 없다.
- **관측 및 오류 처리:**
  - API 오류는 일관된 JSON 포맷 `{ error: { code, message } }`로 반환한다.
  - R2 업로드 후 D1 쓰기 실패 시 R2 객체를 정리하고 오류를 로깅한다.
