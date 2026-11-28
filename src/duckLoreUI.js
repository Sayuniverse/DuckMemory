/**
 * DuckLore UI 컨트롤러 (`[📖 세계관 수첩]` 탭 전용 모듈)
 * - 상단 요약 & 액션 바: `👤 인물 N명 · 🧵 진행중 복선 N건 · 📌 영구변화 N건` + `[🌐 미번역 일괄 번역 (N건)]` + `[+ 수동 추가]`
 * - 관계 격변(`anchorUpdateSuggested`) 시 `💡 말투 앵커 업데이트 추천` 배너 표시 및 원클릭 갱신/닫기 지원 (Ducky 탭과 상태 공유)
 * - 3개 구역 서브탭 & 아코디언 탐색:
 *   ① 👤 인물 도감 (NPC): 이름(한/영), 역할 배지, 1줄 특징, 관계, `💬 게시판 닉: OO` 배지 + `[🐤 감정 추적]` / `[🌐]` / `[👁️]` / `[✏️]` / `[🗑️]`
 *   ② 🧵 복선 · 약속: `[진행중만 보기]` / `[해결됨 포함]` 필터, 카테고리 배지(🤝/🔍/⚠️), 한글 우선 + `[원문]` 토글, 구간 배지 + `[🔒 비공개]` / `[✅ 해결됨]` / `[🌐]` / `[👁️]` / `[✏️]` / `[🗑️]`
 *   ③ 📌 영구 설정 변화: 팩트 카드(한글 우선 + `[원문]` 토글) + `[🌐]` / `[👁️]` / `[✏️]` / `[🗑️]`
 */

import {
    addDuckLoreItemManual,
    countUntranslatedDuckLoreItems,
    deleteDuckLoreItem,
    dismissAnchorUpdateSuggestion,
    DUCKLORE_PLOT_CATEGORIES,
    editDuckLoreItem,
    getDuckLoreStore,
    isNpcTrackedInDucky,
    normalizePlotCategory,
    toggleDuckLoreFlag,
    toggleNpcDuckyTracking,
} from './duckLoreManager.js';
import { ensureTrackedCharacters } from './duckyManager.js';
import { previewAndSyncInjection } from './injector.js';
import { isOneToOneChat, notify } from './stBridge.js';
import { extractPersonaAnchorsOnce, translateDuckLoreBatch } from './summarizer.js';
import { escapeHtml, stripParentheticalKorean } from './utils.js';

let currentSubTab = 'all'; // 'all' | 'npc' | 'plot' | 'perm'
let showResolvedPlots = false; // false: 진행중만 보기, true: 해결됨 포함
let isManualAddOpen = false;
let manualAddSection = 'npc'; // 'npc' | 'plot' | 'perm'
let editingItemKey = null; // `${section}:${id}`
let isBatchTranslatingLore = false;
let isUpdatingAnchors = false;
const expandedOrigSet = new Set();
const translatingItemKeys = new Set();
let onLoreRefreshCallback = null;

/**
 * 상위 UI 전체 새로고침 콜백 등록
 * @param {() => void} cb
 */
export function setDuckLoreUIRefreshHook(cb) {
    onLoreRefreshCallback = cb;
}

function triggerFullRefresh() {
    if (typeof onLoreRefreshCallback === 'function') {
        onLoreRefreshCallback();
    } else {
        renderDuckLoreTab();
    }
}

/**
 * 채팅방 변경 시 DuckLore UI 로컬 필터/편집 상태 초기화
 */
export function resetDuckLoreUIOnChatSwitch() {
    currentSubTab = 'all';
    showResolvedPlots = false;
    isManualAddOpen = false;
    editingItemKey = null;
    expandedOrigSet.clear();
    translatingItemKeys.clear();
}

/**
 * `DuckLore`와 `Ducky` 탭 상단에서 공통으로 사용하는 `personaAnchor` 갱신 추천 배너 HTML 생성
 * @param {any} lore
 * @returns {string}
 */
export function buildAnchorSuggestionBannerHtml(lore) {
    if (!lore || !lore.anchorUpdateSuggested) return '';
    const reason = stripParentheticalKorean(String(lore.anchorUpdateReason || '').trim());
    return `
        <div class="dm-anchor-suggest-banner">
            <div class="dm-anchor-suggest-text">
                <strong>💡 큰 관계 변화가 감지되었습니다. 캐릭터 말투 앵커(<code>personaAnchor</code>)를 최신 관계에 맞게 업데이트할까요?</strong>
                ${reason ? `<span class="dm-muted-small">감지된 영구 변화: ${escapeHtml(reason)}</span>` : ''}
            </div>
            <div class="dm-inline-row">
                <button type="button" class="menu_button dm-btn-primary dm-action-accept-anchor-update" ${isUpdatingAnchors ? 'disabled' : ''}>
                    ${isUpdatingAnchors ? '⏳ 업데이트 중...' : '🔄 최신 관계로 업데이트'}
                </button>
                <button type="button" class="menu_button dm-action-dismiss-anchor-update" ${isUpdatingAnchors ? 'disabled' : ''}>
                    닫기
                </button>
            </div>
        </div>
    `;
}

/**
 * `personaAnchor` 추천 배너 버튼 클릭 위임 핸들러 (`DuckLore` & `Ducky` 공용)
 * @param {MouseEvent} e
 * @returns {Promise<boolean>} 처리 여부
 */
export async function handleAnchorSuggestionBannerClick(e) {
    const acceptBtn = e.target.closest('.dm-action-accept-anchor-update');
    if (acceptBtn) {
        if (isUpdatingAnchors) return true;
        isUpdatingAnchors = true;
        triggerFullRefresh();
        try {
            await extractPersonaAnchorsOnce({ force: true, silent: false });
            await dismissAnchorUpdateSuggestion();
            await previewAndSyncInjection().catch(() => {});
            notify('success', '최신 관계 변화를 반영하여 캐릭터 말투 앵커(personaAnchor)가 업데이트되었습니다.');
        } catch (err) {
            notify('error', `말투 앵커 업데이트 실패: ${err.message}`);
        } finally {
            isUpdatingAnchors = false;
            triggerFullRefresh();
        }
        return true;
    }

    const dismissBtn = e.target.closest('.dm-action-dismiss-anchor-update');
    if (dismissBtn) {
        await dismissAnchorUpdateSuggestion();
        triggerFullRefresh();
        return true;
    }

    return false;
}

