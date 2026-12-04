# r2album 요구사항 명세서 (REQUIREMENTS)

> **문서 위치 및 코드 범위**
> - Canonical 문서 위치: `docs/` (`REQUIREMENTS.md`, `DESIGN.md`, `IMPLEMENT.md`, `MANUAL_TEST_CHECKLIST.md`)
> - 대상 저장소: `r2album` (`https://github.com/superlucky84/r2album`)
> - 적용 코드 범위: 전체 애플리케이션 (`src/client/` Lithent CSR SPA, `src/worker/` Cloudflare Workers API, `migrations/` D1 SQL 마이그레이션, `wrangler.example.jsonc` / 로컬 `wrangler.jsonc`)
> - 상태 표기 원칙: **확정 요구사항(Confirmed)** 과 **미확정/추정 항목(`TBD`)** 을 명확히 구분합니다.

---

## 1. 프로젝트 개요 및 목표

`r2album`은 **Cloudflare R2(월 10GB 무료 티어, 송신 트래픽 무료)** 를 저장소로 활용해 최대한 많은 개인/가족 사진을 보관하고, **Google OAuth 로그인**을 통해 허가된 사용자만 갤러리와 **디지털 액자 롤링 모드**로 감상할 수 있는 프라이빗 클라우드 앨범 웹 애플리케이션입니다.

### 핵심 목표
1. **초저비용·무관리 운영:** Cloudflare Workers 올인원(Static Assets + Worker API + R2 + D1)으로 서버 관리 없이 무료 티어 중심 운영.
2. **저장 효율 극대화:** 브라우저에서 EXIF 촬영일을 보존 추출한 뒤 WebP 표시용 + WebP 썸네일로 변환 업로드하여 10GB 무료 용량에 **약 30,000장 이상** 수납.
3. **쾌적한 대량 감상 경험:** Virtual Scroll + 구간별 Lazy Fetch로 수만 장 환경에서도 가볍게 탐색하고, 전체화면 액자 롤링 모드로 부드럽게 감상.
4. **명확한 권한 제어:** Google OAuth 직접 구현 + `admin` / `viewer` 역할 분리 + Private R2 보호.

---

## 2. 확정 요구사항 (Confirmed Requirements)

