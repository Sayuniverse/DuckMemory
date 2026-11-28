/**
 * DuckBoard - 세계관 적응형 한국어 커뮤니티 UI 컨트롤러 (DCInside + Reddit + X 감성)
 * - 진입 경로: DuckMemory 설정에서 DuckBoard 활성화(ON) 시 요술봉(#extensionsMenu)에 'DuckBoard' 버튼 노출
 * - 개념글 컨셉 완전 제거 & 세계관 자동 적응형 다중 카테고리(5~6개) 필터 탭 + 파스텔 배지 컬러
 * - 수동 [새로고침] 시 모드 A / 모드 B에 따른 실시간 로딩 문구 피드백 표시
 * - 헤더 [⚙️ 카테고리 편집]으로 게시판 이름 및 카테고리 수동 수정·세계관 자동 재추출 지원
 * - 스태거드 타임스탬프(방금 전, 4분 전, 11분 전... / 밀려난 배치는 3시간 전, 어제, N일 전)
 * - 댓글 내 원글 작성자 대댓글에 [글쓴이] 배지(isOp) 표시
 */

import {
    addUserComment,
    createUserPost,
    ensureDuckBoardCategories,
    formatStaggeredPostTime,
    generateCommunityReactionToUser,
    generateMoreCommentsForPost,
    getDuckBoardRefreshStatus,
    getDuckBoardStore,
    incrementPostView,
    inferWorldCategoriesFromSetting,
    POSTS_PER_PAGE,
    queuePostRumorForChat,
    refreshDuckBoardPosts,
    resetDuckBoardStateOnChatSwitch,
    resolveManualRefreshMode,
    setDuckBoardUIUpdateHook,
    syncDuckBoardLastGeneratedMsgId,
    togglePostLike,
    updateDuckBoardCategoriesManual,
} from './duckBoard.js';
import { getSettings } from './settings.js';
import { getParticipantNames, isOneToOneChat, notify } from './stBridge.js';
import { escapeHtml } from './utils.js';

let isBoardMounted = false;
let currentView = 'list'; // 'list' | 'detail'
let currentCategoryFilter = 'all'; // 'all' | categoryName
let currentPage = 1;
let currentPostId = null;
let isComposeOpen = false;
let isCatEditorOpen = false;

/**
 * 카테고리명에 따른 결정론적 파스텔 컬러 인덱스(0~6) 산출
 * @param {string} catName
 * @param {string[]} categoriesList
 * @returns {number}
 */
function getCategoryColorIndex(catName, categoriesList = []) {
    const clean = String(catName || '잡담').trim();
    const idx = Array.isArray(categoriesList) ? categoriesList.indexOf(clean) : -1;
    if (idx >= 0) return idx % 7;
    let hash = 0;
    for (let i = 0; i < clean.length; i++) {
        hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
    }
    return hash % 7;
}

/**
 * 유동닉 여부 판별 (괄호 IP 포함 형태: ㅇㅇ(118.235))
 */
function isDynamicNick(nick) {
    return /\(\d{1,3}\.\d{1,3}\)/.test(String(nick || ''));
}

/**
 * 닉네임 HTML 포맷 (캐릭터 본인 / 사용자 / 고정닉 / 유동닉 + 원글 작성자 글쓴이 배지 구분)
 * - NPC 카메오(isNpcCameo)는 정체를 대놓고 스포일러하지 않고 일반 고정닉처럼 자연스럽게 표시하되 툴팁으로만 은근한 힌트 제공
 */
function formatAuthorHtml(author, isChar, isUser, charFixedNick = '', isOp = false, isNpcCameo = false) {
    const safe = escapeHtml(author || 'ㅇㅇ(118.235)');
    const matchedChar = Boolean(isChar) || (Boolean(charFixedNick) && author === charFixedNick);
    const opBadge = isOp ? ` <span class="db-op-badge" title="원글 작성자">글쓴이</span>` : '';

    if (matchedChar) {
        const { charName } = getParticipantNames();
        return `<span class="db-nick db-nick-char" title="캐릭터 본인 (${escapeHtml(charName)})">${safe} <span class="db-char-tag">★${escapeHtml(charName)}</span>${opBadge}</span>`;
    }
    if (isUser) {
        return `<span class="db-nick db-nick-user">${safe} <span class="db-nick-tag">나</span>${opBadge}</span>`;
    }
    if (isDynamicNick(author)) {
        const anonTip = isNpcCameo ? ` title="세계관 인물 카메오"` : '';
        return `<span class="db-nick db-nick-anon"${anonTip}>${safe}${opBadge}</span>`;
    }
    const fixedTip = isNpcCameo ? '고정닉 · 세계관 인물 카메오' : '고정닉';
    return `<span class="db-nick db-nick-fixed" title="${fixedTip}">${safe}<span class="db-fixed-dot">●</span>${opBadge}</span>`;
}

