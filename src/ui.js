/**
 * DuckMemory 전면 한국어 2화면 UI 컨트롤러
 * - 진입 경로 1: 상단 확장(Extensions) 패널 내 DuckMemory 드로어
 * - 진입 경로 2: 채팅창 왼쪽 요술봉(#extensionsMenu) 퀵 버튼
 * - 화면 1: [요약된 기억] (내림차순 목록, 수정+자동 재임베딩, Pin/Mute, 상태 시트, RAG 디버거, 수동 요약/실패 재시도/백업)
 * - 화면 2: [설정] (기본 설정: 연결 프로필, Temp 0.1 덮어쓰기 기본 ON, 임베딩 API Key, 차원 768/1536/3072, 자동 요약 개수 2~30 + 고급 설정 접이식)
 */

import { SUMMARY_INTERVAL_MAX, SUMMARY_INTERVAL_MIN } from './constants.js';
import { testDuckBoardProfileConnection } from './duckBoard.js';
import { mountDuckBoardUI, syncDuckBoardWandButton } from './duckBoardUI.js';
import { bindDuckLoreUIEvents, renderDuckLoreTab, setDuckLoreUIRefreshHook } from './duckLoreUI.js';
import { bindDuckyUIEvents, renderDuckyTab, setDuckyUIRefreshHook } from './duckyUI.js';
import { testEmbeddingConnection } from './embedder.js';
import { clearInjectedPrompts, clearRumorPrompt, previewAndSyncInjection } from './injector.js';
import {
    clearFailedQueue,
    deleteAllMemories,
    deleteMemory,
    editMemoryAndReembed,
    exportChatBackupJson,
    getChatStore,
    importChatBackupJson,
    reembedAllMemories,
    toggleMemoryFlag,
} from './memoryManager.js';
import { getSettings, updateSettings } from './settings.js';
import {
    getConnectionProfiles,
    getParticipantNames,
    getSTContext,
    isOneToOneChat,
    notify,
} from './stBridge.js';
import {
    getQueueState,
    maybeCompressChapter,
    recompressChapterById,
    setSummarizerStatusListener,
    summarizeRangeNow,
    testSummaryProfileConnection,
    translateAllUntranslated,
    translateMemoryItem,
} from './summarizer.js';
import {
    getUnsummarizedGaps,
    getUnsummarizedStats,
    retryFailedSummaries,
    runManualBatchSummary,
} from './trigger.js';
import { escapeHtml, stripParentheticalKorean } from './utils.js';

let isMounted = false;
let editingKey = null; // `${kind}:${id}`
let cancelManualFlag = false;
let isManualRunning = false;
let allKoCollapsed = false;
let allSummariesCollapsed = false;
const collapsedCardKeys = new Set();

/**
 * UI 템플릿 로드 및 DOM 마운트 (확장 패널 + 모달 + 요술봉 버튼)
 * @param {string} templateUrl
 */
export async function mountUI(templateUrl) {
    if (isMounted) return;
    if (typeof document === 'undefined') return;

    const resp = await fetch(templateUrl);
    if (!resp.ok) {
        throw new Error(`DuckMemory settings.html 로드 실패 (HTTP ${resp.status})`);
    }
    const html = await resp.text();
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html;

    const panelEl = wrapper.querySelector('#duckmemory_extensions_panel');
    const modalEl = wrapper.querySelector('#duckmemory_modal_backdrop');

    // 진입 경로 1: 상단 확장(Extensions) 패널
    const extContainer =
        document.getElementById('extensions_settings2') ||
        document.getElementById('extensions_settings');
    if (extContainer && panelEl) {
        extContainer.appendChild(panelEl);
    }

    // 메인 모달 body 마운트
    if (modalEl) {
        document.body.appendChild(modalEl);
    }

    // 진입 경로 2: 채팅창 왼쪽 요술봉(#extensionsMenu) 퀵 버튼
    mountWandMenuButton();
    mountDuckBoardUI();

    setDuckyUIRefreshHook(() => refreshAllUI());
    setDuckLoreUIRefreshHook(() => refreshAllUI());
    bindAllEvents();
    bindDuckyUIEvents();
    bindDuckLoreUIEvents();
    setSummarizerStatusListener((status) => {
        updateQueueBadges(status);
        if (!status.processing) {
            refreshAllUI();
        }
    });

    isMounted = true;
    refreshAllUI();
}

/**
 * 채팅창 왼쪽 요술봉(#extensionsMenu) 퀵 버튼 추가 (지연 렌더링 환경 재시도용 export)
 */
export function mountWandMenuButton() {
    if (typeof document === 'undefined') return;
    const wandMenu = document.getElementById('extensionsMenu');
    if (wandMenu && !document.getElementById('duckmemory_wand_btn')) {
        const item = document.createElement('div');
        item.id = 'duckmemory_wand_btn';
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.tabIndex = 0;
        item.setAttribute('role', 'button');
        item.title = 'DuckMemory 장기기억 창 열기';
        item.innerHTML = `
            <div class="fa-solid fa-brain extensionsMenuExtensionButton"></div>
            <span>DuckMemory 장기기억</span>
        `;
        item.addEventListener('click', () => openMainModal('memory'));
        wandMenu.appendChild(item);
    }
    syncDuckBoardWandButton();
}

/**
 * 메인 모달 열기
 * @param {'memory'|'settings'} [tab='memory']
 */
export function openMainModal(tab = 'memory') {
    const backdrop = document.getElementById('duckmemory_modal_backdrop');
    if (!backdrop) return;
    backdrop.classList.remove('dm-hidden');
    switchTab(tab);
    refreshAllUI();
}

/**
 * 메인 모달 닫기
 */
export function closeMainModal() {
    const backdrop = document.getElementById('duckmemory_modal_backdrop');
    if (!backdrop) return;
    editingKey = null;
    backdrop.classList.add('dm-hidden');
}

/**
 * 6개 독립 탭 전환 ([요약된 기억] / [감정기억 (Ducky)] / [세계관 수첩] / [수동 요약] / [주입 기억] / [설정])
 * @param {'memory'|'ducky'|'lore'|'manual'|'injected'|'settings'} tab
 */
function switchTab(tab) {
    const tabMap = {
        memory: ['dm_tab_btn_memory', 'dm_view_memory'],
        ducky: ['dm_tab_btn_ducky', 'dm_view_ducky'],
        lore: ['dm_tab_btn_lore', 'dm_view_lore'],
        manual: ['dm_tab_btn_manual', 'dm_view_manual'],
        injected: ['dm_tab_btn_injected', 'dm_view_injected'],
        settings: ['dm_tab_btn_settings', 'dm_view_settings'],
    };
    const activeTab = tabMap[tab] ? tab : 'memory';

    for (const [key, [btnId, panelId]] of Object.entries(tabMap)) {
        const isTarget = key === activeTab;
        const btn = document.getElementById(btnId);
        const panel = document.getElementById(panelId);
        btn?.classList.toggle('active', isTarget);
        btn?.setAttribute('aria-selected', String(isTarget));
        panel?.classList.toggle('active', isTarget);
    }
}

/**
 * 백그라운드 큐 배지 업데이트
 */
function updateQueueBadges(status) {
    const drawerBadge = document.getElementById('dm_drawer_badge');
    const modalBadge = document.getElementById('dm_queue_indicator');
    const settings = getSettings();

    let text = '대기 중';
    let active = false;

    if (!settings.enabled) {
        text = '비활성화됨';
    } else if (status?.processing) {
        const rangeStr = status.currentRange
            ? `#${status.currentRange[0] + 1}~#${status.currentRange[1] + 1}`
            : '';
        text = `요약 중 ${rangeStr}${status.queueSize > 0 ? ` (+${status.queueSize})` : ''}`.trim();
        active = true;
    } else if (isOneToOneChat()) {
        text = '활성';
        active = true;
    }

    for (const el of [drawerBadge, modalBadge]) {
        if (!el) continue;
        el.textContent = text;
        el.classList.toggle('dm-badge-active', active);
        el.classList.toggle('dm-badge-muted', !active);
    }
}

/**
 * 전체 UI 동기화 (확장 패널 + 기억 화면 + 설정 화면)
 */