/**
 * DuckLore 탭 DOM 이벤트 바인딩 (`mountUI` 시 1회 호출)
 */
export function bindDuckLoreUIEvents() {
    // 1. 상단 [🌐 미번역 일괄 번역 (N건)] 버튼
    document.getElementById('dm_lore_batch_translate_btn')?.addEventListener('click', async (e) => {
        if (isBatchTranslatingLore) return;
        const btn = e.currentTarget;
        isBatchTranslatingLore = true;
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> 일괄 번역 중...`;

        try {
            const res = await translateDuckLoreBatch(
                {},
                {
                    onProgress: ({ done, total }) => {
                        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> 번역 중 (${done}/${total})...`;
                    },
                },
            );
            if (res.total === 0) {
                notify('info', '번역이 필요한 미번역 세계관 수첩 항목이 없습니다.');
            } else {
                notify(
                    'success',
                    `세계관 수첩 일괄 한글 번역 완료: 성공 ${res.succeeded}건 / 실패 ${res.failed}건 (API ${res.apiCalls}회 호출)`,
                );
            }
        } catch (err) {
            notify('error', `세계관 수첩 일괄 번역 실패: ${err.message}`);
        } finally {
            isBatchTranslatingLore = false;
            triggerFullRefresh();
        }
    });

    // 2. [+ 수동 추가] 토글 및 섹션 전환 / 등록
    document.getElementById('dm_lore_manual_add_toggle_btn')?.addEventListener('click', () => {
        isManualAddOpen = !isManualAddOpen;
        renderDuckLoreTab();
    });

    document.getElementById('dm_lore_manual_add_box')?.addEventListener('change', (e) => {
        if (e.target.id === 'dm_lore_add_type') {
            manualAddSection = e.target.value || 'npc';
            renderManualAddBox();
        }
    });

    document.getElementById('dm_lore_manual_add_box')?.addEventListener('click', async (e) => {
        if (e.target.closest('#dm_lore_add_cancel_btn')) {
            isManualAddOpen = false;
            renderDuckLoreTab();
            return;
        }
        if (e.target.closest('#dm_lore_add_submit_btn')) {
            await handleManualAddSubmit();
        }
    });

    // 3. 말투 앵커 추천 배너 클릭
    document.getElementById('dm_lore_anchor_suggest_banner')?.addEventListener('click', (e) => {
        handleAnchorSuggestionBannerClick(e);
    });

    // 4. 서브탭 전환 (`all` | `npc` | `plot` | `perm`)
    document.getElementById('dm_lore_subtabs')?.addEventListener('click', (e) => {
        const btn = e.target.closest('.dm-lore-subtab-btn');
        if (!btn) return;
        currentSubTab = btn.dataset.subtab || 'all';
        renderDuckLoreTab();
    });

    // 5. 검색창 입력
    document.getElementById('dm_lore_search')?.addEventListener('input', () => {
        renderDuckLoreTab();
    });

    // 6. 3개 구역 본문 위임 클릭 핸들러 (필터, 감정 추적, 비공개, 해결됨, 번역, 원문 토글, 활성/비활성, 수정, 삭제)
    document.getElementById('dm_lore_sections_container')?.addEventListener('click', handleLoreSectionClick);
}

/**
 * 수동 추가 폼 렌더링
 */
function renderManualAddBox() {
    const box = document.getElementById('dm_lore_manual_add_box');
    if (!box) return;
    box.classList.toggle('dm-hidden', !isManualAddOpen);
    if (!isManualAddOpen) return;

    const fieldsHtml =
        manualAddSection === 'npc'
            ? `
            <div class="dm-form-grid">
                <label class="dm-field">
                    <span>한글 이름 (<code>name_ko</code>)</span>
                    <input id="dm_lore_add_npc_ko" type="text" class="text_pole" placeholder="예: 김태호" />
                </label>
                <label class="dm-field">
                    <span>영문 이름 (<code>name_en</code> · 키워드 매칭/주입용)</span>
                    <input id="dm_lore_add_npc_en" type="text" class="text_pole" placeholder="예: Kim Tae-ho" />
                </label>
                <label class="dm-field">
                    <span>역할/직함 (영문 권장)</span>
                    <input id="dm_lore_add_npc_role" type="text" class="text_pole" placeholder="예: Audit Team Leader (감사팀장)" />
                </label>
                <label class="dm-field">
                    <span>게시판 고정닉 (선택 · 카메오 등판 시 사용)</span>
                    <input id="dm_lore_add_npc_nick" type="text" class="text_pole" placeholder="비워두면 카메오 등판 시 자동 생성" />
                </label>
                <label class="dm-field">
                    <span>1줄 성격·특징 (영문 권장)</span>
                    <input id="dm_lore_add_npc_traits" type="text" class="text_pole" placeholder="예: Strict perfectionist, slams desk in meetings" />
                </label>
                <label class="dm-field">
                    <span>주인공과의 관계 (영문 권장)</span>
                    <input id="dm_lore_add_npc_rel" type="text" class="text_pole" placeholder="예: Demanding boss suspicious of their overtime" />
                </label>
            </div>
            `
            : manualAddSection === 'plot'
              ? `
            <div class="dm-form-grid">
                <label class="dm-field">
                    <span>카테고리</span>
                    <select id="dm_lore_add_plot_cat" class="text_pole">
                        <option value="promise">🤝 약속 (promise)</option>
                        <option value="foreshadow">🔍 복선·비밀 (foreshadow)</option>
                        <option value="crisis">⚠️ 위기·목표 (crisis)</option>
                    </select>
                </label>
                <label class="dm-field">
                    <span>사생활 보호 (DuckBoard 차단 여부)</span>
                    <label class="dm-inline-checkbox" style="margin-top: 6px;">
                        <input id="dm_lore_add_plot_private" type="checkbox" />
                        <span>🔒 비공개 (체크 시 DuckBoard 커뮤니티 전달 100% 차단)</span>
                    </label>
                </label>
                <label class="dm-field dm-field-full">
                    <span>복선·약속 내용 (프롬프트 주입용 영문 권장 · 고유명사는 <code>English (한국어)</code> 병기 가능)</span>
                    <input id="dm_lore_add_plot_summary" type="text" class="text_pole" placeholder="예: Promised to meet at Namsan Tower (남산타워) on the first snow" />
                </label>
            </div>
            `
              : `
            <div class="dm-form-grid">
                <label class="dm-field dm-field-full">
                    <span>영구 설정 변화 내용 (프롬프트 상단 고정 주입용 영문 권장)</span>
                    <input id="dm_lore_add_perm_fact" type="text" class="text_pole" placeholder="예: Started cohabiting in Seoyeon's apartment after the fire incident" />
                </label>
                <label class="dm-inline-checkbox dm-field-full">
                    <input id="dm_lore_add_perm_major" type="checkbox" />
                    <span>💡 중대한 관계 변화 포함 (체크 시 말투 앵커 <code>personaAnchor</code> 갱신 추천 배너 활성화)</span>
                </label>
            </div>
            `;

    box.innerHTML = `
        <div class="dm-sub-block-header">
            <strong>➕ 세계관 수첩 항목 수동 추가</strong>
            <select id="dm_lore_add_type" class="text_pole" style="width: auto; min-width: 190px;">
                <option value="npc" ${manualAddSection === 'npc' ? 'selected' : ''}>👤 인물 도감 (NPC)</option>
                <option value="plot" ${manualAddSection === 'plot' ? 'selected' : ''}>🧵 복선 · 약속</option>
                <option value="perm" ${manualAddSection === 'perm' ? 'selected' : ''}>📌 영구 설정 변화</option>
            </select>
        </div>
        ${fieldsHtml}
        <div class="dm-row-end">
            <button id="dm_lore_add_cancel_btn" type="button" class="menu_button">취소</button>
            <button id="dm_lore_add_submit_btn" type="button" class="menu_button dm-btn-primary">💾 추가 및 반영</button>
        </div>
    `;
}