| ID | 분류 | 요구사항 | 상태 |
|---|---|---|---|
| `RQ-1` | 인프라/배포 | **Cloudflare Workers 올인원 구조**로 배포한다. CSR SPA 정적 에셋(Static Assets)과 API Worker를 단일 도메인에서 제공하고, 미디어는 Private R2, 메타데이터는 D1(SQLite)에 저장한다. | Confirmed |
| `RQ-2` | 프론트엔드 | 프론트엔드는 **`lithent` (Vite + TypeScript + Tailwind CSS)** 기반 CSR SPA로 구현한다. `lithent` 클로저 컴포넌트 규약(`mount`/`lmount` 모드 일관성, 리스트 `key`, `lithent/test`)을 준수한다. | Confirmed |
| `RQ-3` | 인증/권한 | **Google OAuth 2.0**을 직접 구현한다. 허용된 사용자만 접근 가능하며 역할을 **`admin`**(업로드·편집·삭제·관리자 페이지)과 **`viewer`**(갤러리·라이트박스·액자 모드 열람 전용)로 분리한다. | Confirmed |
| `RQ-4` | 보안 | R2 버킷은 **Private**으로 유지하며 퍼블릭 접근을 허용하지 않는다. 로그인 세션 검증 없이 이미지 바이너리나 메타데이터 API에 접근할 수 없으며, R2/OAuth 비밀키는 클라이언트에 절대 노출하지 않는다. | Confirmed |
| `RQ-5` | 이미지 최적화 | 업로드 시 브라우저에서 이미지의 **EXIF 촬영일 및 회전 방향**을 먼저 추출한 뒤, 원본 대신 **표시용 WebP(최대 2048px)** 와 **썸네일 WebP(최대 480px)** 두 가지 파생본을 생성해 R2에 저장한다. | Confirmed |
| `RQ-6` | 정렬 | 갤러리 기본 정렬은 **EXIF 촬영일 우선 최신순(내림차순)** 으로 한다. EXIF 촬영일이 없거나 파싱 불가한 이미지는 **업로드 시각**을 정렬 기준 시각으로 사용한다. | Confirmed |
| `RQ-7` | 분류/메타데이터 | 각 이미지는 **앨범(단일 또는 미분류)**, **태그(복수)**, **캡션(자유 텍스트)** 메타데이터를 가질 수 있으며, 갤러리에서 앨범 및 태그 기준으로 필터링할 수 있다. | Confirmed |
| `RQ-8` | 갤러리/가상스크롤 | 프론트 메인 화면은 최신순 썸네일 그리드로 표시한다. **Virtual Scroll**을 적용해 전체 개수 기반 스크롤 영역을 계산하고, **현재 뷰포트에 필요한 인덱스 구간의 데이터만 그때그때 API로 fetch**하고 메모리 캐싱한다. 연도별 섹션 헤더와 모바일 1줄 Sticky 연도 바를 제공한다. | Confirmed |
| `RQ-9` | 상세 보기 | 썸네일을 클릭하면 라이트박스(상세 보기)에서 표시용 고화질 WebP 이미지, 촬영일/업로드일, 앨범, 태그, 캡션을 확인하고 이전/다음 이미지로 이동할 수 있다. | Confirmed |
| `RQ-10` | 액자 롤링 모드 | 기본 갤러리 화면의 **`액자 모드` 버튼** 또는 **연도별 `YYYY년 액자` 버튼**으로 전체화면 롤링 모드에 진입한다. 다음 이미지를 사전 로드(preload)한 뒤 부드러운 **Fade 전환(및 선택적 Ken Burns 효과)** 으로 표시하며, **순차 / 중복 없는 랜덤 셔플**, **전환 간격(예: 3s/5s/10s/30s)**, **일시정지/재개**, **현재 필터(전체/앨범/연도/태그) 범위 재생**을 지원한다. | Confirmed |
| `RQ-11` | 관리자 페이지 | `admin` 권한 전용 **`/admin` 페이지**를 제공한다. 드래그 앤 드롭 다중 이미지 업로드(클라이언트 리사이징·업로드 진행률 표시), 업로드 시 기본 앨범/태그 지정, 이미지 메타데이터(앨범·태그·캡션·촬영일) 수정, 다중 선택 일괄 앨범 이동·일괄 촬영일 설정·일괄 태그 추가/제거, 이미지 삭제(R2 객체 + D1 레코드 동시 삭제), 9.5 GB 무료 티어 보호 하드캡을 지원한다. | Confirmed |
| `RQ-12` | 가입 신청/승인 | 미등록 Google 계정이 로그인을 시도하면 자동으로 **가입 신청(`pending`)** 으로 접수하고 세션은 발급하지 않은 채 승인 대기 안내 화면을 표시한다. 관리자는 `/admin`에서 대기 목록(이름·이메일·신청일시)을 보고 **승인(`viewer`/`admin`)** 또는 **거절(`rejected`)** 처리할 수 있다. | Confirmed |
| `RQ-13` | 연도별 그룹/액자 | 갤러리는 브라우저 타임존 기준으로 사진을 **연도별 섹션**으로 묶어 표시하고, 스크롤 시 상단에 고정되는 **모바일 1줄 슬림 Sticky 연도 바**(가로 스크롤 연도 바로가기 칩 + 현재 연도 액자 버튼)와 필터바 **연도 선택**을 제공한다. | Confirmed |
| `RQ-14` | 대량 관리/촬영일 보정 | 관리자 이미지 목록에서 페이지당 표시 개수(`40`/`100`/`200`/`500`장)를 선택하고 **촬영일 없음만 보기(`hasExifDate=false`)** 필터로 EXIF 누락 사진을 모아 최대 500건까지 일괄 촬영일 설정·앨범 이동·태그 추가/제거(원클릭 제거 칩 포함)·삭제를 수행할 수 있다. | Confirmed |
| `RQ-15` | 백그라운드 업로드/보호 | 대량 업로드 큐를 앱 전역 스토어로 관리해 업로드 도중 갤러리나 다른 관리자 탭으로 이동해도 끊김 없이 계속 업로드되며, 상단 헤더 진행 배지·모바일 자동 Screen Wake Lock·`beforeunload` 이탈 경고·R2 `9.5 GB` 업로드 하드캡(`507`)을 제공한다. | Confirmed |
| `RQ-16` | 동영상 초절약 업로드/재생 | 스마트폰(iPhone/Galaxy) 및 데스크톱에서 촬영한 동영상(몇 분 길이 포함)을 브라우저에서 **용량 최우선 초절약 프리셋(MP4 H.264 + AAC `faststart`, 긴 변 최대 960px / 540p, 24fps, 비디오 ~650 kbps, 오디오 64 kbps 모노, 분당 ~5.5 MB, 변환 후 최대 80 MB)** 으로 압축하고 촬영일·첫 프레임 WebP 썸네일을 추출해 업로드한다. Private R2에서 **HTTP `Range` (`206 Partial Content`)** 스트리밍으로 재생하며 기존 9.5 GB 하드캡·삭제 정합성에 통합한다. | Confirmed |
| `RQ-17` | 미디어 필터 & 액자 영상 | 갤러리 필터바와 조회 API에 **미디어 타입 필터(`전체` / `사진만` / `동영상만`)** 를 제공해 영상을 제외하고 사진만 열람·액자 재생할 수 있다. **액자 모드**는 필터 범위에 영상이 포함된 경우 **음소거(`muted playsinline`) 자동재생** 후 재생 종료 시 다음 슬라이드로 전환한다. | Confirmed |
| `RQ-18` | 라이트박스 스와이퍼 모션 | 라이트박스 상세 보기에서 화살표·키보드·모바일 터치 드래그·맥북 트랙패드 수평 휠로 이전/다음 미디어를 넘길 때 **3-슬롯(`[prev, current, next]`) 슬라이드 전환 모션**(실시간 드래그 추적, 끝단 1/4 고무줄 저항, 속도 기반 관성 flick, 영상 컨트롤 드래그 보호)을 제공한다. 전체 목록을 로드하지 않고 기존 가상 스크롤 청크 캐시와 인접 3슬롯 지연 로딩을 그대로 유지한다. | Confirmed |