/**
 * 댓글 상대 시간 표시
 */
function formatCommentTime(ts, post, batchSeq) {
    if (!ts) return '방금 전';
    const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
    if (diffSec < 60) return '방금 전';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}분 전`;
    return formatStaggeredPostTime(post, batchSeq);
}

/**
 * DuckBoard 모달 DOM 생성 및 마운트
 */
export function mountDuckBoardUI() {
    if (typeof document === 'undefined') return;

    if (!isBoardMounted && !document.getElementById('duckboard_modal_backdrop')) {
        const backdrop = document.createElement('div');
        backdrop.id = 'duckboard_modal_backdrop';
        backdrop.className = 'dm-modal-backdrop dm-hidden';
        backdrop.setAttribute('role', 'dialog');
        backdrop.setAttribute('aria-modal', 'true');
        backdrop.setAttribute('aria-labelledby', 'db_gallery_title');

        backdrop.innerHTML = `
            <div class="dm-modal-window db-modal-window">
                <!-- 상단 갤러리 헤더 -->
                <div class="dm-modal-header db-header">
                    <div class="dm-modal-title-wrap">
                        <span class="db-brand-badge">DB</span>
                        <div>
                            <h2 id="db_gallery_title">세계관 커뮤니티</h2>
                            <span id="db_gallery_sub" class="dm-modal-subtitle">세계관 속 제3자들의 실시간 커뮤니티</span>
                        </div>
                    </div>
                    <div class="dm-modal-header-right">
                        <span id="db_visibility_badge" class="dm-badge dm-badge-muted" title="직전 요약 장면 공개 범위 (Fog of War)">PUBLIC</span>
                        <span id="db_status_badge" class="dm-badge dm-badge-muted">준비됨</span>
                        <button id="db_cat_edit_toggle_btn" type="button" class="menu_button" title="게시판 이름 및 세계관 카테고리 편집">⚙️ 카테고리 편집</button>
                        <button id="db_close_btn" type="button" class="menu_button dm-emoji-btn" title="닫기" data-tooltip="닫기" aria-label="닫기">✖️</button>
                    </div>
                </div>

                <!-- 모달 본문 -->
                <div class="dm-modal-body db-body">
                    <!-- 1:1 채팅 전용 안내 -->
                    <div id="db_non_1on1_notice" class="dm-alert dm-alert-warn dm-hidden">
                        <i class="fa-solid fa-circle-info"></i>
                        <div>
                            <strong>1:1 캐릭터 채팅 전용</strong>
                            <p>DuckBoard는 1:1 캐릭터 채팅방에서만 이용할 수 있습니다.</p>
                        </div>
                    </div>

                    <!-- 게시판 이름 & 세계관 카테고리 편집 박스 (⚙️ 카테고리 편집 클릭 시 토글) -->
                    <div id="db_cat_editor_box" class="db-cat-editor-box dm-hidden">
                        <div class="dm-sub-block-header">
                            <strong><i class="fa-solid fa-tags"></i> 게시판 이름 및 세계관 맞춤 카테고리 설정</strong>
                            <div class="dm-inline-row">
                                <button id="db_reinfer_cats_btn" type="button" class="menu_button" title="현재 캐릭터 카드 및 세계관 수첩(DuckLore) 기반으로 세계관 카테고리를 자동 추천합니다">
                                    🔄 세계관 추천 채우기
                                </button>
                                <button id="db_save_cats_btn" type="button" class="menu_button dm-btn-primary">
                                    💾 저장
                                </button>
                            </div>
                        </div>
                        <div class="dm-form-grid">
                            <label class="dm-field">
                                <span>게시판 간판 이름 (<code>galleryName</code>)</span>
                                <input id="db_edit_gallery_name" type="text" class="text_pole" placeholder="예: 마법학교 커뮤니티 / 현장요원 익명 게시판" />
                            </label>
                            <label class="dm-field">
                                <span>세계관 카테고리 목록 (쉼표 구분, 5~6개 권장)</span>
                                <input id="db_edit_categories" type="text" class="text_pole" placeholder="예: 잡담, 현장썰, 장비/정보, 임무고민, 민간인관찰, 속보" />
                            </label>
                        </div>
                    </div>

                    <!-- ==================== [화면 1] 글목록 화면 ==================== -->
                    <section id="db_view_list" class="db-view active">
                        <div class="db-toolbar">
                            <div id="db_category_tabs" class="db-filter-tabs"></div>
                            <div class="db-toolbar-actions">
                                <button id="db_refresh_btn" type="button" class="menu_button dm-btn-primary">🔄 새로고침 (새 글 10개)</button>
                                <button id="db_compose_open_btn" type="button" class="menu_button">✏️ 글쓰기</button>
                            </div>
                        </div>

                        <!-- 글쓰기 인라인 폼 -->
                        <div id="db_compose_box" class="db-compose-box dm-hidden">
                            <div class="db-compose-row">
                                <select id="db_compose_category" class="text_pole db-select-cat"></select>
                                <input id="db_compose_nick" type="text" class="text_pole db-nick-input" placeholder="닉네임 (예: ㅇㅇ(118.235))" />
                                <input id="db_compose_title" type="text" class="text_pole dm-flex-1" placeholder="글 제목을 입력하세요" />
                            </div>
                            <textarea id="db_compose_content" class="text_pole" rows="4" placeholder="커뮤니티에 올릴 글 내용을 입력하세요..."></textarea>
                            <div class="dm-row-end">
                                <button id="db_compose_cancel_btn" type="button" class="menu_button">취소</button>
                                <button id="db_compose_submit_btn" type="button" class="menu_button dm-btn-primary">📝 등록</button>
                            </div>
                        </div>

                        <!-- 게시글 테이블 리스트 -->
                        <div id="db_post_list" class="db-post-list"></div>

                        <!-- 페이지네이션 -->
                        <div id="db_pagination" class="db-pagination"></div>
                    </section>

                    <!-- ==================== [화면 2] 글내용 화면 ==================== -->
                    <section id="db_view_detail" class="db-view">
                        <div class="db-detail-nav">
                            <button id="db_back_top_btn" type="button" class="menu_button">← 목록으로 돌아가기</button>
                            <button id="db_rumor_inject_btn" type="button" class="menu_button" title="다음 대화 턴에 캐릭터가 이 소문을 인지하도록 1회성 반영">📢 이 소문을 채팅에 반영</button>
                        </div>

                        <div id="db_detail_content_wrap" class="db-detail-card"></div>

                        <div class="db-comments-section">
                            <div class="db-comments-header">
                                <strong>💬 댓글 <span id="db_comment_count">0</span></strong>
                                <button id="db_more_comments_btn" type="button" class="menu_button">🔄 댓글 더보기 / 새로고침</button>
                            </div>
                            <div id="db_comments_list" class="db-comments-list"></div>

                            <!-- 사용자 직접 댓글 작성란 -->
                            <div class="db-comment-compose">
                                <input id="db_cmt_nick" type="text" class="text_pole db-nick-input" placeholder="닉네임" />
                                <input id="db_cmt_input" type="text" class="text_pole dm-flex-1" placeholder="댓글을 입력하세요 (등록 시 다른 유저가 반응할 수 있습니다)..." />
                                <button id="db_cmt_submit_btn" type="button" class="menu_button dm-btn-primary">등록</button>
                            </div>
                        </div>

                        <div class="db-detail-nav db-detail-nav-bottom">
                            <button id="db_back_bottom_btn" type="button" class="menu_button">← 목록으로 돌아가기</button>
                        </div>
                    </section>
                </div>
            </div>
        `;

        document.body.appendChild(backdrop);
        bindDuckBoardEvents();
        setDuckBoardUIUpdateHook(() => refreshDuckBoardUI());
        isBoardMounted = true;
    }

    syncDuckBoardWandButton();
}

/**
 * 설정의 duckBoardEnabled 상태에 따라 요술봉(#extensionsMenu) 내 DuckBoard 버튼 노출/숨김 동기화
 */
export function syncDuckBoardWandButton() {
    if (typeof document === 'undefined') return;
    const settings = getSettings();
    const existing = document.getElementById('duckboard_wand_btn');

    if (!settings.duckBoardEnabled) {
        if (existing) existing.remove();
        closeDuckBoardModal();
        return;
    }

    const wandMenu = document.getElementById('extensionsMenu');
    if (!wandMenu) return;

    if (!existing) {
        const item = document.createElement('div');
        item.id = 'duckboard_wand_btn';
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.tabIndex = 0;
        item.setAttribute('role', 'button');
        item.title = 'DuckBoard 세계관 커뮤니티 열기';
        item.innerHTML = `
            <div class="fa-solid fa-comments extensionsMenuExtensionButton"></div>
            <span>DuckBoard</span>
        `;
        item.addEventListener('click', () => openDuckBoardModal());
        wandMenu.appendChild(item);
    }
}

/**
 * DuckBoard 모달 열기
 */
export function openDuckBoardModal() {
    const settings = getSettings();
    if (!settings.duckBoardEnabled) {
        notify('warning', 'DuckBoard 기능이 비활성화되어 있습니다. [DuckMemory 확장 패널]에서 켜 주세요.');
        return;
    }
    if (!document.getElementById('duckboard_modal_backdrop')) {
        mountDuckBoardUI();
    }
    const backdrop = document.getElementById('duckboard_modal_backdrop');
    if (!backdrop) return;
    backdrop.classList.remove('dm-hidden');
    refreshDuckBoardUI();
}

/**
 * DuckBoard 모달 닫기
 */
export function closeDuckBoardModal() {
    const backdrop = document.getElementById('duckboard_modal_backdrop');
    if (!backdrop) return;
    backdrop.classList.add('dm-hidden');
}

/**
 * 채팅방 변경(CHAT_CHANGED) 시 상태 초기화 및 UI 갱신
 */
export function handleDuckBoardChatChanged() {
    resetDuckBoardStateOnChatSwitch();
    if (isOneToOneChat()) {
        syncDuckBoardLastGeneratedMsgId();
    }
    currentView = 'list';
    currentCategoryFilter = 'all';
    currentPage = 1;
    currentPostId = null;
    isComposeOpen = false;
    isCatEditorOpen = false;
    refreshDuckBoardUI();
}

/**
 * DuckBoard UI 전체 갱신
 */
export function refreshDuckBoardUI() {
    if (typeof document === 'undefined' || !isBoardMounted) return;

    const is1on1 = isOneToOneChat();
    const board = getDuckBoardStore();

    document.getElementById('db_non_1on1_notice')?.classList.toggle('dm-hidden', is1on1);
    const listView = document.getElementById('db_view_list');
    const detailView = document.getElementById('db_view_detail');

    const titleEl = document.getElementById('db_gallery_title');
    const subEl = document.getElementById('db_gallery_sub');
    const badgeEl = document.getElementById('db_status_badge');
    const visBadgeEl = document.getElementById('db_visibility_badge');
    const catEditorBox = document.getElementById('db_cat_editor_box');
    const refreshBtn = document.getElementById('db_refresh_btn');

    if (!is1on1 || !board) {
        if (titleEl) titleEl.textContent = 'DuckBoard 커뮤니티';
        if (subEl) subEl.textContent = '1:1 캐릭터 채팅방에 입장해 주세요';
        listView?.classList.remove('active');
        detailView?.classList.remove('active');
        catEditorBox?.classList.add('dm-hidden');
        return;
    }

    syncDuckBoardLastGeneratedMsgId();
    const categories = ensureDuckBoardCategories();
    const refreshStatus = getDuckBoardRefreshStatus();

    if (titleEl) {
        titleEl.textContent = board.galleryName || '세계관 커뮤니티';
    }
    if (subEl) {
        subEl.textContent = refreshStatus.refreshing
            ? `⏳ ${refreshStatus.loadingMessage}`
            : `전체 글 ${board.posts.length}건 · 자동 요약 시 연동 생성 또는 [새로고침]으로 새 글 10개 생성`;
    }
    if (visBadgeEl) {
        const vis = board.lastSceneVisibility || 'PUBLIC';
        visBadgeEl.textContent =
            vis === 'PRIVATE' ? '🔒 PRIVATE (사생활 보호)' : vis === 'SEMI_PUBLIC' ? '👁️ SEMI_PUBLIC' : '🌐 PUBLIC';
        visBadgeEl.classList.toggle('dm-badge-pin', vis === 'PRIVATE');
        visBadgeEl.classList.toggle('dm-badge-active', vis !== 'PRIVATE');
    }
    if (badgeEl) {
        badgeEl.textContent = refreshStatus.refreshing
            ? refreshStatus.loadingMessage
            : `총 ${board.posts.length}글`;
        badgeEl.classList.toggle('dm-badge-active', refreshStatus.refreshing);
        badgeEl.classList.toggle('dm-badge-muted', !refreshStatus.refreshing);
    }
    if (refreshBtn) {
        refreshBtn.disabled = refreshStatus.refreshing;
        refreshBtn.textContent = refreshStatus.refreshing
            ? `⏳ ${refreshStatus.loadingMessage}`
            : '🔄 새로고침 (새 글 10개)';
    }

    catEditorBox?.classList.toggle('dm-hidden', !isCatEditorOpen);
    const editGalleryInput = document.getElementById('db_edit_gallery_name');
    const editCatsInput = document.getElementById('db_edit_categories');
    if (editGalleryInput && document.activeElement !== editGalleryInput) {
        editGalleryInput.value = board.galleryName || '';
    }
    if (editCatsInput && document.activeElement !== editCatsInput) {
        editCatsInput.value = categories.join(', ');
    }

    // 글쓰기 카테고리 select 동기화
    const composeCatSelect = document.getElementById('db_compose_category');
    if (composeCatSelect) {
        const prevVal = composeCatSelect.value;
        composeCatSelect.innerHTML = categories
            .map((c) => `<option value="${escapeHtml(c)}" ${c === prevVal ? 'selected' : ''}>${escapeHtml(c)}</option>`)
            .join('');
    }

    // 글쓰기 / 댓글 기본 닉네임 채우기
    const composeNick = document.getElementById('db_compose_nick');
    if (composeNick && !composeNick.value) composeNick.value = board.userNick || 'ㅇㅇ(118.235)';
    const cmtNick = document.getElementById('db_cmt_nick');
    if (cmtNick && !cmtNick.value) cmtNick.value = board.userNick || 'ㅇㅇ(118.235)';

    if (currentView === 'detail' && currentPostId) {
        const post = board.posts.find((p) => p.id === currentPostId);
        if (!post) {
            currentView = 'list';
            currentPostId = null;
        }
    }

    listView?.classList.toggle('active', currentView === 'list');
    detailView?.classList.toggle('active', currentView === 'detail');

    if (currentView === 'list') {
        renderBoardList(board, categories);
    } else {
        renderPostDetail(board, categories);
    }
}

/**
 * [화면 1] 글목록 + 세계관 카테고리 필터 탭 + 페이지네이션 렌더링
 */
function renderBoardList(board, categories) {
    document.getElementById('db_compose_box')?.classList.toggle('dm-hidden', !isComposeOpen);

    if (currentCategoryFilter !== 'all' && !categories.includes(currentCategoryFilter)) {
        currentCategoryFilter = 'all';
    }

    const tabsEl = document.getElementById('db_category_tabs');
    if (tabsEl) {
        const tabBtns = [
            `<button type="button" class="menu_button db-cat-tab-btn ${currentCategoryFilter === 'all' ? 'dm-btn-primary' : ''}" data-cat="all">📋 전체 (${board.posts.length})</button>`,
            ...categories.map((cat, idx) => {
                const count = board.posts.filter((p) => p.category === cat).length;
                const isAct = currentCategoryFilter === cat;
                return `<button type="button" class="menu_button db-cat-tab-btn db-cat-color-${idx % 7} ${isAct ? 'is-selected' : ''}" data-cat="${escapeHtml(cat)}">${escapeHtml(cat)} (${count})</button>`;
            }),
        ];
        tabsEl.innerHTML = tabBtns.join('');
    }

    const listEl = document.getElementById('db_post_list');
    const pagerEl = document.getElementById('db_pagination');
    if (!listEl || !pagerEl) return;

    const filtered =
        currentCategoryFilter === 'all'
            ? board.posts
            : board.posts.filter((p) => p.category === currentCategoryFilter);

    if (filtered.length === 0) {
        listEl.innerHTML = `
            <div class="dm-empty-state">
                ${
                    currentCategoryFilter !== 'all'
                        ? `[${escapeHtml(currentCategoryFilter)}] 카테고리에 등록된 게시글이 없습니다.`
                        : '아직 올라온 게시글이 없습니다. 우측 상단의 <strong>[🔄 새로고침 (새 글 10개)]</strong>을 눌러 커뮤니티를 활성화해 보세요!'
                }
            </div>
        `;
        pagerEl.innerHTML = '';
        return;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / POSTS_PER_PAGE));
    if (currentPage > totalPages) currentPage = totalPages;
    if (currentPage < 1) currentPage = 1;

    const start = (currentPage - 1) * POSTS_PER_PAGE;
    const pagePosts = filtered.slice(start, start + POSTS_PER_PAGE);
    const batchSeq = Number(board.batchSeq) || 0;

    listEl.innerHTML = pagePosts
        .map((p) => {
            const isCharPost = Boolean(p.isChar) || (Boolean(board.charFixedNick) && p.author === board.charFixedNick);
            const cmtCount = Array.isArray(p.comments) ? p.comments.length : 0;
            const catName = p.category || '잡담';
            const colorIdx = getCategoryColorIndex(catName, categories);
            const timeLabel = formatStaggeredPostTime(p, batchSeq);
            return `
                <div class="db-post-row ${isCharPost ? 'is-char-post' : ''}" data-post-id="${escapeHtml(p.id)}">
                    <span class="db-cat-badge db-cat-color-${colorIdx}">${escapeHtml(catName)}</span>
                    <div class="db-col-title">
                        <span class="db-title-text">${escapeHtml(p.title)}</span>
                        <span class="db-cmt-badge">(${cmtCount})</span>
                    </div>
                    <span class="db-col-sep">|</span>
                    <span class="db-col-author">${formatAuthorHtml(p.author, p.isChar, p.isUser, board.charFixedNick, false, p.isNpcCameo)}</span>
                    <span class="db-col-sep">|</span>
                    <span class="db-col-views">${Number(p.views) || 0}회</span>
                    <span class="db-col-sep">|</span>
                    <span class="db-col-likes">♥️${Number(p.likes) || 0}</span>
                    <span class="db-col-sep">|</span>
                    <span class="db-col-time">${escapeHtml(timeLabel)}</span>
                </div>
            `;
        })
        .join('');

    const pageButtons = [];
    for (let i = 1; i <= totalPages; i++) {
        pageButtons.push(
            `<button type="button" class="menu_button db-page-btn ${i === currentPage ? 'dm-btn-primary' : ''}" data-page="${i}">${i}</button>`,
        );
    }
    pagerEl.innerHTML = pageButtons.join('');
}

/**
 * [화면 2] 글내용 + 댓글 영역 렌더링 (원글 작성자 글쓴이 배지 지원)
 */
function renderPostDetail(board, categories) {
    const post = board.posts.find((p) => p.id === currentPostId);
    if (!post) return;

    const detailWrap = document.getElementById('db_detail_content_wrap');
    const cmtCountEl = document.getElementById('db_comment_count');
    const cmtListEl = document.getElementById('db_comments_list');
    const rumorBtn = document.getElementById('db_rumor_inject_btn');

    if (rumorBtn) {
        rumorBtn.textContent = post.rumorQueued ? '✅ 다음 턴 소문 반영 예약됨' : '📢 이 소문을 채팅에 반영';
        rumorBtn.classList.toggle('dm-btn-primary', Boolean(post.rumorQueued));
    }

    const catName = post.category || '잡담';
    const colorIdx = getCategoryColorIndex(catName, categories);
    const batchSeq = Number(board.batchSeq) || 0;
    const postTimeLabel = formatStaggeredPostTime(post, batchSeq);

    if (detailWrap) {
        detailWrap.innerHTML = `
            <div class="db-detail-header">
                <div class="db-detail-title-row">
                    <span class="db-cat-badge db-cat-color-${colorIdx}">${escapeHtml(catName)}</span>
                    <h3 class="db-detail-title">${escapeHtml(post.title)}</h3>
                </div>
                <div class="db-detail-meta">
                    <span>글쓴이: ${formatAuthorHtml(post.author, post.isChar, post.isUser, board.charFixedNick, false, post.isNpcCameo)}</span>
                    <span>작성: ${escapeHtml(postTimeLabel)}</span>
                    <span>조회 ${Number(post.views) || 0}회</span>
                    <span>공감 ♥️${Number(post.likes) || 0}</span>
                </div>
            </div>
            <div class="db-detail-body">${escapeHtml(post.content)}</div>
            <div class="db-detail-like-wrap">
                <button id="db_like_toggle_btn" type="button" class="menu_button ${post.userLiked ? 'db-liked-btn' : ''}">
                    ♥️ 공감 ${Number(post.likes) || 0}
                </button>
            </div>
        `;
    }

    const comments = Array.isArray(post.comments) ? post.comments : [];
    if (cmtCountEl) cmtCountEl.textContent = String(comments.length);

    if (cmtListEl) {
        if (comments.length === 0) {
            cmtListEl.innerHTML = `<div class="dm-muted-small">아직 댓글이 없습니다. 첫 댓글을 남겨보세요!</div>`;
        } else {
            cmtListEl.innerHTML = comments
                .map((c) => {
                    const isCharCmt =
                        Boolean(c.isChar) || (Boolean(board.charFixedNick) && c.author === board.charFixedNick);
                    const isOpCmt = Boolean(c.isOp) || (Boolean(post.author) && c.author === post.author);
                    return `
                    <div class="db-comment-item ${c.isUser ? 'is-user-cmt' : ''} ${isCharCmt ? 'is-char-cmt' : ''} ${isOpCmt ? 'is-op-cmt' : ''}">
                        <div class="db-comment-meta">
                            ${formatAuthorHtml(c.author, c.isChar, c.isUser, board.charFixedNick, isOpCmt, c.isNpcCameo)}
                            <span class="dm-muted-small">${escapeHtml(formatCommentTime(c.createdAt, post, batchSeq))}</span>
                        </div>
                        <div class="db-comment-text">${escapeHtml(c.text)}</div>
                    </div>
                `;
                })
                .join('');
        }
    }
}

/**
 * DuckBoard DOM 이벤트 바인딩
 */
function bindDuckBoardEvents() {
    document.getElementById('db_close_btn')?.addEventListener('click', closeDuckBoardModal);
    document.getElementById('duckboard_modal_backdrop')?.addEventListener('click', (e) => {
        if (e.target.id === 'duckboard_modal_backdrop') closeDuckBoardModal();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            const backdrop = document.getElementById('duckboard_modal_backdrop');
            if (backdrop && !backdrop.classList.contains('dm-hidden')) {
                closeDuckBoardModal();
            }
        }
    });

    // [⚙️ 카테고리 편집] 토글 및 저장/재추출
    document.getElementById('db_cat_edit_toggle_btn')?.addEventListener('click', () => {
        isCatEditorOpen = !isCatEditorOpen;
        refreshDuckBoardUI();
    });

    document.getElementById('db_reinfer_cats_btn')?.addEventListener('click', () => {
        const inferred = inferWorldCategoriesFromSetting();
        const gInput = document.getElementById('db_edit_gallery_name');
        const cInput = document.getElementById('db_edit_categories');
        if (gInput) gInput.value = inferred.galleryName;
        if (cInput) cInput.value = inferred.categories.join(', ');
        notify('info', '세계관 맞춤 게시판 이름과 카테고리를 채웠습니다. [💾 저장]을 눌러 적용하세요.');
    });

    document.getElementById('db_save_cats_btn')?.addEventListener('click', async () => {
        const galleryName = document.getElementById('db_edit_gallery_name')?.value || '';
        const categories = document.getElementById('db_edit_categories')?.value || '';
        try {
            const res = await updateDuckBoardCategoriesManual({ galleryName, categories });
            isCatEditorOpen = false;
            notify('success', `[${res.galleryName}] 카테고리(${res.categories.length}개)가 저장되었습니다.`);
            refreshDuckBoardUI();
        } catch (err) {
            notify('error', err.message);
        }
    });

    // 동적 카테고리 필터 탭 클릭 위임
    document.getElementById('db_category_tabs')?.addEventListener('click', (e) => {
        const tabBtn = e.target.closest('.db-cat-tab-btn');
        if (!tabBtn) return;
        currentCategoryFilter = tabBtn.dataset.cat || 'all';
        currentPage = 1;
        refreshDuckBoardUI();
    });

    // [수동 새로고침 (새 글 10개)] — 모드 A / 모드 B 판별 및 전용 로딩 문구 표시
    document.getElementById('db_refresh_btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const modeInfo = resolveManualRefreshMode();
        btn.disabled = true;
        btn.textContent = `⏳ ${modeInfo.loadingMessage}`;
        const badgeEl = document.getElementById('db_status_badge');
        const subEl = document.getElementById('db_gallery_sub');
        if (badgeEl) {
            badgeEl.textContent = modeInfo.loadingMessage;
            badgeEl.classList.add('dm-badge-active');
            badgeEl.classList.remove('dm-badge-muted');
        }
        if (subEl) {
            subEl.textContent = `⏳ ${modeInfo.loadingMessage}`;
        }

        try {
            const res = await refreshDuckBoardPosts({ triggerSource: 'manual' });
            if (res) {
                currentCategoryFilter = 'all';
                currentPage = 1;
                notify('success', `[${res.galleryName}] 새 글 ${res.addedCount}개가 1페이지에 등록되었습니다.`);
            }
        } catch (err) {
            notify('error', `DuckBoard 새로고침 실패: ${err.message}`);
        } finally {
            btn.disabled = false;
            btn.textContent = '🔄 새로고침 (새 글 10개)';
            refreshDuckBoardUI();
        }
    });

    // [글쓰기] 토글 및 등록
    document.getElementById('db_compose_open_btn')?.addEventListener('click', () => {
        isComposeOpen = !isComposeOpen;
        refreshDuckBoardUI();
    });
    document.getElementById('db_compose_cancel_btn')?.addEventListener('click', () => {
        isComposeOpen = false;
        refreshDuckBoardUI();
    });
    document.getElementById('db_compose_submit_btn')?.addEventListener('click', async () => {
        const category = document.getElementById('db_compose_category')?.value || '잡담';
        const author = document.getElementById('db_compose_nick')?.value || '';
        const titleEl = document.getElementById('db_compose_title');
        const contentEl = document.getElementById('db_compose_content');

        try {
            const post = await createUserPost({
                category,
                author,
                title: titleEl?.value || '',
                content: contentEl?.value || '',
            });
            if (titleEl) titleEl.value = '';
            if (contentEl) contentEl.value = '';
            isComposeOpen = false;
            currentCategoryFilter = 'all';
            currentPage = 1;
            currentPostId = post.id;
            currentView = 'detail';
            refreshDuckBoardUI();
            notify('success', '게시글이 등록되었습니다. 커뮤니티 반응을 기다리는 중...');

            generateCommunityReactionToUser(post.id, post.content, true).then((added) => {
                if (added.length > 0) refreshDuckBoardUI();
            });
        } catch (err) {
            notify('warning', err.message);
        }
    });

    // 게시글 행 클릭 → 상세 화면 진입
    document.getElementById('db_post_list')?.addEventListener('click', async (e) => {
        const row = e.target.closest('.db-post-row');
        if (!row) return;
        const postId = row.dataset.postId;
        if (!postId) return;
        currentPostId = postId;
        currentView = 'detail';
        await incrementPostView(postId);
        refreshDuckBoardUI();
    });

    // 페이지네이션 클릭
    document.getElementById('db_pagination')?.addEventListener('click', (e) => {
        const btn = e.target.closest('.db-page-btn');
        if (!btn) return;
        currentPage = Number(btn.dataset.page) || 1;
        refreshDuckBoardUI();
    });

    // [목록으로 돌아가기]
    const goBackToList = () => {
        currentView = 'list';
        refreshDuckBoardUI();
    };
    document.getElementById('db_back_top_btn')?.addEventListener('click', goBackToList);
    document.getElementById('db_back_bottom_btn')?.addEventListener('click', goBackToList);

    // [♥️ 공감] 클릭 (위임)
    document.getElementById('db_detail_content_wrap')?.addEventListener('click', async (e) => {
        if (!e.target.closest('#db_like_toggle_btn')) return;
        if (!currentPostId) return;
        await togglePostLike(currentPostId);
        refreshDuckBoardUI();
    });

    // [📢 이 소문을 채팅에 반영]
    document.getElementById('db_rumor_inject_btn')?.addEventListener('click', async () => {
        if (!currentPostId) return;
        try {
            await queuePostRumorForChat(currentPostId);
            notify('success', '이 글의 소문이 다음 대화 턴 컨텍스트에 1회성으로 반영됩니다.');
            refreshDuckBoardUI();
        } catch (err) {
            notify('error', err.message);
        }
    });

    // [🔄 댓글 더보기 / 새로고침]
    document.getElementById('db_more_comments_btn')?.addEventListener('click', async (e) => {
        if (!currentPostId) return;
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = '⏳ 댓글 불러오는 중...';
        try {
            const added = await generateMoreCommentsForPost(currentPostId);
            notify('success', `새로운 댓글 ${added.length}개가 추가되었습니다.`);
        } catch (err) {
            notify('error', `댓글 생성 실패: ${err.message}`);
        } finally {
            btn.disabled = false;
            btn.textContent = '🔄 댓글 더보기 / 새로고침';
            refreshDuckBoardUI();
        }
    });

    // 사용자 직접 댓글 등록 + 비동기 반응 댓글
    const submitUserComment = async () => {
        if (!currentPostId) return;
        const nickEl = document.getElementById('db_cmt_nick');
        const inputEl = document.getElementById('db_cmt_input');
        const text = inputEl?.value || '';
        try {
            const cmt = await addUserComment(currentPostId, text, nickEl?.value || '');
            if (inputEl) inputEl.value = '';
            refreshDuckBoardUI();

            generateCommunityReactionToUser(currentPostId, cmt.text, false).then((added) => {
                if (added.length > 0) refreshDuckBoardUI();
            });
        } catch (err) {
            notify('warning', err.message);
        }
    };

    document.getElementById('db_cmt_submit_btn')?.addEventListener('click', submitUserComment);
    document.getElementById('db_cmt_input')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            submitUserComment();
        }
    });
}