/**
 * 수동 추가 저장 처리
 */
async function handleManualAddSubmit() {
    try {
        if (manualAddSection === 'npc') {
            await addDuckLoreItemManual('npc', {
                name_ko: document.getElementById('dm_lore_add_npc_ko')?.value || '',
                name_en: document.getElementById('dm_lore_add_npc_en')?.value || '',
                role: document.getElementById('dm_lore_add_npc_role')?.value || '',
                boardNick: document.getElementById('dm_lore_add_npc_nick')?.value || '',
                traits: document.getElementById('dm_lore_add_npc_traits')?.value || '',
                relationship: document.getElementById('dm_lore_add_npc_rel')?.value || '',
            });
            notify('success', '인물 도감에 새 NPC가 추가되었습니다.');
        } else if (manualAddSection === 'plot') {
            await addDuckLoreItemManual('plot', {
                category: document.getElementById('dm_lore_add_plot_cat')?.value || 'foreshadow',
                is_private: Boolean(document.getElementById('dm_lore_add_plot_private')?.checked),
                summary: document.getElementById('dm_lore_add_plot_summary')?.value || '',
            });
            notify('success', '새 복선·약속이 추가되었습니다.');
        } else {
            const major = Boolean(document.getElementById('dm_lore_add_perm_major')?.checked);
            await addDuckLoreItemManual('perm', {
                fact: document.getElementById('dm_lore_add_perm_fact')?.value || '',
                is_major_relationship_shift: major,
            });
            if (major) {
                const lore = getDuckLoreStore();
                if (lore) lore.anchorUpdateSuggested = true;
            }
            notify('success', '새 영구 설정 변화가 추가되었습니다.');
        }
        isManualAddOpen = false;
        await previewAndSyncInjection().catch(() => {});
        triggerFullRefresh();
    } catch (err) {
        notify('warning', err.message);
    }
}

/**
 * 카드 및 필터 클릭 위임 처리
 */