export function refreshAllUI() {
    if (typeof document === 'undefined' || !isMounted) return;

    const settings = getSettings();
    const is1on1 = isOneToOneChat();
    const store = getChatStore();
    const stats = getUnsummarizedStats();

    // 확장 패널 요약 갱신
    const drawerEnabled = document.getElementById('dm_drawer_enabled');
    if (drawerEnabled) drawerEnabled.checked = settings.enabled;
    const drawerDuckBoardEnabled = document.getElementById('dm_drawer_duckboard_enabled');
    if (drawerDuckBoardEnabled) drawerDuckBoardEnabled.checked = Boolean(settings.duckBoardEnabled);
    const drawerUseWorldInfo = document.getElementById('dm_drawer_use_world_info');
    if (drawerUseWorldInfo) drawerUseWorldInfo.checked = Boolean(settings.useWorldInfo);
    syncDuckBoardWandButton();
    const memCountEl = document.getElementById('dm_drawer_mem_count');
    if (memCountEl) memCountEl.textContent = String((store?.memories.length || 0) + (store?.chapters.length || 0));
    const unsummEl = document.getElementById('dm_drawer_unsummarized');
    if (unsummEl) unsummEl.textContent = `${stats.unsummarizedCount} / ${stats.interval}`;
    const failCountEl = document.getElementById('dm_drawer_failed_count');
    if (failCountEl) failCountEl.textContent = String(store?.failedQueue.length || 0);

    updateQueueBadges(getQueueState());

    // 모달 부제목
    const subtitle = document.getElementById('dm_modal_subtitle');
    if (subtitle) {
        if (is1on1) {
            const { charName } = getParticipantNames();
            subtitle.textContent = `1:1 채팅 대상: ${charName} · 총 ${stats.totalMessages}개 메시지`;
        } else {
            subtitle.textContent = '1:1 캐릭터 채팅방에 입장해 주세요';
        }
    }

    // 1:1 채팅 전용 배너 토글
    document.getElementById('dm_non_1on1_notice')?.classList.toggle('dm-hidden', is1on1);
    document.getElementById('dm_memory_main_content')?.classList.toggle('dm-hidden', !is1on1);

    // 설정 화면 동기화
    syncSettingsForm(settings);

    if (!is1on1 || !store) {
        const tabBadge = document.getElementById('dm_tab_mem_badge');
        if (tabBadge) tabBadge.textContent = '0';
        const loreBadge = document.getElementById('dm_tab_lore_badge');
        if (loreBadge) loreBadge.textContent = '0';
        return;
    }

    // 기억 화면 지표
    const totalCount = store.memories.length + store.chapters.length;
    const pinnedCount =
        store.memories.filter((m) => m.pinned).length + store.chapters.filter((c) => c.pinned).length;

    const setText = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = String(val);
    };
    setText('dm_tab_mem_badge', totalCount);
    setText('dm_metric_episodic', store.memories.length);
    setText('dm_metric_chapters', store.chapters.length);
    setText('dm_metric_pinned', pinnedCount);
    setText('dm_metric_unsummarized', `${stats.unsummarizedCount} / ${stats.interval}`);
    setText('dm_tools_failed_badge', `실패 ${store.failedQueue.length}건`);

    // 임베딩 차원 불일치 / 미임베딩 감지
    const mismatched = [
        ...store.memories,
        ...store.chapters,
    ].filter((item) => !item.embedding || item.embedding.length !== settings.embeddingDimension);

    const mismatchNotice = document.getElementById('dm_dim_mismatch_notice');
    if (mismatchNotice) {
        const showMismatch = totalCount > 0 && mismatched.length > 0 && Boolean(settings.geminiApiKey);
        mismatchNotice.classList.toggle('dm-hidden', !showMismatch);
        const textEl = document.getElementById('dm_dim_mismatch_text');
        if (textEl && showMismatch) {
            textEl.textContent = `총 ${mismatched.length}개 기억의 임베딩이 현재 설정 차원(${settings.embeddingDimension})과 다르거나 누락되었습니다.`;
        }
    }

    renderUnsummarizedGaps();
    renderMemoryList(store);
    renderDuckyTab();
    renderDuckLoreTab();
    renderRagDebugger(store.lastInjectionDebug);
    renderFailedQueue(store.failedQueue);
}

/**
 * 요약되지 않은 대화 구간(사용자가 삭제했거나 누락된 구간, 예: #11 ~ #20) 배너 및 원클릭 요약 버튼 렌더링
 */
function renderUnsummarizedGaps() {
    const gaps = getUnsummarizedGaps();
    const noticeEl = document.getElementById('dm_unsummarized_gaps_notice');
    const listEl = document.getElementById('dm_unsummarized_gaps_list');
    const manualBoxEl = document.getElementById('dm_manual_gaps_box');
    const tabGapBadge = document.getElementById('dm_tab_gap_badge');

    if (tabGapBadge) {
        tabGapBadge.textContent = String(gaps.length);
        tabGapBadge.classList.toggle('dm-hidden', gaps.length === 0);
    }

    if (gaps.length === 0) {
        noticeEl?.classList.add('dm-hidden');
        if (listEl) listEl.innerHTML = '';
        if (manualBoxEl) {
            manualBoxEl.innerHTML = `<span class="dm-muted-small">요약이 누락된 과거 구간이 없습니다.</span>`;
        }
        return;
    }

    noticeEl?.classList.remove('dm-hidden');
    const chipsHtml = gaps
        .map(([s, e]) => {
            const label = `#${s + 1} ~ #${e + 1}`;
            return `
                <button type="button" class="menu_button dm-action-summarize-gap" data-start="${s}" data-end="${e}" title="${label} 구간을 지금 요약합니다">
                    ▶️ ${escapeHtml(label)} 요약
                </button>
            `;
        })
        .join('');

    if (listEl) listEl.innerHTML = chipsHtml;
    if (manualBoxEl) manualBoxEl.innerHTML = chipsHtml;
}

/**
 * [화면 1] 기억 카드 목록 렌더링 (최신 요약이 맨 위 — 내림차순)
 */
function renderMemoryList(store) {
    const container = document.getElementById('dm_memory_list');
    if (!container) return;

    const query = (document.getElementById('dm_memory_search')?.value || '').trim().toLowerCase();
    const filter = document.getElementById('dm_memory_filter')?.value || 'all';

    // 단기 기억 + 챕터 요약 통합 후 내림차순 정렬 (가장 최근 구간/생성 시각이 맨 위)
    const combined = [
        ...store.memories.map((m) => ({ ...m, kind: 'episodic' })),
        ...store.chapters.map((c) => ({ ...c, kind: 'chapter' })),
    ];

    combined.sort((a, b) => {
        const endDiff = (b.msgRange?.[1] ?? 0) - (a.msgRange?.[1] ?? 0);
        if (endDiff !== 0) return endDiff;
        return (b.createdAt ?? 0) - (a.createdAt ?? 0);
    });

    const filtered = combined.filter((item) => {
        if (filter === 'episodic' && item.kind !== 'episodic') return false;
        if (filter === 'chapter' && item.kind !== 'chapter') return false;
        if (filter === 'pinned' && !item.pinned) return false;
        if (filter === 'stale' && !item.stale) return false;

        if (query) {
            const haystack = [
                item.summary,
                item.timeLocation,
                ...(item.keywordsEn || []),
                ...(item.keywordsKo || []),
            ]
                .join(' ')
                .toLowerCase();
            if (!haystack.includes(query)) return false;
        }
        return true;
    });

    if (filtered.length === 0) {
        container.innerHTML = `<div class="dm-empty-state">표시할 기억이 없습니다. 대화가 설정 개수에 도달하면 자동으로 요약됩니다.</div>`;
        return;
    }

    container.innerHTML = filtered.map((item) => renderMemoryCardHtml(item)).join('');
}

/**
 * 단일 기억 카드 HTML 생성
 */
