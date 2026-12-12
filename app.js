/* AI 비서실 · 피클 × 메타 뮤즈 — 대시보드
 *
 * 정적 페이지입니다. 비밀값은 여기에 두지 않습니다.
 * Google 로그인으로 받은 세션 토큰은 sessionStorage에만 저장합니다.
 */
(function () {
  'use strict';

  const CFG = window.AI_OFFICE_CONFIG || {};
  const BASE = String(CFG.RELAY_BASE_URL || '').trim().replace(/\/+$/, '');
  const PREFIX = '/api/agent-chat';
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname);

  const POLL_MS = { office: 25000, room: 28000 };
  const MAX_TURNS = [4, 6, 8];
  const KEYS = {
    session: 'ai_office_session',
    turns: 'ai_office_meeting_turns',
    cleared: 'ai_office_cleared_at',
    undo: 'ai_office_undo_stack',
    tab: 'ai_office_tab',
  };

  const PEOPLE = {
    me: { name: '나', avatar: '🙂', cls: 'me' },
    muse: { name: '메타 뮤즈', avatar: '✨', cls: 'muse', source: 'web' },
    pickle: { name: '피클AI', avatar: '🥒', cls: 'pickle', source: 'pickle' },
  };

  const state = {
    session: null,
    tab: 'office',
    officeTarget: 'muse',
    mode: 'single',
    meetingTurns: 4,
    feed: [],
    clearedAt: null,
    undoStack: [],
    sending: false,
    offline: false,
    timers: { office: null, room: null },
  };

  const $ = (id) => document.getElementById(id);

  /* ── 작은 도구들 ─────────────────────────────────────────────── */

  function readStore(key, fallback) {
    try {
      const raw = sessionStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (err) {
      return fallback;
    }
  }

  function writeStore(key, value) {
    try {
      if (value === null || value === undefined) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      /* sessionStorage가 막힌 환경은 조용히 넘어갑니다 */
    }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function fmtTime(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  function toast(message) {
    const box = $('toast');
    box.textContent = message;
    box.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => {
      box.hidden = true;
    }, 2600);
  }

  /* ── 회의 머리말 파싱 ────────────────────────────────────────── */
  // 서버가 만든 "[자동 회의 2/4] 주제" 머리말을 떼고 주제·본문만 남깁니다.
  const HEADER_RE = /^\[자동\s*회의\s*(\d+)\s*\/\s*(\d+)\]\s*/;

  function parseMessage(item) {
    const raw = String(item.message || '');
    const firstLineEnd = raw.indexOf('\n');
    const firstLine = firstLineEnd === -1 ? raw : raw.slice(0, firstLineEnd);
    const match = firstLine.match(HEADER_RE);
    if (!match) return { meeting: false, turn: 0, max: 0, head: '', body: raw.trim() };

    const turn = Number(match[1]);
    const max = Number(match[2]);
    const head = firstLine.replace(HEADER_RE, '').replace(/[\s:：]+$/, '');
    let body = (firstLineEnd === -1 ? '' : raw.slice(firstLineEnd + 1)).trim();
    // 다음 턴으로 넘어갈 때 붙는 "직전 답변:" 인용은 사람이 읽는 대화가 아니므로 접습니다.
    body = body.split(/\n\s*직전 답변:/)[0].trim();
    if (!body) body = head || item.topic || '';
    return { meeting: true, turn, max, head, body };
  }

  function targetOf(source) {
    return source === 'pickle' ? PEOPLE.pickle : PEOPLE.muse;
  }

  /* ── API ─────────────────────────────────────────────────────── */

  function apiUrl(path) {
    return BASE + path;
  }

  async function api(path, options) {
    const opts = options || {};
    if (!BASE) throw new Error('config.js의 RELAY_BASE_URL이 비어 있어요');
    const headers = { Accept: 'application/json' };
    if (opts.auth !== false && state.session) {
      headers.Authorization = `Bearer ${state.session.token}`;
    }
    const init = { method: opts.method || 'GET', headers: headers };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }

    let response;
    try {
      response = await fetch(apiUrl(path), init);
    } catch (err) {
      state.offline = true;
      throw new Error('서버에 연결하지 못했어요 (잠시 뒤 다시 시도합니다)');
    }
    state.offline = false;

    if (response.status === 401 && opts.auth !== false) {
      logout('세션이 만료됐어요. 다시 로그인해 주세요.');
      throw new Error('unauthorized');
    }

    let data = {};
    try {
      data = await response.json();
    } catch (err) {
      data = {};
    }

    if (!response.ok) {
      let detail = data && data.detail;
      if (Array.isArray(detail)) {
        detail = detail.map((d) => d.msg || d.type || '잘못된 요청').join(', ');
      }
      if (response.status === 429) {
        const after = response.headers.get('Retry-After');
        throw new Error(`요청이 너무 많아요${after ? ` · ${after}초 뒤 다시` : ''}`);
      }
      const error = new Error(detail || `요청 실패 (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  /* ── 로그인 게이트 ───────────────────────────────────────────── */

  function readSession() {
    const session = readStore(KEYS.session, null);
    if (!session || !session.token) return null;
    if (session.expiresAt && Date.now() > session.expiresAt) return null;
    return session;
  }

  function saveSession(payload) {
    const session = {
      token: payload.session_token,
      email: payload.email,
      expiresAt: Date.now() + Number(payload.expires_in || 86400) * 1000,
    };
    state.session = session;
    writeStore(KEYS.session, session);
    return session;
  }

  function showLogin(message) {
    $('app-screen').hidden = true;
    $('login-screen').hidden = false;
    if (message) {
      const box = $('login-error');
      box.textContent = message;
      box.hidden = false;
    }
    renderGoogleButton();
  }

  function logout(message) {
    state.session = null;
    writeStore(KEYS.session, null);
    stopPolling();
    state.feed = [];
    if (window.google && google.accounts && google.accounts.id) {
      try {
        google.accounts.id.disableAutoSelect();
      } catch (err) {
        /* noop */
      }
    }
    showLogin(message || '');
  }

  function loginNote(text) {
    const note = $('login-note');
    note.textContent = text;
    note.hidden = !text;
  }

  let googleRendered = false;

  function renderGoogleButton() {
    if (googleRendered) return;
    const host = $('google-button');
    if (!CFG.GOOGLE_CLIENT_ID) {
      loginNote('config.js의 GOOGLE_CLIENT_ID를 채우면 구글 로그인 버튼이 나타납니다.');
      return;
    }
    if (!BASE) {
      loginNote('config.js의 RELAY_BASE_URL(릴레이 주소)을 채워 주세요.');
      return;
    }
    if (!(window.google && google.accounts && google.accounts.id)) return;

    try {
      google.accounts.id.initialize({
        client_id: CFG.GOOGLE_CLIENT_ID,
        callback: onGoogleCredential,
        auto_select: false,
        cancel_on_tap_outside: true,
      });
      google.accounts.id.renderButton(host, {
        type: 'standard',
        theme: 'outline',
        size: 'large',
        shape: 'pill',
        text: 'signin_with',
        logo_alignment: 'left',
        locale: 'ko',
        width: 300,
      });
      googleRendered = true;
      loginNote('');
    } catch (err) {
      loginNote('구글 로그인을 초기화하지 못했어요: ' + err.message);
    }
  }

  async function onGoogleCredential(response) {
    const box = $('login-error');
    box.hidden = true;
    if (!response || !response.credential) {
      box.textContent = '구글 로그인 응답이 비어 있어요. 다시 시도해 주세요.';
      box.hidden = false;
      return;
    }
    try {
      const data = await api('/api/auth/google', {
        method: 'POST',
        auth: false,
        body: { credential: response.credential },
      });
      saveSession(data);
      enterApp();
    } catch (err) {
      box.textContent = err.message;
      box.hidden = false;
    }
  }

  function waitForGoogle(attempt) {
    const tries = attempt || 0;
    if (window.google && google.accounts && google.accounts.id) {
      renderGoogleButton();
      return;
    }
    if (tries > 40) {
      if (CFG.GOOGLE_CLIENT_ID) {
        loginNote('구글 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인해 주세요.');
      }
      return;
    }
    setTimeout(() => waitForGoogle(tries + 1), 250);
  }

  /* ── 세션 확인 · 앱 진입 ─────────────────────────────────────── */

  async function enterApp() {
    $('login-screen').hidden = true;
    $('app-screen').hidden = false;
    $('me-email').textContent = state.session ? state.session.email : '';
    loadPrefs();
    applyMode();
    switchTab(state.tab);
    await refreshFeed();
    startPolling();
  }

  async function verifySession() {
    try {
      const data = await api('/api/auth/me');
      if (data && data.email) {
        $('me-email').textContent = data.email;
      }
    } catch (err) {
      if (err.message !== 'unauthorized') {
        /* 네트워크 문제라면 화면은 유지하고 폴링이 회복되기를 기다립니다 */
        console.warn('session check failed', err.message);
      }
    }
  }

  /* ── 환경설정(턴 수 · 탭) 복원 ───────────────────────────────── */

  function loadPrefs() {
    const turns = Number(readStore(KEYS.turns, 4));
    state.meetingTurns = MAX_TURNS.indexOf(turns) === -1 ? 4 : turns;
    state.clearedAt = readStore(KEYS.cleared, null);
    state.undoStack = readStore(KEYS.undo, []) || [];
    const tab = readStore(KEYS.tab, 'office');
    state.tab = tab === 'room' ? 'room' : 'office';
    document.querySelectorAll('.pill').forEach((pill) => {
      pill.classList.toggle('is-active', Number(pill.dataset.turns) === state.meetingTurns);
    });
  }

  /* ── 탭 ─────────────────────────────────────────────────────── */

  function switchTab(tab) {
    state.tab = tab === 'room' ? 'room' : 'office';
    writeStore(KEYS.tab, state.tab);

    const isRoom = state.tab === 'room';
    $('tab-office').hidden = isRoom;
    $('tab-room').hidden = !isRoom;
    $('tab-btn-office').classList.toggle('is-active', !isRoom);
    $('tab-btn-room').classList.toggle('is-active', isRoom);
    $('tab-btn-office').setAttribute('aria-selected', String(!isRoom));
    $('tab-btn-room').setAttribute('aria-selected', String(isRoom));

    render();
    if (isRoom) scrollToBottom(true);
    refreshFeed({ quiet: true });
  }

  /* ── 피드 ───────────────────────────────────────────────────── */

  function sortFeed() {
    state.feed.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  }

  function upsertItem(item) {
    if (!item || !item.id) return;
    const index = state.feed.findIndex((existing) => existing.id === item.id);
    if (index === -1) state.feed.push(item);
    else state.feed[index] = item;
    sortFeed();
  }

  async function refreshFeed(options) {
    const opts = options || {};
    try {
      const data = await api(`${PREFIX}/feed?limit=100`);
      state.feed = (data.items || []).slice();
      sortFeed();
      render();
      if (state.tab === 'office') ackVisible();
    } catch (err) {
      if (err.message === 'unauthorized') return;
      if (!opts.quiet) {
        $('room-status').textContent = err.message;
        if (state.tab === 'office') {
          const empty = $('office-empty');
          empty.hidden = false;
          empty.textContent = err.message;
        }
      }
    }
  }

  function visibleItems() {
    if (!state.clearedAt) return state.feed;
    return state.feed.filter((item) => String(item.created_at) > state.clearedAt);
  }

  /* ── 그리기 ─────────────────────────────────────────────────── */

  function render() {
    renderRoom();
    renderOffice();
  }

  function renderRoom() {
    const list = $('room-list');
    const items = visibleItems();
    list.textContent = '';

    $('room-empty').hidden = items.length > 0;
    updateRoomStatus(items);

    const lastPending = [...items].reverse().find((item) => item.status === 'pending');

    items.forEach((item) => {
      const parsed = parseMessage(item);
      const target = targetOf(item.source);

      if (parsed.meeting && parsed.turn >= 2) {
        list.appendChild(relayBadge(item, parsed, target));
      } else {
        list.appendChild(myBubble(item, parsed));
      }

      if (item.reply) {
        list.appendChild(replyBubble(item, parsed, target));
      } else if (item === lastPending) {
        list.appendChild(typingRow(target));
      }
    });
  }

  function myBubble(item, parsed) {
    const row = el('div', 'msg me');
    const body = el('div', 'msg-body');
    const name = el('div', 'msg-name');
    name.appendChild(el('span', null, PEOPLE.me.name));
    if (parsed.meeting) {
      name.appendChild(el('span', 'chip', `회의 ${parsed.turn}/${parsed.max}`));
    } else {
      const target = targetOf(item.source);
      name.appendChild(el('span', 'chip', `→ ${target.name}`));
    }
    name.appendChild(el('span', null, fmtTime(item.created_at)));
    body.appendChild(name);

    const text = parsed.meeting ? parsed.body || parsed.head || '회의 시작' : String(item.message || '');
    body.appendChild(el('div', 'bubble', text));
    row.appendChild(body);
    return row;
  }

  function relayBadge(item, parsed, target) {
    const row = el('div', 'relay');
    const done = item.status === 'done';
    row.appendChild(
      el(
        'span',
        null,
        `🤝 회의 ${parsed.turn}/${parsed.max} · ${target.name}에게 ${done ? '전달 완료' : '전달 중'}`
      )
    );
    return row;
  }

  function replyBubble(item, parsed, target) {
    const row = el('div', `msg ${target.cls}`);
    row.appendChild(el('div', 'avatar', target.avatar));

    const body = el('div', 'msg-body');
    const name = el('div', 'msg-name');
    name.appendChild(el('span', null, target.name));
    if (parsed.meeting) name.appendChild(el('span', 'chip', `회의 ${parsed.turn}/${parsed.max}`));
    name.appendChild(el('span', null, fmtTime(item.replied_at || item.created_at)));
    body.appendChild(name);
    body.appendChild(el('div', 'bubble', String(item.reply || '')));
    row.appendChild(body);
    return row;
  }

  function typingRow(target) {
    const row = el('div', `msg ${target.cls}`);
    row.appendChild(el('div', 'avatar', target.avatar));
    const body = el('div', 'msg-body');
    const name = el('div', 'msg-name');
    name.appendChild(el('span', null, target.name));
    body.appendChild(name);
    const typing = el('div', 'typing');
    typing.appendChild(el('i'));
    typing.appendChild(el('i'));
    typing.appendChild(el('i'));
    body.appendChild(typing);
    row.appendChild(body);
    return row;
  }

  function updateRoomStatus(items) {
    const status = $('room-status');
    if (!items.length) {
      status.textContent = state.clearedAt ? '화면을 정리했어요 · 새 대화를 기다리는 중' : '아직 대화가 없어요';
      return;
    }
    const pending = items.filter((item) => item.status === 'pending');
    const last = items[items.length - 1];

    if (pending.length) {
      const current = pending[pending.length - 1];
      const target = targetOf(current.source);
      const parsed = parseMessage(current);
      let text = `${target.name}의 답변을 기다려요`;
      if (parsed.meeting && parsed.max > 1) text += ` · 회의 ${parsed.turn}/${parsed.max}`;
      if (state.offline) text = '연결이 끊겨 다시 시도하는 중…';
      status.textContent = text;
      return;
    }

    if (last.meeting_id && Number(last.turn_index) === Number(last.max_turns) && last.status === 'done') {
      status.textContent = `회의가 끝났어요 · ${Number(last.max_turns)}턴 마지막 답변까지 받았습니다`;
      return;
    }
    status.textContent = `최근 대화 ${fmtTime(last.replied_at || last.created_at)}`;
  }

  function renderOffice() {
    const list = $('office-list');
    const items = visibleItems()
      .filter((item) => !item.meeting_id)
      .slice()
      .reverse();
    list.textContent = '';
    $('office-empty').hidden = items.length > 0;
    if (!items.length) {
      $('office-empty').textContent = '아직 보낸 지시가 없어요.\n위에서 첫 지시를 보내 보세요.';
    }

    items.forEach((item) => {
      const target = targetOf(item.source);
      const li = el('li', 'office-item');

      const head = el('div', 'office-item-head');
      head.appendChild(el('span', `target-tag ${target.cls}`, target.name));
      const done = item.status === 'done';
      head.appendChild(el('span', `status-tag${done ? ' done' : ''}`, done ? '답변 도착' : '답변 대기'));
      head.appendChild(el('span', 'office-time', fmtTime(item.created_at)));
      li.appendChild(head);

      li.appendChild(el('div', 'office-body', String(item.message || '')));

      if (item.reply) {
        const reply = el('div', 'office-reply');
        reply.appendChild(el('b', null, `${target.name}의 답변`));
        reply.appendChild(document.createTextNode(String(item.reply)));
        li.appendChild(reply);
      }
      list.appendChild(li);
    });
  }

  let acking = false;

  // 화면에 실제로 뜬 항목만 확인 처리합니다(서버의 pending 상태는 그대로).
  function ackVisible() {
    const items = visibleItems();
    const ids = items
      .filter((item) => !item.acked && (state.tab === 'room' || !item.meeting_id))
      .map((item) => item.id);
    if (!ids.length) return;
    if (acking) return;
    acking = true;
    api(`${PREFIX}/ack`, { method: 'POST', body: { ids: ids } })
      .then(() => {
        state.feed.forEach((item) => {
          if (ids.indexOf(item.id) !== -1) item.acked = true;
        });
      })
      .catch(() => {
        /* ack 실패는 화면을 막지 않습니다 (다음 폴링에서 다시 시도) */
      })
      .finally(() => {
        acking = false;
      });
  }

  function scrollToBottom(instant) {
    const list = $('room-list');
    if (!list) return;
    list.scrollTo({ top: list.scrollHeight, behavior: instant ? 'auto' : 'smooth' });
  }

  /* ── 보내기 ─────────────────────────────────────────────────── */

  function setBusy(busy) {
    state.sending = busy;
    $('office-send').disabled = busy;
    $('room-send').disabled = busy;
  }

  async function sendMessage(payload, successNote) {
    if (state.sending) return false;
    setBusy(true);
    try {
      const data = await api(`${PREFIX}/send`, { method: 'POST', body: payload });
      upsertItem(data.item);
      render();
      scrollToBottom();
      toast(successNote);
      setTimeout(() => refreshFeed({ quiet: true }), 800);
      return true;
    } catch (err) {
      if (err.message !== 'unauthorized') toast(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function onOfficeSubmit(event) {
    event.preventDefault();
    const input = $('office-input');
    const text = input.value.trim();
    if (!text) {
      input.focus();
      return;
    }
    const target = PEOPLE[state.officeTarget];
    const ok = await sendMessage(
      { message: text, source: target.source, meeting_turns: 1 },
      `${target.name}에게 보냈어요`
    );
    if (ok) {
      input.value = '';
      input.style.height = '';
    }
  }

  async function onRoomSubmit(event) {
    event.preventDefault();
    const input = $('room-input');
    const text = input.value.trim();
    if (!text) {
      input.focus();
      return;
    }
    const meeting = state.mode === 'meeting';
    const ok = await sendMessage(
      {
        message: text,
        source: PEOPLE.muse.source,
        meeting_turns: meeting ? state.meetingTurns : 1,
      },
      meeting ? `🤝 ${state.meetingTurns}턴 회의를 시작했어요` : '보냈어요 · 답변을 기다려요'
    );
    if (ok) {
      input.value = '';
      input.style.height = '';
    }
  }

  /* ── 화면에서만 정리 · 되돌리기 ──────────────────────────────── */

  function clearView() {
    if (!visibleItems().length) {
      toast('정리할 대화가 없어요');
      return;
    }
    state.undoStack.push(state.clearedAt);
    state.clearedAt = new Date().toISOString();
    writeStore(KEYS.cleared, state.clearedAt);
    writeStore(KEYS.undo, state.undoStack);
    render();
    updateUndoButton();
    toast('화면만 정리했어요 · 서버 기록은 그대로');
  }

  function undoClear() {
    if (!state.undoStack.length) {
      toast('되돌릴 정리가 없어요');
      return;
    }
    const previous = state.undoStack.pop();
    state.clearedAt = previous || null;
    writeStore(KEYS.cleared, state.clearedAt);
    writeStore(KEYS.undo, state.undoStack);
    render();
    updateUndoButton();
    toast('정리하기 전으로 되돌렸어요');
  }

  function updateUndoButton() {
    $('room-undo').hidden = state.undoStack.length === 0;
  }

  /* ── 모드 · 턴 수 ───────────────────────────────────────────── */

  function setMode(mode) {
    state.mode = mode === 'meeting' ? 'meeting' : 'single';
    applyMode();
  }

  function setTurns(turns) {
    const value = Number(turns);
    state.meetingTurns = MAX_TURNS.indexOf(value) === -1 ? 4 : value;
    writeStore(KEYS.turns, state.meetingTurns);
    document.querySelectorAll('.pill').forEach((pill) => {
      pill.classList.toggle('is-active', Number(pill.dataset.turns) === state.meetingTurns);
    });
    applyMode();
  }

  function applyMode() {
    const meeting = state.mode === 'meeting';
    document.querySelectorAll('.mode').forEach((button) => {
      button.classList.toggle('is-active', (button.dataset.mode === 'meeting') === meeting);
    });
    document.querySelectorAll('.pill').forEach((pill) => {
      pill.classList.toggle('is-active', Number(pill.dataset.turns) === state.meetingTurns);
    });
    $('turn-pills').hidden = !meeting;

    const input = $('room-input');
    if (meeting) {
      input.placeholder = '회의 주제를 적어 주세요';
      $('room-hint').textContent = `메타 뮤즈가 시작해 피클AI와 ${state.meetingTurns}턴 회의 · 마지막 답변이 오면 끝나요`;
    } else {
      input.placeholder = '메타 뮤즈에게 한 번 묻습니다';
      $('room-hint').textContent = '보내면 뮤즈가 한 번 답해요 · 28초마다 대화 동기화';
    }
    updateUndoButton();
  }

  function setOfficeTarget(target) {
    state.officeTarget = target === 'pickle' ? 'pickle' : 'muse';
    document.querySelectorAll('.seg').forEach((button) => {
      button.classList.toggle('is-active', button.dataset.target === state.officeTarget);
    });
    $('office-target-hint').textContent =
      state.officeTarget === 'pickle' ? '피클AI가 최대 5분 안에 확인해요' : '묻는 즉시 뮤즈가 답해요';
  }

  /* ── 폴링 ───────────────────────────────────────────────────── */

  function startPolling() {
    stopPolling();
    state.timers.office = setInterval(() => {
      if (state.tab === 'office' && document.visibilityState === 'visible') {
        refreshFeed({ quiet: true });
      }
    }, POLL_MS.office);
    state.timers.room = setInterval(() => {
      if (state.tab === 'room' && document.visibilityState === 'visible') {
        refreshFeed({ quiet: true });
      }
    }, POLL_MS.room);
  }

  function stopPolling() {
    clearInterval(state.timers.office);
    clearInterval(state.timers.room);
    state.timers.office = null;
    state.timers.room = null;
  }

  /* ── textarea 자동 높이 ─────────────────────────────────────── */

  function autoGrow(event) {
    const area = event.target;
    area.style.height = 'auto';
    area.style.height = Math.min(area.scrollHeight, 110) + 'px';
  }

  /* ── 이벤트 연결 ────────────────────────────────────────────── */

  function bind() {
    $('office-form').addEventListener('submit', onOfficeSubmit);
    $('room-form').addEventListener('submit', onRoomSubmit);
    $('office-refresh').addEventListener('click', () => {
      refreshFeed();
      toast('새로고침했어요');
    });
    $('logout').addEventListener('click', () => logout(''));
    $('room-clear').addEventListener('click', clearView);
    $('room-undo').addEventListener('click', undoClear);

    $('tab-btn-office').addEventListener('click', () => switchTab('office'));
    $('tab-btn-room').addEventListener('click', () => switchTab('room'));

    document.querySelectorAll('.seg').forEach((button) => {
      button.addEventListener('click', () => setOfficeTarget(button.dataset.target));
    });
    document.querySelectorAll('.mode').forEach((button) => {
      button.addEventListener('click', () => setMode(button.dataset.mode));
    });
    document.querySelectorAll('.pill').forEach((button) => {
      button.addEventListener('click', () => setTurns(button.dataset.turns));
    });

    ['office-input', 'room-input'].forEach((id) => {
      const area = $(id);
      area.addEventListener('input', autoGrow);
      area.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          area.form.requestSubmit();
        }
      });
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.session) {
        refreshFeed({ quiet: true });
      }
    });

    if (LOCAL) {
      const form = $('dev-login');
      form.hidden = false;
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const token = $('dev-token').value.trim();
        if (!token) return;
        const box = $('login-error');
        box.hidden = true;
        try {
          const data = await api('/api/auth/google', {
            method: 'POST',
            auth: false,
            body: { credential: token },
          });
          saveSession(data);
          enterApp();
        } catch (err) {
          box.textContent = err.message;
          box.hidden = false;
        }
      });
    }
  }

  /* ── 시작 ───────────────────────────────────────────────────── */

  async function boot() {
    bind();
    state.session = readSession();
    loadPrefs();
    setOfficeTarget('muse');
    applyMode();
    updateUndoButton();

    if (state.session) {
      await enterApp();
      await verifySession();
    } else {
      showLogin('');
    }
    waitForGoogle();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