---

## 3. 제약 조건 및 가정 (Constraints & Assumptions)

### 제약 조건
- **무료 티어 예산:** Cloudflare R2 Standard 월 10GB 저장, 월 100만 Class A / 1,000만 Class B 요청, Workers 무료 플랜(일 10만 요청), D1 무료 플랜 범위 내에서 개인/가족 용도로 안정 동작해야 한다.
- **브라우저 호환성:** 최신 데스크톱/모바일 브라우저(Chrome, Safari, Edge, Firefox)에서 WebP 인코딩(`HTMLCanvasElement.toBlob('image/webp')` 또는 `OffscreenCanvas`)과 Fullscreen API가 동작해야 한다.
- **비밀 정보 관리:** `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET` 등 모든 시크릿은 Cloudflare Workers Secrets(`.dev.vars` 로컬 전용, `.gitignore` 등록)로만 관리하며 git에 커밋하지 않는다.
- **프레임워크 기준:** 로컬 참고 저장소(`/Users/n250109005/project/lithent`, `lithent` v1.26.x / `createLithent/basic`)의 Vite 8 + `@lithent/lithent-vite` + Tailwind CSS v4 구성을 기준으로 한다.

### 가정 및 참고 사항
- **HEIC/HEIF 파일 지원 범위:** Safari는 HEIC 디코딩을 네이티브 지원하지만 Chrome/Firefox 데스크톱에서는 브라우저 내 디코딩이 제한될 수 있다. 1차(MVP)는 브라우저 네이티브 디코딩 가능 포맷(JPEG, PNG, WebP, GIF 정지컷, Safari HEIC)을 기본 지원하고 미지원 포맷은 명확한 오류 메시지로 안내한다.

### 추가 확정 결정 반영
- **허용 사용자 관리 (`DC-3` 확정):** `BOOTSTRAP_ADMIN_EMAIL` 환경변수(최초 관리자) + D1 `allowed_users` 테이블 + `/admin` UI로 재배포 없이 `admin`/`viewer` 이메일을 관리한다.
- **업로드 전송 경로 (`DC-5` 확정):** 브라우저 WebP 변환본(~300KB/장)을 Worker R2 네이티브 바인딩(`POST /api/admin/images`)으로 동시성 3 큐 업로드한다.
- **로컬 개발 서버 구성 (`DC-10` 확정):** `vite`(프론트 HMR + `/api`, `/auth` 프록시)와 `wrangler dev`(로컬 Worker + D1/R2 에뮬레이션)를 병행 실행하고, 배포 시 단일 Worker로 통합한다.

---

## 4. 비목표 (Non-Goals)

1차(MVP) 범위에서 의도적으로 제외하는 항목입니다.
- 원본 RAW/무손실 이미지 및 원본 4K/무압축 동영상 파일 영구 보관·원본 다운로드 기능 (`RQ-5`, `RQ-16`에 따라 용량 최적화 우선).
- 서버사이드(FFmpeg 등) 동영상 트랜스코딩 파이프라인 운영 (Cloudflare Workers 무관리 무료 티어 유지, 브라우저 클라이언트 변환 사용).
- 비로그인 외부 사용자용 퍼블릭 공유 링크 발급.
- SSR(Server-Side Rendering) 및 SEO 최적화 (비공개 인증 앱이므로 불필요).
- AI 자동 태깅, 얼굴 인식, 위치(GPS) 지도 뷰.
- 다중 테넌트(누구나 가입해 독립 갤러리를 만드는 공개 SaaS 형태).

---

## 5. 데이터 및 마이그레이션 고려사항

- **스키마 마이그레이션:** D1 스키마는 버전이 매겨진 SQL 마이그레이션 파일(`migrations/0001_init.sql`, `0002_user_approval.sql`, `0003_video_support.sql` 등)로 관리한다. 기존 `images` 레코드는 `0003_video_support.sql` 적용 시 기본값 `media_type = 'image'`, `duration_ms = 0`, `mime_type = 'image/webp'`로 무중단 호환된다.
- **R2–D1 정합성:**
  - 업로드 시 R2 저장 성공 후 D1 insert가 실패하면 방금 올린 R2 객체(표시용 + 썸네일)를 즉시 롤백 삭제한다.
  - 이미지 삭제 시 D1 레코드와 R2 객체 2개(표시용 + 썸네일)를 함께 제거하며, 삭제 전 관리자 확인 프롬프트를 필수로 거친다.
- **저장 용량 가시성:** D1에 각 이미지의 `display_bytes`와 `thumb_bytes`를 기록해 `/admin`에서 현재 총 저장 이미지 수와 추정 사용 용량(예: `1.42 GB / 10 GB`)을 실시간으로 확인할 수 있게 한다.