function renderMemoryCardHtml(item) {
    const key = `${item.kind}:${item.id}`;
    const isEditing = editingKey === key;
    const rangeLabel = Array.isArray(item.msgRange)
        ? `#${item.msgRange[0] + 1} ~ #${item.msgRange[1] + 1}`
        : '#?';

    const cleanSummary = stripParentheticalKorean(item.summary);
    const firstLinePreview = cleanSummary.split('\n')[0] || '(내용 없음)';
    const firstKoPreview = String(item.summaryKo || '').split('\n')[0] || '';
    const isCardCollapsed = !isEditing && (allSummariesCollapsed || collapsedCardKeys.has(key));

    const cardClasses = [
        'dm-memory-card',
        isCardCollapsed ? 'is-collapsed' : '',
        item.pinned ? 'is-pinned' : '',
        item.muted ? 'is-muted' : '',
        item.kind === 'chapter' ? 'is-chapter' : '',
    ]
        .filter(Boolean)
        .join(' ');

    const badges = [
        `<span class="dm-badge dm-badge-active">${escapeHtml(rangeLabel)}</span>`,
        item.kind === 'chapter'
            ? `<span class="dm-badge dm-badge-chapter">챕터</span>`
            : `<span class="dm-badge dm-badge-muted">단기</span>`,
    ];
    if (item.pinned) badges.push(`<span class="dm-badge dm-badge-pin">📌</span>`);
    if (item.muted) badges.push(`<span class="dm-badge dm-badge-muted-item">🔇</span>`);
    if (item.stale) badges.push(`<span class="dm-badge dm-badge-stale">⚠️ 변경</span>`);
    if (item.compressedInto) badges.push(`<span class="dm-badge dm-badge-muted">압축됨</span>`);
    if (item.embeddingDim > 0) {
        badges.push(`<span class="dm-badge dm-badge-muted">${item.embeddingDim}d</span>`);
    } else {
        badges.push(`<span class="dm-badge dm-badge-stale">미임베딩</span>`);
    }

    const tagsEn = (item.keywordsEn || [])
        .map((k) => `<span class="dm-tag dm-tag-en">EN: ${escapeHtml(k)}</span>`)
        .join('');
    const tagsKo = (item.keywordsKo || [])
        .map((k) => `<span class="dm-tag dm-tag-ko">KO: ${escapeHtml(k)}</span>`)
        .join('');

    const bodyArea = isEditing
        ? `
        <div class="dm-edit-box" data-edit-kind="${escapeHtml(item.kind)}" data-edit-id="${escapeHtml(item.id)}">
            <label class="dm-field">
                <span>요약 본문 (6줄 내외 영문 3인칭)</span>
                <textarea class="text_pole dm-edit-summary" rows="6">${escapeHtml(cleanSummary)}</textarea>
            </label>
            ${item.kind === 'episodic'
            ? `<label class="dm-field">
                           <span>시간 / 장소 (Time & Location)</span>
                           <input type="text" class="text_pole dm-edit-timeloc" value="${escapeHtml(stripParentheticalKorean(item.timeLocation || ''))}" />
                       </label>`
            : ''
        }
            <div class="dm-form-grid">
                <label class="dm-field">
                    <span>영문 키워드 (쉼표 구분)</span>
                    <input type="text" class="text_pole dm-edit-kw-en" value="${escapeHtml((item.keywordsEn || []).join(', '))}" />
                </label>
                <label class="dm-field">
                    <span>한글 키워드 (쉼표 구분)</span>
                    <input type="text" class="text_pole dm-edit-kw-ko" value="${escapeHtml((item.keywordsKo || []).join(', '))}" />
                </label>
            </div>
            <div class="dm-row-end">
                <button type="button" class="menu_button dm-action-cancel-edit">취소</button>
                <button type="button" class="menu_button dm-btn-primary dm-action-save-edit" data-kind="${escapeHtml(item.kind)}" data-id="${escapeHtml(item.id)}">
                    💾 저장 및 자동 재임베딩
                </button>
            </div>
        </div>
        `
        : `
        <div class="dm-card-body">
            <div class="dm-card-summary">${escapeHtml(cleanSummary)}</div>
            ${item.summaryKo
            ? `<details class="dm-ko-details" ${allKoCollapsed ? '' : 'open'}>
                       <summary class="dm-ko-summary-toggle" title="클릭하여 한글 번역 접기/펼치기">
                           <span>한글 번역</span>
                           <span class="dm-ko-inline-preview">— ${escapeHtml(firstKoPreview)}</span>
                       </summary>
                       <div class="dm-card-summary-ko">${escapeHtml(item.summaryKo)}</div>
                   </details>`
            : ''
        }
            ${item.timeLocation ? `<div class="dm-card-meta-line"><i class="fa-solid fa-location-dot"></i> ${escapeHtml(stripParentheticalKorean(item.timeLocation))}</div>` : ''}
            <div class="dm-tag-list">${tagsKo}${tagsEn}</div>
        </div>
        `;

    const pinTooltip = item.pinned ? '고정 해제' : '고정 (항상 상단 주입)';
    const muteTooltip = item.muted ? '활성화 (검색 포함)' : '비활성화 (검색 제외)';

    return `
        <article class="${cardClasses}" data-kind="${escapeHtml(item.kind)}" data-id="${escapeHtml(item.id)}" data-card-key="${escapeHtml(key)}">
            <div class="dm-card-header">
                <div class="dm-card-toggle-area" title="클릭하여 카드 1줄로 접기/펼치기">
                    <span class="dm-card-chevron">${isCardCollapsed ? '▸' : '▾'}</span>
                    <div class="dm-card-badges">${badges.join('')}</div>
                    <span class="dm-card-inline-preview">${escapeHtml(firstLinePreview)}</span>
                </div>
                <div class="dm-card-actions">
                    ${!item.summaryKo
            ? `<button type="button" class="menu_button dm-emoji-btn dm-action-translate" data-kind="${escapeHtml(item.kind)}" data-id="${escapeHtml(item.id)}" title="한글 번역" data-tooltip="한글 번역" aria-label="한글 번역">🌐</button>`
            : ''
        }
                    ${item.kind === 'chapter'
            ? `<button type="button" class="menu_button dm-emoji-btn dm-action-recompress-chapter" data-id="${escapeHtml(item.id)}" title="챕터 다시 요약(재압축)" data-tooltip="챕터 다시 요약(재압축)" aria-label="챕터 다시 요약(재압축)">🔄</button>`
            : item.stale && item.kind === 'episodic'
                ? `<button type="button" class="menu_button dm-emoji-btn dm-action-resummarize" data-start="${item.msgRange[0]}" data-end="${item.msgRange[1]}" title="변경된 구간 재요약" data-tooltip="변경된 구간 재요약" aria-label="변경된 구간 재요약">🔄</button>`
                : ''
        }
                    <button type="button" class="menu_button dm-emoji-btn dm-action-pin" data-kind="${escapeHtml(item.kind)}" data-id="${escapeHtml(item.id)}" title="${pinTooltip}" data-tooltip="${pinTooltip}" aria-label="${pinTooltip}">📌</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-action-mute" data-kind="${escapeHtml(item.kind)}" data-id="${escapeHtml(item.id)}" title="${muteTooltip}" data-tooltip="${muteTooltip}" aria-label="${muteTooltip}">${item.muted ? '🔊' : '🔇'}</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-action-edit" data-kind="${escapeHtml(item.kind)}" data-id="${escapeHtml(item.id)}" title="수정 및 자동 재임베딩" data-tooltip="수정 및 자동 재임베딩" aria-label="수정 및 자동 재임베딩">✏️</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-btn-danger dm-action-delete" data-kind="${escapeHtml(item.kind)}" data-id="${escapeHtml(item.id)}" title="기억 삭제" data-tooltip="기억 삭제" aria-label="기억 삭제">🗑️</button>
                </div>
            </div>
            ${bodyArea}
        </article>
    `;
}

/**
 * 주입 중인 기억 Raw Data 및 RAG 분석 렌더링 (DuckLore `<world_lore_and_plots>` 및 조건부 `<mentioned_npcs>` 포함)
 */
