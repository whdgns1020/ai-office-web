#!/usr/bin/env python3
"""390px 모바일 검증 — AI 비서실 대시보드.

로컬에서 릴레이와 정적 서버를 띄운 뒤 실행합니다.

    # 1) 릴레이 (개발용 토큰 로그인)
    cd work/ai-office-relay
    GOOGLE_VERIFY_MODE=dev ALLOWED_EMAILS=you@example.com \
    RELAY_SHARED_KEY=local-relay-key SESSION_SECRET=local-secret \
      uvicorn app.main:app --port 8787

    # 2) 정적 서버
    cd work/ai-office-web
    python3 -m http.server 8788 --bind 127.0.0.1

    # 3) 검증
    python3 tests/mobile_check.py --web http://127.0.0.1:8788 --relay http://127.0.0.1:8787

Google Identity Services는 테스트용 스텁으로 바꿔 끼워 실제 로그인 흐름
(credential -> /api/auth/google -> sessionStorage)까지 확인합니다.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import sys

from playwright.sync_api import sync_playwright

GSI_STUB = """
window.google = { accounts: { id: {
  initialize: function (cfg) { window.__gsiCallback = cfg.callback; window.__gsiClientId = cfg.client_id; },
  renderButton: function (host) {
    var b = document.createElement('button');
    b.type = 'button';
    b.id = 'gsi-stub-button';
    b.textContent = 'Google로 로그인';
    b.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:8px;width:100%;max-width:300px;padding:10px 18px;border:1px solid #dadce0;border-radius:20px;background:#fff;font:600 14px -apple-system,sans-serif;color:#3c4043';
    var g = document.createElement('span');
    g.textContent = 'G';
    g.style.cssText = 'font:800 15px Arial;color:#4285F4';
    b.prepend(g);
    b.addEventListener('click', function () {
      if (window.__gsiCallback) window.__gsiCallback({ credential: 'dev:allowed@example.com' });
    });
    host.innerHTML = '';
    host.appendChild(b);
  },
  disableAutoSelect: function () {}
}}};
"""

OVERFLOW_JS = """
() => {
  const vw = window.innerWidth;
  const offenders = [];
  document.querySelectorAll('body *').forEach((node) => {
    const rect = node.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const style = getComputedStyle(node);
    if (style.visibility === 'hidden' || style.display === 'none') return;
    if (rect.right > vw + 0.5 || rect.left < -0.5) {
      offenders.push({
        tag: node.tagName.toLowerCase(),
        cls: String(node.className || '').slice(0, 48),
        left: Math.round(rect.left * 10) / 10,
        right: Math.round(rect.right * 10) / 10,
      });
    }
  });
  return {
    viewport: vw,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    horizontalScroll: (document.documentElement.scrollWidth > vw + 0.5) ||
                      (document.body.scrollWidth > vw + 0.5) ||
                      (window.scrollX > 0),
    offenderCount: offenders.length,
    offenders: offenders.slice(0, 10),
  };
}
"""


def check(label: str, ok: bool, detail: str = "") -> dict:
    status = "PASS" if ok else "FAIL"
    print(f"[{status}] {label}{(' — ' + detail) if detail else ''}")
    return {"label": label, "ok": bool(ok), "detail": detail}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--web", default="http://127.0.0.1:8788")
    parser.add_argument("--relay", default="http://127.0.0.1:8787")
    parser.add_argument("--email", default="allowed@example.com")
    parser.add_argument("--out", default=str(pathlib.Path(__file__).parent / "screenshots"))
    args = parser.parse_args()

    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    config_js = (
        "window.AI_OFFICE_CONFIG = {GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',"
        f" RELAY_BASE_URL: '{args.relay}'}};"
    )
    results: list[dict] = []
    console_errors: list[str] = []

    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        context = browser.new_context(
            viewport={"width": 390, "height": 844},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
            locale="ko-KR",
        )
        page = context.new_page()
        page.on("pageerror", lambda exc: console_errors.append(f"pageerror: {exc}"))
        page.on(
            "console",
            lambda msg: console_errors.append(f"console.{msg.type}: {msg.text}")
            if msg.type == "error" and "401 (Unauthorized)" not in msg.text
            else None,
        )

        page.route("**/config.js", lambda route: route.fulfill(
            content_type="application/javascript", body=config_js))
        page.route("https://accounts.google.com/gsi/client", lambda route: route.fulfill(
            content_type="application/javascript", body=GSI_STUB))

        page.goto(args.web, wait_until="networkidle")

        # ── 로그인 게이트 ────────────────────────────────────────
        results.append(check("로그인 게이트가 먼저 보임", page.is_visible("#login-screen")))
        results.append(check("앱 화면은 숨겨져 있음", page.is_hidden("#app-screen")))
        page.wait_for_selector("#gsi-stub-button", timeout=8000)
        page.screenshot(path=str(out / "01-login-390.png"), full_page=False)

        page.click("#gsi-stub-button")
        page.wait_for_selector("#app-screen", state="visible", timeout=8000)
        page.wait_for_timeout(600)

        session = page.evaluate("() => sessionStorage.getItem('ai_office_session')")
        local_keys = page.evaluate("() => localStorage.length")
        results.append(check("세션 토큰이 sessionStorage에만 저장됨",
                             bool(session) and local_keys == 0,
                             f"sessionStorage={'yes' if session else 'no'}, localStorage={local_keys} keys"))
        results.append(check("로그인 후 이메일 표시",
                             args.email in (page.text_content("#me-email") or "")))

        # ── 비서실 지시 탭 ──────────────────────────────────────
        page.wait_for_selector(".office-item", timeout=8000)
        office_count = page.locator(".office-item").count()
        shots = page.evaluate(OVERFLOW_JS)
        page.screenshot(path=str(out / "02-office-390.png"))
        results.append(check("비서실 지시 카드 렌더", office_count > 0, f"{office_count}개"))
        results.append(check("390px 가로 스크롤 없음 (지시 탭)",
                             shots["docScrollWidth"] <= 390 and not shots["horizontalScroll"],
                             f"scrollWidth={shots['docScrollWidth']}, 넘친 요소={shots['offenderCount']}"))

        # ── 채팅방 탭 ───────────────────────────────────────────
        page.click("#tab-btn-room")
        page.wait_for_timeout(700)
        page.wait_for_selector(".bubble", timeout=8000)
        room = page.evaluate(OVERFLOW_JS)
        page.screenshot(path=str(out / "03-room-meeting-390.png"))

        badges = page.locator(".relay").count()
        mine = page.locator(".msg.me").count()
        muse = page.locator(".msg.muse").count()
        pickle = page.locator(".msg.pickle").count()
        status_text = page.text_content("#room-status") or ""
        results.append(check("채팅방 가로 스크롤 없음",
                             room["docScrollWidth"] <= 390 and not room["horizontalScroll"],
                             f"scrollWidth={room['docScrollWidth']}, 넘친 요소={room['offenderCount']}"))
        results.append(check("3인 말풍선 구분", mine > 0 and muse > 0 and pickle > 0,
                             f"나 {mine} · 뮤즈 {muse} · 피클 {pickle}"))
        results.append(check("회의 중계문이 가운데 배지로 접힘", badges >= 1, f"배지 {badges}개"))
        results.append(check("1턴 머리말이 아닌 주제 원문 표시",
                             "[자동 회의" not in page.inner_text("#room-list")))
        badge_text = page.locator(".relay span").first.text_content() if badges else ""
        results.append(check("배지 문구 형식", "🤝 회의" in (badge_text or "") and "에게" in (badge_text or ""),
                             (badge_text or "").strip()))
        results.append(check("상태줄에 다음 답변 대기 표시", "기다려요" in status_text, status_text.strip()))

        my_bubble_bg = page.evaluate(
            "() => getComputedStyle(document.querySelector('.msg.me .bubble')).backgroundColor")
        results.append(check("내 말풍선 #FEE500", my_bubble_bg.replace(" ", "") == "rgb(254,229,0)",
                             my_bubble_bg))

        # ── 1회 질문 / 자동 회의 토글 ───────────────────────────
        results.append(check("처음엔 턴 알약 숨김", page.is_hidden("#turn-pills")))
        page.click(".mode[data-mode='meeting']")
        page.wait_for_timeout(250)
        pills_visible = page.is_visible("#turn-pills")
        active_pill = page.inner_text(".pill.is-active") if pills_visible else ""
        placeholder = page.get_attribute("#room-input", "placeholder") or ""
        hint = page.text_content("#room-hint") or ""
        page.screenshot(path=str(out / "04-room-meeting-mode-390.png"))
        results.append(check("회의 켜면 4·6·8턴 알약 표시", pills_visible))
        results.append(check("기본 4턴 선택", active_pill.strip() == "4턴", active_pill.strip()))
        results.append(check("회의 모드 안내·placeholder 변경",
                             "회의" in placeholder and "턴" in hint, placeholder.strip()))

        page.click(".pill[data-turns='6']")
        page.wait_for_timeout(200)
        stored = page.evaluate("() => sessionStorage.getItem('ai_office_meeting_turns')")
        hint6 = page.text_content("#room-hint") or ""
        results.append(check("6턴 선택이 sessionStorage에 저장", str(stored) == "6", f"저장값={stored}"))
        results.append(check("6턴 선택이 안내 문구에 반영", "6턴" in hint6, hint6.strip()))

        # 회의 시작 -> 내 말풍선 + 회의 배지 + 타이핑 표시
        page.fill("#room-input", "다음 주 업로드 계획을 두 사람이 나눠서 정리해 줘")
        page.click("#room-send")
        page.wait_for_timeout(1200)
        new_badge = page.locator(".chip", has_text="회의 1/6").count()
        typing = page.locator(".typing").count()
        page.wait_for_timeout(1700)  # 토스트가 사라진 뒤 깨끗한 화면으로 촬영
        page.screenshot(path=str(out / "05-room-meeting-sent-390.png"))
        results.append(check("보낸 회의 메시지에 회의 1/6 배지", new_badge >= 1, f"{new_badge}개"))
        results.append(check("답변 대기 타이핑 표시", typing >= 1, f"{typing}개"))
        after_send = page.evaluate(OVERFLOW_JS)
        results.append(check("메시지 전송 후에도 가로 스크롤 없음",
                             after_send["docScrollWidth"] <= 390 and not after_send["horizontalScroll"],
                             f"scrollWidth={after_send['docScrollWidth']}"))

        # ── 정리 · 되돌리기(화면에서만) ─────────────────────────
        page.click("#room-clear")
        page.wait_for_timeout(400)
        cleared_empty = page.is_visible("#room-empty")
        page.screenshot(path=str(out / "06-room-cleared-390.png"))
        page.click("#room-undo")
        page.wait_for_timeout(500)
        restored = page.locator(".bubble").count()
        results.append(check("정리하면 화면이 비워짐", cleared_empty))
        results.append(check("되돌리기로 대화 복원", restored > 0, f"말풍선 {restored}개"))

        # ── 360px 좁은 화면(새 컨텍스트로 정확히 렌더) ──────────
        session_json = page.evaluate("() => sessionStorage.getItem('ai_office_session')")
        narrow_context = browser.new_context(
            viewport={"width": 360, "height": 780},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
            locale="ko-KR",
        )
        narrow_page = narrow_context.new_page()
        narrow_page.route("**/config.js", lambda route: route.fulfill(
            content_type="application/javascript", body=config_js))
        narrow_page.route("https://accounts.google.com/gsi/client", lambda route: route.fulfill(
            content_type="application/javascript", body=GSI_STUB))
        narrow_page.goto(args.web, wait_until="networkidle")
        narrow_page.evaluate(
            "(s) => sessionStorage.setItem('ai_office_session', s)", session_json)
        narrow_page.reload(wait_until="networkidle")
        narrow_page.wait_for_selector("#app-screen", state="visible", timeout=8000)
        narrow_page.click("#tab-btn-room")
        narrow_page.wait_for_timeout(800)
        narrow = narrow_page.evaluate(OVERFLOW_JS)
        narrow_geometry = narrow_page.evaluate("""() => {
          const hint = document.querySelector('#room-hint');
          const composer = document.querySelector('.composer');
          return {vh: window.innerHeight, hintBottom: Math.round(hint.getBoundingClientRect().bottom),
                  composerBottom: Math.round(composer.getBoundingClientRect().bottom)};
        }""")
        narrow_page.screenshot(path=str(out / "07-room-360.png"))
        narrow_context.close()
        results.append(check("360px에서도 가로 스크롤 없음",
                             narrow["docScrollWidth"] <= 360 and not narrow["horizontalScroll"],
                             f"scrollWidth={narrow['docScrollWidth']}, 넘친 요소={narrow['offenderCount']}"))
        results.append(check("360px 입력창·안내줄이 화면 안에 들어옴",
                             narrow_geometry["composerBottom"] <= narrow_geometry["vh"]
                             and narrow_geometry["hintBottom"] <= narrow_geometry["vh"],
                             f"vh={narrow_geometry['vh']}, composerBottom={narrow_geometry['composerBottom']}, hintBottom={narrow_geometry['hintBottom']}"))

        page.bring_to_front()
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(600)
        results.append(check("새로고침해도 세션 유지", page.is_visible("#app-screen")))
        page.click("#tab-btn-office")
        page.wait_for_timeout(400)
        page.screenshot(path=str(out / "08-office-after-reload-390.png"))

        # ── 401 -> 로그인 화면 복귀 ─────────────────────────────
        page.evaluate(
            "() => sessionStorage.setItem('ai_office_session',"
            " JSON.stringify({token:'broken.token', email:'x@y.z', expiresAt: Date.now()+86400000}))"
        )
        page.reload(wait_until="domcontentloaded")
        page.wait_for_timeout(1500)
        back_to_login = page.is_visible("#login-screen")
        err_text = page.text_content("#login-error") or ""
        results.append(check("401 응답이면 로그인 화면으로 복귀", back_to_login, err_text.strip()))

        broken = page.evaluate("() => sessionStorage.getItem('ai_office_session')")
        results.append(check("만료 세션은 지워짐", broken is None))

        context.close()
        browser.close()

    real_errors = [e for e in console_errors if "favicon" not in e]
    results.append(check("콘솔 오류 없음", not real_errors, "; ".join(real_errors[:3])))

    passed = sum(1 for r in results if r["ok"])
    summary = {"passed": passed, "total": len(results), "screenshots": str(out), "checks": results}
    (out / "report.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