async function handleLoreSectionClick(e) {
    // 복선 필터: [진행중만 보기] / [해결됨 포함]
    const plotFilterBtn = e.target.closest('.dm-lore-plot-filter-btn');
    if (plotFilterBtn) {
        showResolvedPlots = plotFilterBtn.dataset.mode === 'all';
        renderDuckLoreTab();
        return;
    }

    // [원문] 토글
    const origBtn = e.target.closest('.dm-lore-action-orig');
    if (origBtn) {
        const key = origBtn.dataset.key;
        if (expandedOrigSet.has(key)) expandedOrigSet.delete(key);
        else expandedOrigSet.add(key);
        renderDuckLoreTab();
        return;
    }

    // [🐤 감정 추적] NPC → Ducky 추적 캐릭터 원클릭 승격/해제 토글
    const trackBtn = e.target.closest('.dm-lore-action-track');
    if (trackBtn) {
        const npcId = trackBtn.dataset.id;
        try {
            const res = await toggleNpcDuckyTracking(npcId);
            if (res) {
                await previewAndSyncInjection().catch(() => {});
                notify(
                    'success',
                    res.tracked
                        ? `🐤 "${res.trackedName}" 인물이 Ducky 감정 추적 대상에 추가되었습니다 (초기 말투 앵커 자동 세팅됨).`
                        : `"${res.trackedName}" 인물의 Ducky 감정 추적이 해제되었습니다.`,
                );
            }
            triggerFullRefresh();
        } catch (err) {
            notify('warning', err.message);
        }
        return;
    }

    // [🔒 비공개] 복선 사생활 토글 (ON 시 DuckBoard 전달 완전 차단)
    const privBtn = e.target.closest('.dm-lore-action-private');
    if (privBtn) {
        const updated = await toggleDuckLoreFlag('plot', privBtn.dataset.id, 'is_private');
        if (updated) {
            await previewAndSyncInjection().catch(() => {});
            notify(
                'info',
                updated.is_private
                    ? '🔒 비공개 복선으로 전환되었습니다 (DuckBoard 커뮤니티 전달이 100% 차단됩니다).'
                    : '🔓 공개 복선으로 전환되었습니다 (DuckBoard 사전 루머 빌드업에 활용됩니다).',
            );
        }
        triggerFullRefresh();
        return;
    }

    // [✅ 해결됨] 복선 완료 처리 토글
    const resolveBtn = e.target.closest('.dm-lore-action-resolve');
    if (resolveBtn) {
        const updated = await toggleDuckLoreFlag('plot', resolveBtn.dataset.id, 'is_resolved');
        if (updated) {
            await previewAndSyncInjection().catch(() => {});
            notify(
                'info',
                updated.is_resolved
                    ? '✅ 복선·약속이 해결 처리되어 상단 프롬프트 주입에서 제외되었습니다.'
                    : '복선·약속이 다시 미해결(진행중) 상태로 복원되었습니다.',
            );
        }
        triggerFullRefresh();
        return;
    }

    // [🌐] 개별 한글 번역
    const transBtn = e.target.closest('.dm-lore-action-translate');
    if (transBtn) {
        const section = transBtn.dataset.section;
        const id = transBtn.dataset.id;
        const tKey = `${section}:${id}`;
        if (!section || !id || translatingItemKeys.has(tKey)) return;

        translatingItemKeys.add(tKey);
        renderDuckLoreTab();
        try {
            const res = await translateDuckLoreBatch({ section, itemId: id });
            if (res.succeeded > 0) {
                notify('success', '한글 번역이 완료되었습니다.');
            } else {
                notify('warning', '번역할 영문 원문이 없거나 번역에 실패했습니다.');
            }
        } catch (err) {
            notify('error', `번역 실패: ${err.message}`);
        } finally {
            translatingItemKeys.delete(tKey);
            triggerFullRefresh();
        }
        return;
    }

    // [👁️] 활성/비활성 토글
    const activeBtn = e.target.closest('.dm-lore-action-active');
    if (activeBtn) {
        const section = activeBtn.dataset.section;
        const id = activeBtn.dataset.id;
        const updated = await toggleDuckLoreFlag(section, id, 'is_active');
        if (updated) {
            await previewAndSyncInjection().catch(() => {});
            notify('info', updated.is_active ? '👁️ 항목이 활성화되었습니다.' : '항목이 비활성화(주입·게시판 제외)되었습니다.');
        }
        triggerFullRefresh();
        return;
    }

    // [✏️] 수정 열기/닫기
    const editBtn = e.target.closest('.dm-lore-action-edit');
    if (editBtn) {
        const key = `${editBtn.dataset.section}:${editBtn.dataset.id}`;
        editingItemKey = editingItemKey === key ? null : key;
        renderDuckLoreTab();
        return;
    }

    const cancelEditBtn = e.target.closest('.dm-lore-action-cancel-edit');
    if (cancelEditBtn) {
        editingItemKey = null;
        renderDuckLoreTab();
        return;
    }

    // [💾] 수정 저장
    const saveEditBtn = e.target.closest('.dm-lore-action-save-edit');
    if (saveEditBtn) {
        const box = saveEditBtn.closest('.dm-edit-box');
        if (!box) return;
        const section = saveEditBtn.dataset.section;
        const id = saveEditBtn.dataset.id;
        try {
            if (section === 'npc') {
                await editDuckLoreItem('npc', id, {
                    name_ko: box.querySelector('.dm-lore-edit-name-ko')?.value || '',
                    name_en: box.querySelector('.dm-lore-edit-name-en')?.value || '',
                    role: box.querySelector('.dm-lore-edit-role')?.value || '',
                    boardNick: box.querySelector('.dm-lore-edit-nick')?.value || '',
                    traits: box.querySelector('.dm-lore-edit-traits')?.value || '',
                    relationship: box.querySelector('.dm-lore-edit-rel')?.value || '',
                });
            } else if (section === 'plot') {
                await editDuckLoreItem('plot', id, {
                    category: box.querySelector('.dm-lore-edit-cat')?.value || 'foreshadow',
                    is_private: Boolean(box.querySelector('.dm-lore-edit-private')?.checked),
                    summary: box.querySelector('.dm-lore-edit-summary')?.value || '',
                });
            } else {
                await editDuckLoreItem('perm', id, {
                    fact: box.querySelector('.dm-lore-edit-fact')?.value || '',
                });
            }
            editingItemKey = null;
            await previewAndSyncInjection().catch(() => {});
            notify('success', '세계관 수첩 항목이 수정되었습니다.');
            triggerFullRefresh();
        } catch (err) {
            notify('warning', err.message);
        }
        return;
    }

    // [🗑️] 삭제
    const delBtn = e.target.closest('.dm-lore-action-delete');
    if (delBtn) {
        if (!window.confirm('이 세계관 수첩 항목을 삭제하시겠습니까?')) return;
        const section = delBtn.dataset.section;
        const id = delBtn.dataset.id;
        await deleteDuckLoreItem(section, id);
        editingItemKey = null;
        expandedOrigSet.delete(`${section}:${id}`);
        await previewAndSyncInjection().catch(() => {});
        notify('info', '세계관 수첩 항목이 삭제되었습니다.');
        triggerFullRefresh();
    }
}

/**
 * 메시지 구간 배지 문자열 포맷
 */
function formatRangeBadge(item) {
    if (item?.is_manual) return '수동 등록';
    if (Array.isArray(item?.msgRange) && item.msgRange.length === 2) {
        return `#${Number(item.msgRange[0]) + 1}~${Number(item.msgRange[1]) + 1}`;
    }
    if (Number.isFinite(Number(item?.created_msg_id ?? item?.first_seen_msg_id))) {
        const idx = Number(item.created_msg_id ?? item.first_seen_msg_id);
        return idx > 0 ? `#${idx + 1}` : '#1~';
    }
    return '';
}

/**
 * `[📖 세계관 수첩 (DuckLore)]` 탭 전체 렌더링
 */