function renderRagDebugger(debug) {
    const summaryEl = document.getElementById('dm_debug_token_summary');
    const bodyEl = document.getElementById('dm_debugger_body');
    if (!bodyEl) return;

    if (!debug) {
        if (summaryEl) summaryEl.textContent = '기록 없음';
        bodyEl.innerHTML = `<div class="dm-empty-state">아직 실행된 기억 주입 기록이 없습니다. 대화를 진행하거나 [현재 입력 기준 주입 미리보기]를 눌러 확인하세요.</div>`;
        return;
    }

    if (summaryEl) {
        summaryEl.textContent = `총 ${debug.totalTokens} / ${debug.tokenBudget} 토큰 (정적 ${debug.staticTokens} + 동적 ${debug.dynamicTokens})`;
    }

    const reasonLabel = (s) => {
        if (s.reason === 'pinned_emotion') return '📌 고정 감정(Ducky)';
        if (s.reason === 'core_emotion') return '💕 핵심 감정(Ducky)';
        if (s.reason === 'rag_emotion') return '🐤 감정 RAG(Ducky)';
        if (s.pinned || s.reason === 'pinned') return '📌 고정(Pin)';
        if (s.reason === 'recent') return '🕒 최신 기억';
        if (s.kind === 'chapter') return '📚 챕터 검색';
        return '🔍 임베딩 검색';
    };

    const rowsHtml = (debug.selected || []).length
        ? `
        <table class="dm-debug-table">
            <thead>
                <tr>
                    <th>구간 / 주입 사유</th>
                    <th>유사도</th>
                    <th>키워드</th>
                    <th>최종점수</th>
                    <th>토큰</th>
                    <th>매칭 키워드 / 주입된 요약 전문</th>
                </tr>
            </thead>
            <tbody>
                ${debug.selected
            .map((s) => {
                const range = Array.isArray(s.msgRange) ? `#${s.msgRange[0] + 1}~#${s.msgRange[1] + 1}` : '-';
                const fullSummaryText = stripParentheticalKorean(s.summaryFull || s.summaryPreview || '');
                return `
                            <tr>
                                <td><strong>${escapeHtml(range)}</strong><br/><span class="dm-muted-small">${reasonLabel(s)}</span></td>
                                <td>${Number(s.vectorScore).toFixed(3)}</td>
                                <td>${Number(s.keywordScore).toFixed(3)}</td>
                                <td><strong>${Number(s.finalScore).toFixed(3)}</strong></td>
                                <td>${s.tokens}</td>
                                <td>
                                    <div class="dm-muted-small">${escapeHtml((s.matchedKeywords || []).join(', '))}</div>
                                    <details class="dm-summary-details" open>
                                        <summary class="dm-summary-collapse-bar">
                                            <span class="dm-summary-preview-line">${escapeHtml(fullSummaryText.split('\n')[0] || '')}</span>
                                        </summary>
                                        <div style="white-space: pre-line; margin-top: 4px;">${escapeHtml(fullSummaryText)}</div>
                                    </details>
                                </td>
                            </tr>
                        `;
            })
            .join('')}
            </tbody>
        </table>
        `
        : `<div class="dm-muted-small">선택되어 주입된 기억이 없습니다.</div>`;

    const mentionedList = Array.isArray(debug.mentionedNpcs) ? debug.mentionedNpcs : [];
    const mentionedBadgesHtml =
        mentionedList.length > 0
            ? mentionedList
                  .map(
                      (m) =>
                          `<span class="dm-badge dm-badge-active">👤 ${escapeHtml(m.name_ko || m.name_en)} (키워드: "${escapeHtml(m.matchedKeyword)}")</span>`,
                  )
                  .join(' ')
            : `<span class="dm-muted-small">이번 턴 언급된 NPC 없음 (NPC 주입 토큰 0원 방어 작동)</span>`;

    const duckLoreDebugHtml = `
        <div class="dm-sub-block">
            <div class="dm-sub-block-header">
                <h4>📖 세계관 수첩 (DuckLore) 분리 주입 현황</h4>
                <span class="dm-muted-small">정적 로어 ${debug.worldLoreTokens ?? 0}t · 조건부 NPC ${debug.mentionedNpcsTokens ?? 0}t</span>
            </div>
            <div class="dm-form-grid">
                <div>
                    <div class="dm-label">상단 고정 <code>&lt;world_lore_and_plots&gt;</code> (${debug.worldLoreTokens ?? 0} 토큰 · 영구변화 ${debug.worldLoreCounts?.permanent ?? 0}건 / 복선 ${debug.worldLoreCounts?.plots ?? 0}건)</div>
                    <pre class="dm-debug-pre">${escapeHtml(debug.worldLorePrompt || '(주입된 영구 설정 변화 · 진행중 복선 없음)')}</pre>
                </div>
                <div>
                    <div class="dm-label">하단 조건부 동적 <code>&lt;mentioned_npcs&gt;</code> (${debug.mentionedNpcsTokens ?? 0} 토큰 · 매칭 ${mentionedList.length}명)</div>
                    <div class="dm-inline-row" style="margin-bottom: 5px;">${mentionedBadgesHtml}</div>
                    <pre class="dm-debug-pre">${escapeHtml(debug.mentionedNpcsPrompt || '(언급된 NPC 없음 — 0 토큰)')}</pre>
                </div>
            </div>
        </div>
    `;

    const rawJsonPayload = JSON.stringify(
        {
            timestamp: new Date(debug.timestamp).toISOString(),
            embeddingActive: Boolean(debug.embeddingActive),
            tokenBudget: debug.tokenBudget,
            tokens: {
                static: debug.staticTokens,
                dynamic: debug.dynamicTokens,
                worldLoreStatic: debug.worldLoreTokens ?? 0,
                mentionedNpcsDynamic: debug.mentionedNpcsTokens ?? 0,
                total: debug.totalTokens,
            },
            injectionPlacement: {
                static: { key: 'DuckMemory_Static', position: debug.staticPosition, role: debug.staticRole },
                dynamic: { key: 'DuckMemory_Dynamic', position: 'IN_CHAT', depth: debug.dynamicDepth, role: debug.dynamicRole },
            },
            duckLore: {
                worldLoreCounts: debug.worldLoreCounts || { permanent: 0, plots: 0 },
                worldLorePrompt: debug.worldLorePrompt || '',
                mentionedNpcs: mentionedList,
                mentionedNpcsPrompt: debug.mentionedNpcsPrompt || '',
            },
            queryRaw: debug.queryRaw,
            queryRewritten: debug.queryRewritten,
            selectedMemories: (debug.selected || []).map((s) => ({
                id: s.id,
                kind: s.kind,
                reason: s.reason || (s.pinned ? 'pinned' : 'rag'),
                msgRange: s.msgRange,
                vectorScore: s.vectorScore,
                keywordScore: s.keywordScore,
                finalScore: s.finalScore,
                tokens: s.tokens,
                matchedKeywords: s.matchedKeywords,
                summary: s.summaryFull || s.summaryPreview,
            })),
        },
        null,
        2,
    );

    bodyEl.innerHTML = `
        <div class="dm-sub-block">
            <div class="dm-muted-small">
                실행 시각: ${new Date(debug.timestamp).toLocaleString('ko-KR')} |
                임베딩 검색: <strong>${debug.embeddingActive ? '활성 (gemini-embedding-001)' : '키워드 폴백'}</strong> |
                최신 포함: ${debug.recentCount ?? 0}건 |
                오래된 기억 검색 후보: ${debug.candidateCount ?? 0}건
            </div>
            <div><strong>검색 기준 입력(Query):</strong> ${escapeHtml(debug.queryRaw || '(없음)')}</div>
            ${debug.queryRewritten ? `<div><strong>영문 재작성 쿼리:</strong> ${escapeHtml(debug.queryRewritten)}</div>` : ''}
            ${debug.queryEmbedError ? `<div class="dm-test-err"><strong>임베딩 폴백 사유:</strong> ${escapeHtml(debug.queryEmbedError)}</div>` : ''}
        </div>
        ${duckLoreDebugHtml}
        ${rowsHtml}
        <div class="dm-form-grid">
            <div>
                <div class="dm-label">상단 정적 주입 Raw Prompt (${debug.staticTokens} 토큰 · ${escapeHtml(debug.staticPosition || 'BEFORE_PROMPT')})</div>
                <pre class="dm-debug-pre">${escapeHtml(debug.staticPrompt || '(주입 없음)')}</pre>
            </div>
            <div>
                <div class="dm-label">하단 동적 주입 Raw Prompt (${debug.dynamicTokens} 토큰 · IN_CHAT Depth ${debug.dynamicDepth ?? 3})</div>
                <pre class="dm-debug-pre">${escapeHtml(debug.dynamicPrompt || '(주입 없음)')}</pre>
            </div>
        </div>
        <details class="dm-collapsible">
            <summary class="dm-collapsible-header">
                <span><i class="fa-solid fa-code"></i> 주입 기억 Raw JSON 데이터 보기</span>
                <span class="dm-muted-small">${(debug.selected || []).length}건</span>
            </summary>
            <div class="dm-collapsible-body">
                <pre id="dm_raw_json_pre" class="dm-debug-pre">${escapeHtml(rawJsonPayload)}</pre>
            </div>
        </details>
    `;
}

/**
 * 실패 큐 리스트 렌더링
 */
function renderFailedQueue(failedQueue) {
    const container = document.getElementById('dm_failed_queue_list');
    if (!container) return;

    if (!Array.isArray(failedQueue) || failedQueue.length === 0) {
        container.innerHTML = `<div class="dm-muted-small">실패한 요약 구간이 없습니다.</div>`;
        return;
    }

    container.innerHTML = failedQueue
        .map((f) => {
            const range = `#${f.msgRange[0] + 1} ~ #${f.msgRange[1] + 1}`;
            return `
                <div class="dm-failed-item">
                    <div>
                        <strong>${escapeHtml(range)}</strong> (시도 ${f.attempts || 1}회) —
                        <span>${escapeHtml(f.reason || '오류')}</span>
                    </div>
                    <div class="dm-inline-row">
                        <button type="button" class="menu_button dm-action-retry-one" data-fail-id="${escapeHtml(f.id)}">재요약</button>
                        <button type="button" class="menu_button dm-action-remove-fail" data-fail-id="${escapeHtml(f.id)}">삭제</button>
                    </div>
                </div>
            `;
        })
        .join('');
}

/**
 * 연결 프로필 드롭다운 2종 동시 채우기 (`extension_settings.connectionManager.profiles`)
 * - 1) `#dm_set_profile`: DuckMemory용 연결 프로필 (요약 · 감정 · 번역 · 수첩)
 * - 2) `#dm_set_db_profile`: DuckBoard용 연결 프로필 (최상단 "DuckMemory 프로필과 동일 (기본값)" + 삭제된 ID 선택 시 자동 폴백 표시)
 */
