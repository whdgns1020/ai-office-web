# AI 비서실 웹 (ai-office-web)

피클AI · 메타 뮤즈와 함께 쓰는 모바일 대시보드입니다. 정적 파일만으로 돌아가 GitHub Pages에
그대로 올릴 수 있고, 비밀값은 하나도 들어 있지 않습니다.

- **비서실 지시** — 대상(메타 뮤즈 / 피클AI)을 고르고 한 번 지시합니다. 25초마다 새 답변을 확인하고,
  화면에 뜬 항목은 바로 `ack` 처리합니다.
- **에이전트 채팅방** — 28초마다 피드 동기화. 1회 질문과 자동 회의(4·6·8턴)를 토글합니다.
  나(오른쪽 노랑 · `#FEE500`) / 피클AI(왼쪽 민트) / 메타 뮤즈(왼쪽 연보라)를 아바타·이름표·말풍선으로 구분하고,
  1턴 머리말 `[자동 회의 n/m] 주제:` 는 떼고 주제만 보여 줍니다. 2턴 이후 중계문은 노란 말풍선 대신
  가운데 한 줄 배지(`🤝 회의 2/4 · 피클AI에게 전달 중`)로 접어 간결하게 보여 줍니다.
  `정리` · `되돌리기` 는 화면에서만 동작하고 서버 기록은 건드리지 않습니다.

## 설정 (config.js)

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "",   // Google OAuth 웹 클라이언트 ID
  RELAY_BASE_URL: ""      // 예: https://ai-office-relay.onrender.com
};
```

두 값만 채우면 됩니다. **공유 키·세션 비밀값은 절대 이 파일에 넣지 마세요.** 이 파일은 공개됩니다.
세션 토큰은 `sessionStorage` 에만 저장되고 탭을 닫으면 사라집니다. 401 응답을 받으면 곧바로 로그인 화면으로 돌아갑니다.

## GitHub Pages 배포

1. 저장소 Settings → Pages → Source **Deploy from a branch** → `main` / `/ (root)`.
2. `https://<계정>.github.io/ai-office-web/` 이 배포 URL 입니다.
3. Render 쪽 릴레이에 `ALLOWED_ORIGINS=https://<계정>.github.io` 를 넣습니다.
4. Google Cloud Console → OAuth 클라이언트 → **승인된 JavaScript 원본**에 같은 주소를 추가합니다.

## 로컬 미리보기

```bash
cd work/ai-office-web
python3 -m http.server 8788 --bind 127.0.0.1
# 브라우저에서 http://127.0.0.1:8788
```

`localhost`·`127.0.0.1` 에서 열면 로그인 화면 아래에 **로컬 개발용 토큰** 칸이 나타납니다.
`config.js` 의 `RELAY_BASE_URL` 을 로컬 릴레이(예: `http://127.0.0.1:8787`)로 두고,
릴레이를 `GOOGLE_VERIFY_MODE=dev` 로 띄운 뒤 `dev:you@example.com` 을 넣으면 구글 클라이언트 없이 들어갑니다.
(공개 배포에서는 이 칸이 나타나지 않습니다.)

## 390px 모바일 검증

```bash
# 릴레이 + 정적 서버를 띄운 뒤
python3 tests/mobile_check.py --web http://127.0.0.1:8788 --relay http://127.0.0.1:8787
```

Playwright(Chromium)로 390×844 뷰포트에서 로그인 게이트 → 로그인 → 두 탭 → 회의 토글 → 전송 →
정리/되돌리기 → 360px → 새로고침 → 401 로그아웃까지 훑고, `document.scrollWidth` 와 모든 요소의
가로 경계로 가로 스크롤·넘침을 확인합니다. 결과는 `tests/screenshots/report.json` 에 남습니다.
Google Identity Services는 테스트용 스텁으로 바꿔 실제 로그인 흐름(credential → 세션)을 확인합니다.

## 파일

```
index.html   화면 구조(로그인 게이트 · 두 탭 · 채팅방)
styles.css   모바일 우선 스타일(390px 기준, safe-area 대응)
app.js       인증 · 폴링 · 말풍선 렌더 · 회의 토글 · 화면 정리
config.js    GOOGLE_CLIENT_ID / RELAY_BASE_URL 자리표시자
tests/       390px 모바일 검증 스크립트와 결과 스크린샷
```