export function renderDuckLoreTab() {
    if (typeof document === 'undefined') return;

    const tabBadge = document.getElementById('dm_tab_lore_badge');
    const lore = getDuckLoreStore();

    if (!isOneToOneChat() || !lore) {
        if (tabBadge) tabBadge.textContent = '0';
        return;
    }

    const trackedChars = ensureTrackedCharacters();
    const activeNpcs = lore.npcs.filter((n) => n && n.is_active);
    const unresolvedActivePlots = lore.plots.filter((p) => p && p.is_active && !p.is_resolved);
    const activePerms = lore.permanentChanges.filter((c) => c && c.is_active);
    const untranslatedCount = countUntranslatedDuckLoreItems();

    const totalActiveCount = activeNpcs.length + unresolvedActivePlots.length + activePerms.length;
    if (tabBadge) {
        tabBadge.textContent = String(totalActiveCount);
    }

    // 1. 상단 요약 현황 바
    const metricsEl = document.getElementById('dm_lore_metrics_summary');
    if (metricsEl) {
        metricsEl.innerHTML = `
            <span class="dm-metric">👤 인물 <strong>${activeNpcs.length}명</strong></span>
            <span class="dm-ducky-meta-sep">·</span>
            <span class="dm-metric">🧵 진행중 복선 <strong>${unresolvedActivePlots.length}건</strong></span>
            <span class="dm-ducky-meta-sep">·</span>
            <span class="dm-metric">📌 영구변화 <strong>${activePerms.length}건</strong></span>
        `;
    }

    // 우측 [🌐 미번역 일괄 번역 (N건)] 버튼 (미번역 있을 때만 활성화)
    const batchBtn = document.getElementById('dm_lore_batch_translate_btn');
    if (batchBtn && !isBatchTranslatingLore) {
        batchBtn.disabled = untranslatedCount === 0;
        batchBtn.textContent = `🌐 미번역 일괄 번역 (${untranslatedCount}건)`;
        batchBtn.classList.toggle('dm-btn-primary', untranslatedCount > 0);
    }

    // 2. 조건부 관계 격변 `personaAnchor` 갱신 추천 배너
    const bannerEl = document.getElementById('dm_lore_anchor_suggest_banner');
    if (bannerEl) {
        const html = buildAnchorSuggestionBannerHtml(lore);
        bannerEl.innerHTML = html;
        bannerEl.classList.toggle('dm-hidden', !html);
    }

    // 3. 수동 추가 박스 동기화 (입력 포커스 중이 아닐 때만 재렌더링)
    const addBox = document.getElementById('dm_lore_manual_add_box');
    if (addBox && !document.activeElement?.closest?.('#dm_lore_manual_add_box')) {
        renderManualAddBox();
    }

    // 4. 서브탭 네비게이션 렌더링
    const subTabsEl = document.getElementById('dm_lore_subtabs');
    if (subTabsEl) {
        const tabs = [
            { key: 'all', label: `📖 전체 보기 (${lore.npcs.length + lore.plots.length + lore.permanentChanges.length})` },
            { key: 'npc', label: `👤 인물 도감 (${lore.npcs.length})` },
            { key: 'plot', label: `🧵 복선 · 약속 (${unresolvedActivePlots.length}/${lore.plots.length})` },
            { key: 'perm', label: `📌 영구 설정 변화 (${lore.permanentChanges.length})` },
        ];
        subTabsEl.innerHTML = tabs
            .map(
                (t) =>
                    `<button type="button" class="menu_button dm-lore-subtab-btn ${currentSubTab === t.key ? 'dm-btn-primary' : ''}" data-subtab="${t.key}">${escapeHtml(t.label)}</button>`,
            )
            .join('');
    }

    const query = (document.getElementById('dm_lore_search')?.value || '').trim().toLowerCase();
    const container = document.getElementById('dm_lore_sections_container');
    if (!container) return;

    const sectionsHtml = [];
    if (currentSubTab === 'all' || currentSubTab === 'npc') {
        sectionsHtml.push(renderNpcSectionHtml(lore.npcs, trackedChars, query));
    }
    if (currentSubTab === 'all' || currentSubTab === 'plot') {
        sectionsHtml.push(renderPlotSectionHtml(lore.plots, query));
    }
    if (currentSubTab === 'all' || currentSubTab === 'perm') {
        sectionsHtml.push(renderPermanentSectionHtml(lore.permanentChanges, query));
    }

    container.innerHTML = sectionsHtml.join('');
}

/**
 * 구역 1: 👤 인물 도감 (NPC) 렌더링
 */
function renderNpcSectionHtml(npcs, trackedChars, query) {
    const sorted = [...npcs].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    const filtered = sorted.filter((n) => {
        if (!n) return false;
        if (!query) return true;
        const hay = [n.name_ko, n.name_en, n.role, n.role_ko, n.traits, n.traits_ko, n.relationship, n.relationship_ko, n.boardNick]
            .join(' ')
            .toLowerCase();
        return hay.includes(query);
    });

    const cardsHtml =
        filtered.length === 0
            ? `<div class="dm-empty-state">등록된 주변 인물이 없습니다. 대화에서 이름 있는 조연이 등장하면 자동으로 기록되며, 최근 대화/검색 기억에 이름이 언급될 때만 <code>&lt;mentioned_npcs&gt;</code>로 동적 주입됩니다 (미언급 시 0토큰).</div>`
            : filtered.map((npc) => renderNpcCardHtml(npc, trackedChars)).join('');

    return `
        <details class="dm-collapsible dm-lore-accordion" open>
            <summary class="dm-collapsible-header">
                <span>👤 인물 도감 (NPC) — <span class="dm-muted-small">언급 시에만 조건부 동적 주입 (미언급 0토큰)</span></span>
                <span class="dm-badge dm-badge-muted">${filtered.length}명</span>
            </summary>
            <div class="dm-collapsible-body">
                <div class="dm-lore-card-list">${cardsHtml}</div>
            </div>
        </details>
    `;
}