export function populateConnectionProfiles(selectedSummaryId, selectedBoardId) {
    const profiles = getConnectionProfiles();
    const settings = getSettings();

    const selectSummary = document.getElementById('dm_set_profile');
    if (selectSummary) {
        const currentVal = selectedSummaryId ?? settings.summaryProfileId ?? '';
        const options = [`<option value="">-- SillyTavern 연결 프로필을 선택하세요 --</option>`];
        for (const p of profiles) {
            const meta = [p.api, p.model].filter(Boolean).join(' / ');
            const label = meta ? `${p.name} (${meta})` : p.name;
            const selected = p.id === currentVal ? 'selected' : '';
            options.push(`<option value="${escapeHtml(p.id)}" ${selected}>${escapeHtml(label)}</option>`);
        }
        if (currentVal && !profiles.some((p) => p.id === currentVal)) {
            options.push(
                `<option value="${escapeHtml(currentVal)}" selected>[삭제되었거나 찾을 수 없는 프로필: ${escapeHtml(currentVal)}]</option>`,
            );
        }
        selectSummary.innerHTML = options.join('');
    }

    const selectBoard = document.getElementById('dm_set_db_profile');
    if (selectBoard) {
        const currentBoardVal = selectedBoardId ?? settings.duckBoardProfileId ?? '';
        const boardOptions = [`<option value="" ${!currentBoardVal ? 'selected' : ''}>DuckMemory 프로필과 동일 (기본값)</option>`];
        for (const p of profiles) {
            const meta = [p.api, p.model].filter(Boolean).join(' / ');
            const label = meta ? `${p.name} (${meta})` : p.name;
            const selected = p.id === currentBoardVal ? 'selected' : '';
            boardOptions.push(`<option value="${escapeHtml(p.id)}" ${selected}>${escapeHtml(label)}</option>`);
        }
        if (currentBoardVal && !profiles.some((p) => p.id === currentBoardVal)) {
            boardOptions.push(
                `<option value="${escapeHtml(currentBoardVal)}" selected>[삭제된 프로필: ${escapeHtml(currentBoardVal)} → DuckMemory 프로필로 자동 폴백됨]</option>`,
            );
        }
        selectBoard.innerHTML = boardOptions.join('');
    }
}

/**
 * [화면 2] 설정 입력 폼 동기화
 */
function syncSettingsForm(settings) {
    populateConnectionProfiles(settings.summaryProfileId, settings.duckBoardProfileId);

    const setChecked = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.checked = Boolean(val);
    };
    const setValue = (id, val) => {
        const el = document.getElementById(id);
        if (el && document.activeElement !== el) {
            el.value = String(val ?? '');
        }
    };

    setChecked('dm_set_enabled', settings.enabled);
    setChecked('dm_set_force_temp', settings.forceTemperature);
    setChecked('dm_set_auto_translate', settings.autoTranslateKo);
    setChecked('dm_set_db_enabled', settings.duckBoardEnabled);
    setChecked('dm_set_db_force_temp', settings.duckBoardForceTemperature);
    setChecked('dm_set_db_auto_gen', settings.duckBoardAutoGenerateOnSummary);
    setValue('dm_set_db_public_turns', settings.duckBoardPublicTurnCount);
    setValue('dm_set_db_char_rate', settings.duckBoardCharAppearRate);
    setValue('dm_set_db_npc_rate', settings.duckBoardNpcCameoRate);
    setChecked('dm_set_db_rumor_inject', settings.duckBoardRumorInjectEnabled);
    setValue('dm_set_gemini_key', settings.geminiApiKey);
    setValue('dm_set_embed_dim', settings.embeddingDimension);
    setValue('dm_set_summary_interval', settings.summaryInterval);

    // 고급 설정
    setValue('dm_set_delay_buffer', settings.delayBuffer);
    setValue('dm_set_token_trigger', settings.tokenTriggerThreshold);
    setValue('dm_set_token_cap', settings.tokenBudgetCap);
    setValue('dm_set_recent_count', settings.recentMemoryCount);
    setValue('dm_set_chapter_interval', settings.chapterCompressionInterval);
    setValue('dm_set_vec_weight', settings.vectorWeight);
    const vecVal = document.getElementById('dm_vec_weight_val');
    const kwVal = document.getElementById('dm_kw_weight_val');
    if (vecVal) vecVal.textContent = Number(settings.vectorWeight).toFixed(2);
    if (kwVal) kwVal.textContent = Number(settings.keywordWeight).toFixed(2);

    setValue('dm_set_min_score', settings.minScoreThreshold);
    setValue('dm_set_topk', settings.topK);
    setValue('dm_set_summary_max_tokens', settings.summaryMaxTokens);
    setChecked('dm_set_query_rewrite', settings.enableQueryRewrite);
    setValue('dm_set_static_pos', settings.staticPromptPosition);
    setValue('dm_set_static_role', settings.staticPromptRole);
    setValue('dm_set_static_tag', settings.staticWrapperTag);
    setValue('dm_set_dynamic_depth', settings.dynamicPromptDepth);
    setValue('dm_set_dynamic_role', settings.dynamicPromptRole);
    setValue('dm_set_dynamic_tag', settings.dynamicWrapperTag);
    setChecked('dm_set_scan_wi', settings.scanForWorldInfo);
}

/**
 * 모든 DOM 이벤트 바인딩
 */
function bindAllEvents() {
    // 확장 패널 진입 버튼들
    document.getElementById('dm_open_modal_btn')?.addEventListener('click', () => openMainModal('memory'));
    document.getElementById('dm_open_settings_tab_btn')?.addEventListener('click', () => openMainModal('settings'));
    document.getElementById('dm_drawer_enabled')?.addEventListener('change', (e) => {
        const enabled = e.target.checked;
        updateSettings({ enabled });
        if (!enabled) clearInjectedPrompts();
        refreshAllUI();
    });

    document.getElementById('dm_drawer_duckboard_enabled')?.addEventListener('change', (e) => {
        const enabled = e.target.checked;
        updateSettings({ duckBoardEnabled: enabled });
        syncDuckBoardWandButton();
        if (!enabled) {
            clearRumorPrompt();
        }
    });

    document.getElementById('dm_drawer_use_world_info')?.addEventListener('change', (e) => {
        updateSettings({ useWorldInfo: e.target.checked });
    });

    // 모달 닫기 및 탭 전환
    document.getElementById('dm_modal_close_btn')?.addEventListener('click', closeMainModal);
    document.getElementById('duckmemory_modal_backdrop')?.addEventListener('click', (e) => {
        if (e.target.id === 'duckmemory_modal_backdrop') closeMainModal();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            const backdrop = document.getElementById('duckmemory_modal_backdrop');
            if (backdrop && !backdrop.classList.contains('dm-hidden')) {
                closeMainModal();
            }
        }
    });

    document.getElementById('dm_tab_btn_memory')?.addEventListener('click', () => switchTab('memory'));
    document.getElementById('dm_tab_btn_ducky')?.addEventListener('click', () => switchTab('ducky'));
    document.getElementById('dm_tab_btn_lore')?.addEventListener('click', () => switchTab('lore'));
    document.getElementById('dm_tab_btn_manual')?.addEventListener('click', () => switchTab('manual'));
    document.getElementById('dm_tab_btn_injected')?.addEventListener('click', () => switchTab('injected'));
    document.getElementById('dm_tab_btn_settings')?.addEventListener('click', () => switchTab('settings'));

    // 요약 안 된 구간(ex. #11 ~ #20) 원클릭 수동 요약 위임 핸들러
    const handleGapSummarizeClick = async (e) => {
        const gapBtn = e.target.closest('.dm-action-summarize-gap');
        if (!gapBtn) return;
        const start = Number(gapBtn.dataset.start);
        const end = Number(gapBtn.dataset.end);
        gapBtn.disabled = true;
        gapBtn.textContent = `⏳ #${start + 1}~#${end + 1} 요약 중...`;
        try {
            await runManualBatchSummary(start + 1, end + 1);
            notify('success', `#${start + 1} ~ #${end + 1} 미요약 구간 요약이 완료되었습니다.`);
        } catch (err) {
            notify('error', `구간 요약 실패: ${err.message}`);
        } finally {
            refreshAllUI();
        }
    };
    document.getElementById('dm_unsummarized_gaps_list')?.addEventListener('click', handleGapSummarizeClick);
    document.getElementById('dm_manual_gaps_box')?.addEventListener('click', handleGapSummarizeClick);

    // 상단 전체 번역 / 요약 1줄 접기 / 번역 1줄 접기 / 전체 일괄 삭제
    document.getElementById('dm_translate_all_btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
            const res = await translateAllUntranslated(({ done, total }) => {
                btn.textContent = `🌐 번역 중 (${done}/${total})...`;
            });
            if (res.total === 0) {
                notify('info', '번역이 필요한 미번역 기억이 없습니다.');
            } else {
                notify('success', `전체 한글 번역 완료: 성공 ${res.succeeded}건 / 실패 ${res.failed}건`);
            }
        } catch (err) {
            notify('error', `전체 번역 실패: ${err.message}`);
        } finally {
            btn.disabled = false;
            btn.textContent = '🌐 전체 번역';
            refreshAllUI();
        }
    });

    document.getElementById('dm_toggle_summary_collapse_btn')?.addEventListener('click', (e) => {
        allSummariesCollapsed = !allSummariesCollapsed;
        collapsedCardKeys.clear();
        e.currentTarget.textContent = allSummariesCollapsed ? '📂 요약 펼치기' : '📁 요약 접기';
        const store = getChatStore();
        if (store) renderMemoryList(store);
    });

    document.getElementById('dm_toggle_ko_collapse_btn')?.addEventListener('click', (e) => {
        allKoCollapsed = !allKoCollapsed;
        e.currentTarget.textContent = allKoCollapsed ? '🔼 번역 펼치기' : '🔽 번역 접기';
        document.querySelectorAll('#dm_memory_list .dm-ko-details').forEach((el) => {
            el.open = !allKoCollapsed;
        });
    });

    document.getElementById('dm_delete_all_memories_btn')?.addEventListener('click', async () => {
        const store = getChatStore();
        const total = (store?.memories.length || 0) + (store?.chapters.length || 0);
        if (total === 0) {
            notify('info', '삭제할 요약 기억이 없습니다.');
            return;
        }
        if (
            !window.confirm(
                `현재 채팅의 요약된 기억(${store.memories.length}개)과 챕터(${store.chapters.length}개)를 모두 삭제하시겠습니까?\n(삭제된 과거 구간은 임의로 자동 재요약되지 않습니다.)`,
            )
        ) {
            return;
        }
        const res = await deleteAllMemories();
        editingKey = null;
        notify('info', `요약 일괄 삭제 완료: 단기 기억 ${res.deletedMemories}개, 챕터 ${res.deletedChapters}개 삭제됨`);
        refreshAllUI();
    });

    // 기억 목록 검색/필터
    document.getElementById('dm_memory_search')?.addEventListener('input', () => {
        const store = getChatStore();
        if (store) renderMemoryList(store);
    });
    document.getElementById('dm_memory_filter')?.addEventListener('change', () => {
        const store = getChatStore();
        if (store) renderMemoryList(store);
    });

    // 기억 카드 위임 클릭 핸들러 (Pin, Mute, Edit, Save+Reembed, Delete, Resummarize)
    document.getElementById('dm_memory_list')?.addEventListener('click', handleMemoryCardClick);

    // 전체 기억 재임베딩 버튼
    document.getElementById('dm_bulk_reembed_btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const settings = getSettings();
        btn.disabled = true;
        try {
            const res = await reembedAllMemories(settings.embeddingDimension, ({ done, total }) => {
                btn.textContent = `재임베딩 중 (${done}/${total})...`;
            });
            notify('success', `재임베딩 완료: 성공 ${res.succeeded}건 / 실패 ${res.failed}건`);
        } catch (err) {
            notify('error', `전체 재임베딩 오류: ${err.message}`);
        } finally {
            btn.disabled = false;
            btn.innerHTML = `<i class="fa-solid fa-rotate"></i> 전체 기억 재임베딩`;
            refreshAllUI();
        }
    });

    // 현재 입력 기준 주입 시뮬레이션 & Raw JSON 복사
    document.getElementById('dm_preview_injection_btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = '⏳ 검색 및 주입 계산 중...';
        try {
            const debug = await previewAndSyncInjection();
            if (debug) {
                notify('success', `주입 갱신 완료: 총 ${debug.totalTokens}/${debug.tokenBudget} 토큰 (기억 ${debug.selected.length}건)`);
            } else {
                notify('warning', '주입을 실행할 수 있는 1:1 채팅 상태가 아닙니다.');
            }
        } catch (err) {
            notify('error', `주입 시뮬레이션 실패: ${err.message}`);
        } finally {
            btn.disabled = false;
            btn.textContent = '🔄 현재 입력 기준 주입 미리보기';
            refreshAllUI();
        }
    });

    document.getElementById('dm_copy_raw_json_btn')?.addEventListener('click', async () => {
        const pre = document.getElementById('dm_raw_json_pre');
        const text = pre?.textContent || '';
        if (!text.trim()) {
            notify('warning', '복사할 주입 Raw JSON 데이터가 없습니다. 먼저 주입 미리보기를 실행해 주세요.');
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            notify('success', '주입 중인 기억 Raw JSON이 클립보드에 복사되었습니다.');
        } catch {
            notify('warning', '클립보드 복사에 실패했습니다. 아래 Raw JSON 영역에서 직접 복사해 주세요.');
        }
    });

    // 수동 요약 보조 버튼들
    document.getElementById('dm_manual_fill_unsummarized_btn')?.addEventListener('click', () => {
        const stats = getUnsummarizedStats();
        const ctx = getSTContext();
        const total = ctx?.chat?.length || 0;
        if (total === 0) return;
        const startInput = document.getElementById('dm_manual_start');
        const endInput = document.getElementById('dm_manual_end');
        if (startInput) startInput.value = String(Math.min(total, stats.nextStartIndex + 1));
        if (endInput) endInput.value = String(total);
    });

    document.getElementById('dm_manual_run_btn')?.addEventListener('click', handleManualBatchRun);
    document.getElementById('dm_manual_cancel_btn')?.addEventListener('click', () => {
        cancelManualFlag = true;
    });

    // 실패 큐 재시도 / 비우기
    document.getElementById('dm_retry_all_failed_btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
            const res = await retryFailedSummaries(undefined, ({ done, total }) => {
                btn.textContent = `재요약 중 (${done}/${total})...`;
            });
            notify('success', `실패 큐 재요약 완료: 성공 ${res.succeeded}건 / 실패 ${res.failed}건`);
        } catch (err) {
            notify('error', `실패 큐 재요약 오류: ${err.message}`);
        } finally {
            btn.disabled = false;
            btn.textContent = '🔃 전체재요약';
            refreshAllUI();
        }
    });

    document.getElementById('dm_clear_failed_btn')?.addEventListener('click', async () => {
        await clearFailedQueue();
        notify('info', '실패 큐를 비웠습니다.');
        refreshAllUI();
    });

    document.getElementById('dm_failed_queue_list')?.addEventListener('click', async (e) => {
        const retryBtn = e.target.closest('.dm-action-retry-one');
        if (retryBtn) {
            const failId = retryBtn.dataset.failId;
            retryBtn.disabled = true;
            retryBtn.textContent = '재요약 중...';
            try {
                const res = await retryFailedSummaries(failId);
                if (res.succeeded > 0) notify('success', '해당 구간 재요약에 성공했습니다.');
                else notify('error', '해당 구간 재요약에 실패했습니다.');
            } catch (err) {
                notify('error', err.message);
            } finally {
                refreshAllUI();
            }
            return;
        }
        const delBtn = e.target.closest('.dm-action-remove-fail');
        if (delBtn) {
            await clearFailedQueue(delBtn.dataset.failId);
            refreshAllUI();
        }
    });

    // 수동 챕터 압축
    document.getElementById('dm_compress_chapter_btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
            const chap = await maybeCompressChapter(undefined, true);
            if (!chap) {
                notify('info', '압축할 미압축 단기 기억이 2개 이상 필요합니다.');
            }
        } catch (err) {
            notify('error', `챕터 압축 오류: ${err.message}`);
        } finally {
            btn.disabled = false;
            refreshAllUI();
        }
    });

    // JSON 백업 내보내기 / 가져오기
    document.getElementById('dm_export_json_btn')?.addEventListener('click', () => {
        try {
            const jsonText = exportChatBackupJson();
            const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            const { charName } = getParticipantNames();
            const safeName = charName.replace(/[^a-zA-Z0-9가-힣_-]/g, '_');
            a.href = url;
            a.download = `DuckMemory_${safeName}_${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            URL.revokeObjectURL(url);
            notify('success', '현재 채팅 기억 백업 JSON을 내보냈습니다 (API Key 제외됨).');
        } catch (err) {
            notify('error', err.message);
        }
    });

    document.getElementById('dm_import_json_btn')?.addEventListener('click', () => {
        document.getElementById('dm_import_json_file')?.click();
    });

    document.getElementById('dm_import_json_file')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            const text = await file.text();
            const res = await importChatBackupJson(text);
            notify('success', `백업 복원 완료: 단기 기억 ${res.memoriesCount}개, 챕터 ${res.chaptersCount}개`);
            refreshAllUI();
        } catch (err) {
            notify('error', `JSON 가져오기 실패: ${err.message}`);
        } finally {
            e.target.value = '';
        }
    });

    // ==================== [화면 2] 설정 바인딩 ====================
    bindSettingsEvents();
}

/**
 * 기억 카드 버튼 액션 처리
 */
async function handleMemoryCardClick(e) {
    // 카드 상단 좌측(화살표/배지/1줄 미리보기) 클릭 시 1줄 접기/펼치기 토글
    const toggleArea = e.target.closest('.dm-card-toggle-area');
    if (toggleArea) {
        const card = toggleArea.closest('.dm-memory-card');
        if (!card) return;
        const key = card.dataset.cardKey;
        const isCollapsed = card.classList.toggle('is-collapsed');
        const chevron = card.querySelector('.dm-card-chevron');
        if (chevron) chevron.textContent = isCollapsed ? '▸' : '▾';
        if (key) {
            if (isCollapsed) collapsedCardKeys.add(key);
            else collapsedCardKeys.delete(key);
        }
        return;
    }

    const translateBtn = e.target.closest('.dm-action-translate');
    if (translateBtn) {
        const kind = translateBtn.dataset.kind;
        const id = translateBtn.dataset.id;
        translateBtn.disabled = true;
        translateBtn.textContent = '⏳';
        try {
            await translateMemoryItem(id, kind);
            notify('success', '한글 번역이 완료되었습니다.');
        } catch (err) {
            notify('error', `한글 번역 실패: ${err.message}`);
        } finally {
            refreshAllUI();
        }
        return;
    }

    const pinBtn = e.target.closest('.dm-action-pin');
    if (pinBtn) {
        await toggleMemoryFlag(pinBtn.dataset.id, 'pinned', pinBtn.dataset.kind);
        refreshAllUI();
        return;
    }

    const muteBtn = e.target.closest('.dm-action-mute');
    if (muteBtn) {
        await toggleMemoryFlag(muteBtn.dataset.id, 'muted', muteBtn.dataset.kind);
        refreshAllUI();
        return;
    }

    const editBtn = e.target.closest('.dm-action-edit');
    if (editBtn) {
        const key = `${editBtn.dataset.kind}:${editBtn.dataset.id}`;
        editingKey = editingKey === key ? null : key;
        const store = getChatStore();
        if (store) renderMemoryList(store);
        return;
    }

    const cancelEditBtn = e.target.closest('.dm-action-cancel-edit');
    if (cancelEditBtn) {
        editingKey = null;
        const store = getChatStore();
        if (store) renderMemoryList(store);
        return;
    }

    const saveEditBtn = e.target.closest('.dm-action-save-edit');
    if (saveEditBtn) {
        const box = saveEditBtn.closest('.dm-edit-box');
        if (!box) return;
        const kind = saveEditBtn.dataset.kind;
        const id = saveEditBtn.dataset.id;
        const summary = box.querySelector('.dm-edit-summary')?.value || '';
        const timeLocation = box.querySelector('.dm-edit-timeloc')?.value || '';
        const keywordsEn = (box.querySelector('.dm-edit-kw-en')?.value || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        const keywordsKo = (box.querySelector('.dm-edit-kw-ko')?.value || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

        if (!summary.trim()) {
            notify('warning', '요약 본문을 입력해 주세요.');
            return;
        }

        saveEditBtn.disabled = true;
        saveEditBtn.textContent = '저장 및 재임베딩 중...';
        try {
            const res = await editMemoryAndReembed(id, { summary, timeLocation, keywordsEn, keywordsKo }, kind);
            editingKey = null;
            if (res.reembedded) {
                notify('success', '기억이 수정되고 자동 재임베딩이 완료되었습니다.');
            } else {
                notify('warning', `기억은 수정되었으나 재임베딩을 건너뛰었습니다: ${res.embedError || 'API Key 미설정'}`);
            }
        } catch (err) {
            notify('error', `기억 수정 실패: ${err.message}`);
        } finally {
            refreshAllUI();
        }
        return;
    }

    const deleteBtn = e.target.closest('.dm-action-delete');
    if (deleteBtn) {
        if (!window.confirm('이 기억을 정말 삭제하시겠습니까?')) return;
        await deleteMemory(deleteBtn.dataset.id, deleteBtn.dataset.kind);
        editingKey = null;
        notify('info', '기억이 삭제되었습니다.');
        refreshAllUI();
        return;
    }

    const resummBtn = e.target.closest('.dm-action-resummarize');
    if (resummBtn) {
        const start = Number(resummBtn.dataset.start);
        const end = Number(resummBtn.dataset.end);
        resummBtn.disabled = true;
        resummBtn.textContent = '⏳';
        try {
            await summarizeRangeNow(start, end);
            notify('success', `#${start + 1} ~ #${end + 1} 구간 재요약이 완료되었습니다.`);
        } catch (err) {
            notify('error', `재요약 실패: ${err.message}`);
        } finally {
            refreshAllUI();
        }
        return;
    }

    const recompressChapBtn = e.target.closest('.dm-action-recompress-chapter');
    if (recompressChapBtn) {
        const chapId = recompressChapBtn.dataset.id;
        recompressChapBtn.disabled = true;
        recompressChapBtn.textContent = '⏳';
        try {
            const chap = await recompressChapterById(chapId);
            if (chap) {
                notify('success', `#${chap.msgRange[0] + 1} ~ #${chap.msgRange[1] + 1} 챕터 재압축이 완료되었습니다.`);
            }
        } catch (err) {
            notify('error', `챕터 재압축 실패: ${err.message}`);
        } finally {
            refreshAllUI();
        }
    }
}