function renderNpcCardHtml(npc, trackedChars) {
    const itemKey = `npc:${npc.id}`;
    const isEditing = editingItemKey === itemKey;
    const isTranslating = translatingItemKeys.has(itemKey);
    const showOrig = expandedOrigSet.has(itemKey);
    const isTracked = isNpcTrackedInDucky(npc, trackedChars);

    const needsTranslation =
        (npc.role && !npc.role_ko) || (npc.traits && !npc.traits_ko) || (npc.relationship && !npc.relationship_ko);
    const hasAnyKo = Boolean(npc.role_ko || npc.traits_ko || npc.relationship_ko);

    const namePrimary = npc.name_ko || npc.name_en || '(이름 없음)';
    const nameSub = npc.name_ko && npc.name_en && npc.name_ko !== npc.name_en ? npc.name_en : '';
    const roleLabel = npc.role_ko || stripParentheticalKorean(npc.role || '');
    const traitsDisplay = npc.traits_ko || stripParentheticalKorean(npc.traits || '');
    const relDisplay = npc.relationship_ko || stripParentheticalKorean(npc.relationship || '');
    const rangeLabel = formatRangeBadge(npc);

    const bodyHtml = isEditing
        ? `
        <div class="dm-edit-box">
            <div class="dm-form-grid">
                <label class="dm-field">
                    <span>한글 이름 (<code>name_ko</code>)</span>
                    <input type="text" class="text_pole dm-lore-edit-name-ko" value="${escapeHtml(npc.name_ko || '')}" />
                </label>
                <label class="dm-field">
                    <span>영문 이름 (<code>name_en</code>)</span>
                    <input type="text" class="text_pole dm-lore-edit-name-en" value="${escapeHtml(npc.name_en || '')}" />
                </label>
                <label class="dm-field">
                    <span>역할/직함 (영문 원문)</span>
                    <input type="text" class="text_pole dm-lore-edit-role" value="${escapeHtml(stripParentheticalKorean(npc.role || ''))}" />
                </label>
                <label class="dm-field">
                    <span>게시판 고정닉 (<code>boardNick</code>)</span>
                    <input type="text" class="text_pole dm-lore-edit-nick" value="${escapeHtml(npc.boardNick || '')}" />
                </label>
                <label class="dm-field">
                    <span>1줄 특징 (영문 원문)</span>
                    <input type="text" class="text_pole dm-lore-edit-traits" value="${escapeHtml(stripParentheticalKorean(npc.traits || ''))}" />
                </label>
                <label class="dm-field">
                    <span>관계 (영문 원문)</span>
                    <input type="text" class="text_pole dm-lore-edit-rel" value="${escapeHtml(stripParentheticalKorean(npc.relationship || ''))}" />
                </label>
            </div>
            <div class="dm-row-end">
                <button type="button" class="menu_button dm-lore-action-cancel-edit">취소</button>
                <button type="button" class="menu_button dm-btn-primary dm-lore-action-save-edit" data-section="npc" data-id="${escapeHtml(npc.id)}">💾 저장</button>
            </div>
        </div>
        `
        : `
        <div class="dm-lore-npc-body">
            ${traitsDisplay ? `<div class="dm-lore-line"><strong>특징:</strong> ${escapeHtml(traitsDisplay)}</div>` : ''}
            ${relDisplay ? `<div class="dm-lore-line"><strong>관계:</strong> ${escapeHtml(relDisplay)}</div>` : ''}
            ${
                hasAnyKo
                    ? `<div class="dm-lore-orig-row">
                           <button type="button" class="menu_button dm-ducky-orig-toggle dm-lore-action-orig" data-key="${escapeHtml(itemKey)}">${showOrig ? '원문 숨기기' : '원문'}</button>
                       </div>`
                    : ''
            }
            ${
                showOrig
                    ? `<div class="dm-ducky-summary-en-sub">
                           ${npc.role ? `<div>Role: ${escapeHtml(stripParentheticalKorean(npc.role))}</div>` : ''}
                           ${npc.traits ? `<div>Traits: ${escapeHtml(stripParentheticalKorean(npc.traits))}</div>` : ''}
                           ${npc.relationship ? `<div>Rel: ${escapeHtml(stripParentheticalKorean(npc.relationship))}</div>` : ''}
                       </div>`
                    : ''
            }
        </div>
        `;

    const trackTooltip = isTracked
        ? '현재 Ducky 감정 추적 중 (클릭하여 감정 추적 해제)'
        : '클릭하여 Ducky 감정 추적 캐릭터(trackedChars)로 즉시 승격 (말투 앵커 자동 세팅)';
    const activeTooltip = npc.is_active ? '비활성화 (동적 주입 및 DuckBoard 제외)' : '활성화 (동적 주입 및 DuckBoard 포함)';

    return `
        <article class="dm-lore-card dm-lore-npc-card ${!npc.is_active ? 'is-inactive' : ''}" data-npc-id="${escapeHtml(npc.id)}">
            <div class="dm-card-header">
                <div class="dm-ducky-header-meta">
                    <strong class="dm-lore-npc-name">👤 ${escapeHtml(namePrimary)}</strong>
                    ${nameSub ? `<span class="dm-muted-small">(${escapeHtml(nameSub)})</span>` : ''}
                    ${roleLabel ? `<span class="dm-badge dm-badge-chapter">${escapeHtml(roleLabel)}</span>` : ''}
                    ${rangeLabel ? `<span class="dm-badge dm-badge-muted">${escapeHtml(rangeLabel)}</span>` : ''}
                    ${isTracked ? `<span class="dm-badge dm-badge-active" title="Ducky 감정기억 추적 대상">🐤 감정 추적중</span>` : ''}
                    ${npc.boardNick ? `<span class="dm-badge dm-lore-nick-badge" title="DuckBoard 카메오 등판 시 고정 닉네임">💬 게시판 닉: ${escapeHtml(npc.boardNick)}</span>` : ''}
                    ${!npc.is_active ? `<span class="dm-badge dm-badge-muted-item">비활성</span>` : ''}
                </div>
                <div class="dm-card-actions">
                    <button type="button" class="menu_button dm-lore-track-btn dm-lore-action-track ${isTracked ? 'is-tracked' : ''}" data-id="${escapeHtml(npc.id)}" title="${trackTooltip}">
                        🐤 감정 추적
                    </button>
                    ${
                        needsTranslation
                            ? `<button type="button" class="menu_button dm-emoji-btn dm-lore-action-translate" data-section="npc" data-id="${escapeHtml(npc.id)}" ${isTranslating ? 'disabled' : ''} title="한글 번역" data-tooltip="한글 번역">${isTranslating ? '⏳' : '🌐'}</button>`
                            : ''
                    }
                    <button type="button" class="menu_button dm-emoji-btn dm-lore-action-active" data-section="npc" data-id="${escapeHtml(npc.id)}" title="${activeTooltip}" data-tooltip="${activeTooltip}">👁️</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-lore-action-edit" data-section="npc" data-id="${escapeHtml(npc.id)}" title="인물 정보 수정" data-tooltip="인물 정보 수정">✏️</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-btn-danger dm-lore-action-delete" data-section="npc" data-id="${escapeHtml(npc.id)}" title="인물 삭제" data-tooltip="인물 삭제">🗑️</button>
                </div>
            </div>
            ${bodyHtml}
        </article>
    `;
}

/**
 * 구역 2: 🧵 복선 · 약속 렌더링
 */