/**
 * 수동 구간 일괄 요약 실행 핸들러
 */
async function handleManualBatchRun() {
    if (isManualRunning) return;
    const fromVal = Number(document.getElementById('dm_manual_start')?.value);
    const toVal = Number(document.getElementById('dm_manual_end')?.value);
    const progressEl = document.getElementById('dm_manual_progress');
    const runBtn = document.getElementById('dm_manual_run_btn');
    const cancelBtn = document.getElementById('dm_manual_cancel_btn');

    if (!Number.isFinite(fromVal) || !Number.isFinite(toVal) || fromVal < 1 || toVal < fromVal) {
        notify('warning', '유효한 시작/끝 대화 번호를 입력해 주세요.');
        return;
    }

    isManualRunning = true;
    cancelManualFlag = false;
    if (runBtn) runBtn.disabled = true;
    cancelBtn?.classList.remove('dm-hidden');

    try {
        const res = await runManualBatchSummary(fromVal, toVal, {
            shouldCancel: () => cancelManualFlag,
            onProgress: ({ done, total, currentRange }) => {
                if (progressEl && currentRange) {
                    progressEl.textContent = `진행 중: ${done}/${total} 구간 처리 중 (#${currentRange[0] + 1} ~ #${currentRange[1] + 1})...`;
                }
            },
        });
        if (progressEl) {
            progressEl.textContent = cancelManualFlag
                ? `사용자에 의해 중단됨 (성공 ${res.succeeded} / 실패 ${res.failed})`
                : `일괄 요약 완료: 총 ${res.total}구간 (성공 ${res.succeeded} / 실패 ${res.failed})`;
        }
        notify('success', `수동 일괄 요약 완료 (성공 ${res.succeeded}, 실패 ${res.failed})`);
    } catch (err) {
        if (progressEl) progressEl.textContent = `오류: ${err.message}`;
        notify('error', `수동 요약 실패: ${err.message}`);
    } finally {
        isManualRunning = false;
        if (runBtn) runBtn.disabled = false;
        cancelBtn?.classList.add('dm-hidden');
        refreshAllUI();
    }
}

/**
 * 설정 화면 입력 바인딩
 */
function bindSettingsEvents() {
    // 기본 설정
    document.getElementById('dm_set_enabled')?.addEventListener('change', (e) => {
        const enabled = e.target.checked;
        updateSettings({ enabled });
        if (!enabled) clearInjectedPrompts();
        refreshAllUI();
    });

    document.getElementById('dm_set_profile')?.addEventListener('change', (e) => {
        updateSettings({ summaryProfileId: e.target.value });
    });

    const handleRefreshAllProfileDropdowns = () => {
        populateConnectionProfiles();
        const count = getConnectionProfiles().length;
        notify('info', `DuckMemory · DuckBoard 연결 프로필 목록을 동시에 새로고침했습니다 (${count}개 감지).`);
    };

    document.getElementById('dm_refresh_profiles_btn')?.addEventListener('click', handleRefreshAllProfileDropdowns);
    document.getElementById('dm_refresh_db_profiles_btn')?.addEventListener('click', handleRefreshAllProfileDropdowns);

    document.getElementById('dm_test_profile_btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const resultEl = document.getElementById('dm_test_profile_result');
        const profileId = document.getElementById('dm_set_profile')?.value || '';
        const forceTemp = Boolean(document.getElementById('dm_set_force_temp')?.checked);
        btn.disabled = true;
        if (resultEl) {
            resultEl.className = 'dm-test-result';
            resultEl.textContent = '연결 프로필 테스트 중...';
        }
        try {
            const res = await testSummaryProfileConnection(profileId, forceTemp);
            if (resultEl) {
                resultEl.className = 'dm-test-result dm-test-ok';
                resultEl.textContent = `성공 (${res.elapsedMs}ms) — 응답: ${res.rawPreview}`;
            }
        } catch (err) {
            if (resultEl) {
                resultEl.className = 'dm-test-result dm-test-err';
                resultEl.textContent = `실패: ${err.message}`;
            }
        } finally {
            btn.disabled = false;
        }
    });

    document.getElementById('dm_set_force_temp')?.addEventListener('change', (e) => {
        updateSettings({ forceTemperature: e.target.checked });
    });

    document.getElementById('dm_set_auto_translate')?.addEventListener('change', (e) => {
        updateSettings({ autoTranslateKo: e.target.checked });
    });

    document.getElementById('dm_set_gemini_key')?.addEventListener('input', (e) => {
        updateSettings({ geminiApiKey: e.target.value.trim() });
    });

    document.getElementById('dm_set_gemini_key')?.addEventListener('change', (e) => {
        updateSettings({ geminiApiKey: e.target.value.trim() });
        refreshAllUI();
    });

    document.getElementById('dm_toggle_key_vis_btn')?.addEventListener('click', (e) => {
        const input = document.getElementById('dm_set_gemini_key');
        if (!input) return;
        const isPassword = input.type === 'password';
        input.type = isPassword ? 'text' : 'password';
        e.currentTarget.innerHTML = isPassword
            ? `<i class="fa-solid fa-eye-slash"></i> 숨김`
            : `<i class="fa-solid fa-eye"></i> 표시`;
    });

    document.getElementById('dm_test_embed_btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const resultEl = document.getElementById('dm_test_embed_result');
        const apiKey = document.getElementById('dm_set_gemini_key')?.value.trim() || '';
        const dim = Number(document.getElementById('dm_set_embed_dim')?.value || 768);
        btn.disabled = true;
        if (resultEl) {
            resultEl.className = 'dm-test-result';
            resultEl.textContent = 'gemini-embedding-001 연결 테스트 중...';
        }
        try {
            const res = await testEmbeddingConnection(apiKey, dim);
            if (resultEl) {
                resultEl.className = 'dm-test-result dm-test-ok';
                resultEl.textContent = `성공 (${res.elapsedMs}ms) — 차원: ${res.dimension}, L2 정규화: ${res.normalized ? '적용됨' : '원본(3072)'}, 벡터 Norm: ${res.norm}`;
            }
        } catch (err) {
            if (resultEl) {
                resultEl.className = 'dm-test-result dm-test-err';
                resultEl.textContent = `실패: ${err.message}`;
            }
        } finally {
            btn.disabled = false;
        }
    });

    document.getElementById('dm_set_embed_dim')?.addEventListener('change', (e) => {
        updateSettings({ embeddingDimension: Number(e.target.value) });
        refreshAllUI();
    });

    document.getElementById('dm_set_summary_interval')?.addEventListener('change', (e) => {
        const raw = Number(e.target.value);
        if (!Number.isFinite(raw) || raw < SUMMARY_INTERVAL_MIN || raw > SUMMARY_INTERVAL_MAX) {
            notify('warning', `자동 요약 대화 개수는 ${SUMMARY_INTERVAL_MIN}~${SUMMARY_INTERVAL_MAX} 사이여야 합니다.`);
        }
        const saved = updateSettings({ summaryInterval: raw });
        e.target.value = String(saved.summaryInterval);
        refreshAllUI();
    });

    // 고급 설정 바인딩
    const bindNumber = (id, key) => {
        document.getElementById(id)?.addEventListener('change', (e) => {
            const saved = updateSettings({ [key]: Number(e.target.value) });
            e.target.value = String(saved[key]);
            refreshAllUI();
        });
    };
    const bindSelectOrText = (id, key) => {
        document.getElementById(id)?.addEventListener('change', (e) => {
            const saved = updateSettings({ [key]: e.target.value });
            e.target.value = String(saved[key]);
        });
    };
    const bindCheck = (id, key) => {
        document.getElementById(id)?.addEventListener('change', (e) => {
            updateSettings({ [key]: e.target.checked });
        });
    };

    document.getElementById('dm_set_db_enabled')?.addEventListener('change', (e) => {
        updateSettings({ duckBoardEnabled: e.target.checked });
        syncDuckBoardWandButton();
        if (!e.target.checked) {
            clearRumorPrompt();
        }
        refreshAllUI();
    });
    document.getElementById('dm_set_db_profile')?.addEventListener('change', (e) => {
        updateSettings({ duckBoardProfileId: e.target.value });
    });
    document.getElementById('dm_set_db_force_temp')?.addEventListener('change', (e) => {
        updateSettings({ duckBoardForceTemperature: e.target.checked });
    });
    document.getElementById('dm_test_db_profile_btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const resultEl = document.getElementById('dm_test_db_profile_result');
        const dbProfileId = document.getElementById('dm_set_db_profile')?.value ?? '';
        const dbForceTemp = Boolean(document.getElementById('dm_set_db_force_temp')?.checked);
        btn.disabled = true;
        if (resultEl) {
            resultEl.className = 'dm-test-result';
            resultEl.textContent = 'DuckBoard 연결 프로필 테스트 중...';
        }
        try {
            const res = await testDuckBoardProfileConnection(dbProfileId, dbForceTemp);
            if (resultEl) {
                const tempLabel = res.forcedTemp !== null ? `Temp ${res.forcedTemp} 강제` : '프로필 기본 Temp';
                const fbLabel = res.usedFallback ? ' [DuckMemory 프로필로 자동 폴백됨]' : '';
                resultEl.className = 'dm-test-result dm-test-ok';
                resultEl.textContent = `성공 (${res.elapsedMs}ms · 프로필: ${res.profileName}${fbLabel} · ${tempLabel}) — 응답: ${res.rawPreview}`;
            }
        } catch (err) {
            if (resultEl) {
                resultEl.className = 'dm-test-result dm-test-err';
                resultEl.textContent = `실패: ${err.message}`;
            }
        } finally {
            btn.disabled = false;
        }
    });
    bindCheck('dm_set_db_auto_gen', 'duckBoardAutoGenerateOnSummary');
    bindNumber('dm_set_db_public_turns', 'duckBoardPublicTurnCount');
    bindNumber('dm_set_db_char_rate', 'duckBoardCharAppearRate');
    bindNumber('dm_set_db_npc_rate', 'duckBoardNpcCameoRate');
    bindCheck('dm_set_db_rumor_inject', 'duckBoardRumorInjectEnabled');

    bindNumber('dm_set_delay_buffer', 'delayBuffer');
    bindNumber('dm_set_token_trigger', 'tokenTriggerThreshold');
    bindNumber('dm_set_token_cap', 'tokenBudgetCap');
    bindNumber('dm_set_recent_count', 'recentMemoryCount');
    bindNumber('dm_set_chapter_interval', 'chapterCompressionInterval');
    bindNumber('dm_set_min_score', 'minScoreThreshold');
    bindNumber('dm_set_topk', 'topK');
    bindNumber('dm_set_summary_max_tokens', 'summaryMaxTokens');
    bindNumber('dm_set_dynamic_depth', 'dynamicPromptDepth');

    document.getElementById('dm_set_vec_weight')?.addEventListener('input', (e) => {
        const saved = updateSettings({ vectorWeight: Number(e.target.value) });
        const vecVal = document.getElementById('dm_vec_weight_val');
        const kwVal = document.getElementById('dm_kw_weight_val');
        if (vecVal) vecVal.textContent = Number(saved.vectorWeight).toFixed(2);
        if (kwVal) kwVal.textContent = Number(saved.keywordWeight).toFixed(2);
    });

    bindCheck('dm_set_query_rewrite', 'enableQueryRewrite');
    bindCheck('dm_set_scan_wi', 'scanForWorldInfo');

    bindSelectOrText('dm_set_static_pos', 'staticPromptPosition');
    bindSelectOrText('dm_set_static_role', 'staticPromptRole');
    bindSelectOrText('dm_set_static_tag', 'staticWrapperTag');
    bindSelectOrText('dm_set_dynamic_role', 'dynamicPromptRole');
    bindSelectOrText('dm_set_dynamic_tag', 'dynamicWrapperTag');
}