function renderPlotSectionHtml(plots, query) {
    const sorted = [...plots].sort((a, b) => (b.created_msg_id || b.createdAt || 0) - (a.created_msg_id || a.createdAt || 0));
    const filtered = sorted.filter((p) => {
        if (!p) return false;
        if (!showResolvedPlots && p.is_resolved) return false;
        if (!query) return true;
        const catMeta = DUCKLORE_PLOT_CATEGORIES[normalizePlotCategory(p.category)];
        const hay = [catMeta.labelKo, p.category, p.summary, p.summary_ko].join(' ').toLowerCase();
        return hay.includes(query);
    });

    const cardsHtml =
        filtered.length === 0
            ? `<div class="dm-empty-state">${showResolvedPlots ? '기록된 복선·약속이 없습니다.' : '현재 진행 중인 미해결 복선·약속이 없습니다.'}</div>`
            : filtered.map((p) => renderPlotCardHtml(p)).join('');

    return `
        <details class="dm-collapsible dm-lore-accordion" open>
            <summary class="dm-collapsible-header">
                <span>🧵 복선 · 약속 — <span class="dm-muted-small">상단 캐시 고정 주입 (진행중 상위 5건) · 비공개(🔒)는 DuckBoard 완전 차단</span></span>
                <span class="dm-badge dm-badge-muted">${filtered.length}건</span>
            </summary>
            <div class="dm-collapsible-body">
                <div class="dm-lore-filter-row">
                    <button type="button" class="menu_button dm-lore-plot-filter-btn ${!showResolvedPlots ? 'dm-btn-primary' : ''}" data-mode="unresolved">진행중만 보기</button>
                    <button type="button" class="menu_button dm-lore-plot-filter-btn ${showResolvedPlots ? 'dm-btn-primary' : ''}" data-mode="all">해결됨 포함</button>
                </div>
                <div class="dm-lore-card-list">${cardsHtml}</div>
            </div>
        </details>
    `;
}

function renderPlotCardHtml(plot) {
    const itemKey = `plot:${plot.id}`;
    const isEditing = editingItemKey === itemKey;
    const isTranslating = translatingItemKeys.has(itemKey);
    const showOrig = expandedOrigSet.has(itemKey);
    const catKey = normalizePlotCategory(plot.category);
    const catMeta = DUCKLORE_PLOT_CATEGORIES[catKey];
    const rangeLabel = formatRangeBadge(plot);
    const hasKo = Boolean(String(plot.summary_ko || '').trim());
    const cleanSummaryEn = stripParentheticalKorean(plot.summary || '');
    const isInactive = !plot.is_active || Boolean(plot.is_resolved);

    const bodyHtml = isEditing
        ? `
        <div class="dm-edit-box">
            <div class="dm-form-grid">
                <label class="dm-field">
                    <span>카테고리</span>
                    <select class="text_pole dm-lore-edit-cat">
                        <option value="promise" ${catKey === 'promise' ? 'selected' : ''}>🤝 약속</option>
                        <option value="foreshadow" ${catKey === 'foreshadow' ? 'selected' : ''}>🔍 복선·비밀</option>
                        <option value="crisis" ${catKey === 'crisis' ? 'selected' : ''}>⚠️ 위기·목표</option>
                    </select>
                </label>
                <label class="dm-field">
                    <span>사생활 보호 (Fog of War)</span>
                    <label class="dm-inline-checkbox" style="margin-top: 6px;">
                        <input type="checkbox" class="dm-lore-edit-private" ${plot.is_private ? 'checked' : ''} />
                        <span>🔒 비공개 (DuckBoard 전달 완전 차단)</span>
                    </label>
                </label>
                <label class="dm-field dm-field-full">
                    <span>복선·약속 원문 (영문 · 수정 시 번역 자동 초기화)</span>
                    <textarea class="text_pole dm-lore-edit-summary" rows="2">${escapeHtml(cleanSummaryEn)}</textarea>
                </label>
            </div>
            <div class="dm-row-end">
                <button type="button" class="menu_button dm-lore-action-cancel-edit">취소</button>
                <button type="button" class="menu_button dm-btn-primary dm-lore-action-save-edit" data-section="plot" data-id="${escapeHtml(plot.id)}">💾 저장</button>
            </div>
        </div>
        `
        : `
        <div class="dm-ducky-summary-wrap">
            <div class="dm-ducky-summary-row">
                <div class="dm-ducky-analysis-box">${escapeHtml(hasKo ? plot.summary_ko : cleanSummaryEn)}</div>
                ${
                    hasKo
                        ? `<button type="button" class="menu_button dm-ducky-orig-toggle dm-lore-action-orig" data-key="${escapeHtml(itemKey)}">${showOrig ? '원문 숨기기' : '원문'}</button>`
                        : ''
                }
            </div>
            ${hasKo && showOrig ? `<div class="dm-ducky-summary-en-sub">${escapeHtml(cleanSummaryEn)}</div>` : ''}
        </div>
        `;

    const privTooltip = plot.is_private
        ? '🔒 비공개 ON: DuckBoard 커뮤니티 입력에서 100% 차단됩니다 (클릭하여 공개 전환)'
        : '🔓 공개 상태: DuckBoard 사전 루머 빌드업에 전달됩니다 (클릭하여 비공개 잠금)';
    const resTooltip = plot.is_resolved
        ? '해결됨 해제 (다시 진행중 복선으로 복원)'
        : '완료 처리 (프롬프트 및 DuckBoard 주입에서 제외)';
    const actTooltip = plot.is_active ? '비활성화 (주입 제외)' : '활성화 (주입 포함)';

    return `
        <article class="dm-lore-card dm-lore-plot-card dm-plot-cat-${catKey} ${isInactive ? 'is-inactive' : ''}" data-plot-id="${escapeHtml(plot.id)}">
            <div class="dm-card-header">
                <div class="dm-ducky-header-meta">
                    <span class="dm-lore-cat-pill dm-plot-cat-${catKey}">${catMeta.emoji} ${escapeHtml(catMeta.labelKo)}</span>
                    ${rangeLabel ? `<span class="dm-badge dm-badge-active">${escapeHtml(rangeLabel)}</span>` : ''}
                    ${plot.is_private ? `<span class="dm-badge dm-badge-pin" title="DuckBoard 커뮤니티 전달 100% 차단">🔒 비공개</span>` : `<span class="dm-badge dm-badge-muted" title="DuckBoard 사전 루머 빌드업 허용">🌐 공개</span>`}
                    ${plot.is_resolved ? `<span class="dm-badge dm-badge-active">✅ 해결됨</span>` : ''}
                    ${!plot.is_active ? `<span class="dm-badge dm-badge-muted-item">비활성</span>` : ''}
                </div>
                <div class="dm-card-actions">
                    <button type="button" class="menu_button dm-lore-chip-btn dm-lore-action-private ${plot.is_private ? 'is-locked' : ''}" data-id="${escapeHtml(plot.id)}" title="${privTooltip}">
                        🔒 비공개
                    </button>
                    <button type="button" class="menu_button dm-lore-chip-btn dm-lore-action-resolve ${plot.is_resolved ? 'is-resolved' : ''}" data-id="${escapeHtml(plot.id)}" title="${resTooltip}">
                        ✅ 해결됨
                    </button>
                    ${
                        !hasKo
                            ? `<button type="button" class="menu_button dm-emoji-btn dm-lore-action-translate" data-section="plot" data-id="${escapeHtml(plot.id)}" ${isTranslating ? 'disabled' : ''} title="한글 번역" data-tooltip="한글 번역">${isTranslating ? '⏳' : '🌐'}</button>`
                            : ''
                    }
                    <button type="button" class="menu_button dm-emoji-btn dm-lore-action-active" data-section="plot" data-id="${escapeHtml(plot.id)}" title="${actTooltip}" data-tooltip="${actTooltip}">👁️</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-lore-action-edit" data-section="plot" data-id="${escapeHtml(plot.id)}" title="복선 수정" data-tooltip="복선 수정">✏️</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-btn-danger dm-lore-action-delete" data-section="plot" data-id="${escapeHtml(plot.id)}" title="복선 삭제" data-tooltip="복선 삭제">🗑️</button>
                </div>
            </div>
            ${bodyHtml}
        </article>
    `;
}

/**
 * 구역 3: 📌 영구 설정 변화 렌더링
 */
function renderPermanentSectionHtml(perms, query) {
    const sorted = [...perms].sort((a, b) => (b.created_msg_id || b.createdAt || 0) - (a.created_msg_id || a.createdAt || 0));
    const filtered = sorted.filter((c) => {
        if (!c) return false;
        if (!query) return true;
        const hay = `${c.fact || ''} ${c.fact_ko || ''}`.toLowerCase();
        return hay.includes(query);
    });

    const cardsHtml =
        filtered.length === 0
            ? `<div class="dm-empty-state">기록된 영구 설정 변화가 없습니다. 동거·퇴사·이별·연인 발전·영구적 흉터 등 캐릭터 카드 시점 이후 바뀐 불변의 사실만 자동 수집됩니다.</div>`
            : filtered.map((c) => renderPermCardHtml(c)).join('');

    return `
        <details class="dm-collapsible dm-lore-accordion" open>
            <summary class="dm-collapsible-header">
                <span>📌 영구 설정 변화 — <span class="dm-muted-small">상단 캐시 고정 주입 (활성 전체)</span></span>
                <span class="dm-badge dm-badge-muted">${filtered.length}건</span>
            </summary>
            <div class="dm-collapsible-body">
                <div class="dm-lore-card-list">${cardsHtml}</div>
            </div>
        </details>
    `;
}

function renderPermCardHtml(perm) {
    const itemKey = `perm:${perm.id}`;
    const isEditing = editingItemKey === itemKey;
    const isTranslating = translatingItemKeys.has(itemKey);
    const showOrig = expandedOrigSet.has(itemKey);
    const hasKo = Boolean(String(perm.fact_ko || '').trim());
    const cleanFactEn = stripParentheticalKorean(perm.fact || '');
    const rangeLabel = formatRangeBadge(perm);

    const bodyHtml = isEditing
        ? `
        <div class="dm-edit-box">
            <label class="dm-field">
                <span>영구 설정 변화 원문 (영문 · 수정 시 번역 자동 초기화)</span>
                <textarea class="text_pole dm-lore-edit-fact" rows="2">${escapeHtml(cleanFactEn)}</textarea>
            </label>
            <div class="dm-row-end">
                <button type="button" class="menu_button dm-lore-action-cancel-edit">취소</button>
                <button type="button" class="menu_button dm-btn-primary dm-lore-action-save-edit" data-section="perm" data-id="${escapeHtml(perm.id)}">💾 저장</button>
            </div>
        </div>
        `
        : `
        <div class="dm-ducky-summary-wrap">
            <div class="dm-ducky-summary-row">
                <div class="dm-ducky-analysis-box">📌 ${escapeHtml(hasKo ? perm.fact_ko : cleanFactEn)}</div>
                ${
                    hasKo
                        ? `<button type="button" class="menu_button dm-ducky-orig-toggle dm-lore-action-orig" data-key="${escapeHtml(itemKey)}">${showOrig ? '원문 숨기기' : '원문'}</button>`
                        : ''
                }
            </div>
            ${hasKo && showOrig ? `<div class="dm-ducky-summary-en-sub">${escapeHtml(cleanFactEn)}</div>` : ''}
        </div>
        `;

    const actTooltip = perm.is_active ? '비활성화 (프롬프트 주입 제외)' : '활성화 (프롬프트 주입 포함)';

    return `
        <article class="dm-lore-card dm-lore-perm-card ${!perm.is_active ? 'is-inactive' : ''}" data-perm-id="${escapeHtml(perm.id)}">
            <div class="dm-card-header">
                <div class="dm-ducky-header-meta">
                    <span class="dm-badge dm-badge-pin">📌 영구변화</span>
                    ${rangeLabel ? `<span class="dm-badge dm-badge-active">${escapeHtml(rangeLabel)}</span>` : ''}
                    ${perm.is_major_relationship_shift ? `<span class="dm-badge dm-badge-chapter">💡 관계 격변</span>` : ''}
                    ${!perm.is_active ? `<span class="dm-badge dm-badge-muted-item">비활성</span>` : ''}
                </div>
                <div class="dm-card-actions">
                    ${
                        !hasKo
                            ? `<button type="button" class="menu_button dm-emoji-btn dm-lore-action-translate" data-section="perm" data-id="${escapeHtml(perm.id)}" ${isTranslating ? 'disabled' : ''} title="한글 번역" data-tooltip="한글 번역">${isTranslating ? '⏳' : '🌐'}</button>`
                            : ''
                    }
                    <button type="button" class="menu_button dm-emoji-btn dm-lore-action-active" data-section="perm" data-id="${escapeHtml(perm.id)}" title="${actTooltip}" data-tooltip="${actTooltip}">👁️</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-lore-action-edit" data-section="perm" data-id="${escapeHtml(perm.id)}" title="내용 수정" data-tooltip="내용 수정">✏️</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-btn-danger dm-lore-action-delete" data-section="perm" data-id="${escapeHtml(perm.id)}" title="삭제" data-tooltip="삭제">🗑️</button>
                </div>
            </div>
            ${bodyHtml}
        </article>
    `;
}
