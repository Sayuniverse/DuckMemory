/**
 * Ducky UI 컨트롤러 (`[감정기억 (Ducky)]` 화면 전용 모듈)
 * - 7색 감정 컬러 시스템 (.ducky-emo-{category}) + 비활성/해소 카드 무채색 회색(#6B7280, opacity 0.55) 구분
 * - 비동기·배치 한글 번역 UI:
 *   * 미번역 감정 1건 이상일 때만 상단 [🌐 미번역 일괄 번역 (N건)] 노출 (최대 10개씩 1-Call 배치 번역)
 *   * summary_ko가 없는 카드에만 [🌐 번역] 버튼 노출 (클릭 시 로딩 스피너)
 *   * 번역 완료 카드는 summary_ko 기본 표시 + 작은 [원문] 토글로 영문 summary 확인
 * - trackedChars 2명 이상일 때만 상단 [전체] [캐릭터A] [캐릭터B] 필터 탭 자동 노출 (1명일 때는 자동 숨김)
 * - 상단 톱니바퀴(⚙️ 추적 캐릭터 · 앵커)에서 trackedChars 및 초경량 말투·성격 앵커(personaAnchor) 확인·수정·재추출 지원
 * - 내림차순(최신 맨 위) 이모지 압축 카드: `💕 애정·신뢰 · 서연 · #11~20   📍 9   💭 21/25대화` (10점/고정 시 `💭 ∞`)
 * - 우측 원클릭 이모지 액션 버튼 5종: 📌 고정, ✅ 해소, 👁️ 활성/비활성, ✏️ 수정(자동 재임베딩 · 수명 재계산 · summary_ko 초기화), 🗑️ 삭제
 */

import { getDuckLoreStore } from './duckLoreManager.js';
import {
    buildAnchorSuggestionBannerHtml,
    handleAnchorSuggestionBannerClick,
} from './duckLoreUI.js';
import {
    countCompletedDialogueTurns,
    deleteDuckyEmotion,
    DUCKY_CATEGORIES,
    editDuckyEmotionAndReembed,
    ensureTrackedCharacters,
    getInitialLifespanTurns,
    getPersonaAnchors,
    normalizeDuckyCategory,
    savePersonaAnchors,
    toggleDuckyEmotionFlag,
    updateTrackedCharactersManual,
} from './duckyManager.js';
import { previewAndSyncInjection } from './injector.js';
import { getChatStore } from './memoryManager.js';
import { isOneToOneChat, notify } from './stBridge.js';
import { extractPersonaAnchorsOnce, translateDuckyEmotionsBatch } from './summarizer.js';
import { escapeHtml, stripParentheticalKorean } from './utils.js';

let selectedCharFilter = 'all';
let selectedCategoryFilter = 'all';
let includeInactiveAndResolved = false;
let editingEmotionId = null;
let isCharEditorOpen = false;
let isBatchTranslating = false;
const expandedOriginalIds = new Set();
const translatingEmotionIds = new Set();
let onRefreshCallback = null;

/**
 * 상위 UI 새로고침 콜백 연결
 * @param {() => void} cb
 */
export function setDuckyUIRefreshHook(cb) {
    onRefreshCallback = cb;
}

function triggerParentRefresh() {
    if (typeof onRefreshCallback === 'function') {
        onRefreshCallback();
    } else {
        renderDuckyTab();
    }
}

/**
 * 채팅방 변경 시 Ducky UI 로컬 필터/편집 상태 초기화
 */
export function resetDuckyUIOnChatSwitch() {
    selectedCharFilter = 'all';
    selectedCategoryFilter = 'all';
    editingEmotionId = null;
    isCharEditorOpen = false;
    expandedOriginalIds.clear();
    translatingEmotionIds.clear();
}

/**
 * Ducky 탭 DOM 이벤트 바인딩 (mountUI 시 1회 호출)
 */
export function bindDuckyUIEvents() {
    // 1. 상단 [🌐 미번역 일괄 번역 (N건)] 배치 1-Call 번역 버튼
    document.getElementById('dm_ducky_batch_translate_btn')?.addEventListener('click', async (e) => {
        if (isBatchTranslating) return;
        const btn = e.currentTarget;
        isBatchTranslating = true;
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> 일괄 번역 중...`;

        try {
            const res = await translateDuckyEmotionsBatch(undefined, {
                onProgress: ({ done, total }) => {
                    btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> 번역 중 (${done}/${total})...`;
                },
            });
            if (res.total === 0) {
                notify('info', '번역이 필요한 미번역 감정기억이 없습니다.');
            } else {
                notify(
                    'success',
                    `감정기억 일괄 한글 번역 완료: 성공 ${res.succeeded}건 / 실패 ${res.failed}건 (API ${res.apiCalls}회 호출)`,
                );
            }
        } catch (err) {
            notify('error', `감정기억 일괄 번역 실패: ${err.message}`);
        } finally {
            isBatchTranslating = false;
            btn.disabled = false;
            triggerParentRefresh();
        }
    });

    // 2. 추적 캐릭터 & personaAnchor 편집기 토글 (⚙️)
    document.getElementById('dm_ducky_char_gear_btn')?.addEventListener('click', () => {
        isCharEditorOpen = !isCharEditorOpen;
        const box = document.getElementById('dm_ducky_char_editor_box');
        box?.classList.toggle('dm-hidden', !isCharEditorOpen);
        renderDuckyTab();
    });

    // 3. personaAnchor 수동 저장 (💾 앵커 저장)
    document.getElementById('dm_ducky_save_anchors_btn')?.addEventListener('click', async () => {
        const inputs = document.querySelectorAll('#dm_ducky_char_tags_list .dm-ducky-anchor-input');
        const map = {};
        inputs.forEach((el) => {
            const charName = el.dataset.charName;
            if (charName) {
                map[charName] = el.value.trim();
            }
        });
        await savePersonaAnchors(map, { markInitialized: true });
        await previewAndSyncInjection().catch(() => {});
        notify('success', '캐릭터 말투·성격 앵커(personaAnchors)가 저장되고 상단 프롬프트에 즉시 반영되었습니다.');
        triggerParentRefresh();
    });

    // 4. personaAnchor 강제 재추출 (🔄 앵커 재추출)
    document.getElementById('dm_ducky_reextract_anchors_btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> 추출 중...`;
        try {
            await extractPersonaAnchorsOnce({ force: true, silent: false });
            await previewAndSyncInjection().catch(() => {});
            notify('success', '캐릭터 카드에서 초경량 말투·성격 앵커(12~15단어)를 재추출했습니다.');
        } catch (err) {
            notify('error', `앵커 재추출 실패: ${err.message}`);
        } finally {
            btn.disabled = false;
            btn.textContent = '🔄 앵커 재추출';
            triggerParentRefresh();
        }
    });

    // 5. 추적 캐릭터 추가
    const handleAddTrackedChar = async () => {
        const input = document.getElementById('dm_ducky_add_char_input');
        const val = String(input?.value || '').trim();
        if (!val) {
            notify('warning', '추가할 캐릭터 이름을 입력해 주세요.');
            return;
        }
        const current = ensureTrackedCharacters();
        if (current.some((c) => c.toLowerCase() === val.toLowerCase())) {
            notify('info', '이미 추적 목록에 존재하는 캐릭터입니다.');
            return;
        }
        await updateTrackedCharactersManual([...current, val]);
        if (input) input.value = '';
        notify('success', `추적 캐릭터 "${val}"이(가) 추가되었습니다.`);
        triggerParentRefresh();
    };

    document.getElementById('dm_ducky_add_char_btn')?.addEventListener('click', handleAddTrackedChar);
    document.getElementById('dm_ducky_add_char_input')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            handleAddTrackedChar();
        }
    });

    // 6. 추적 캐릭터 태그 삭제 위임
    document.getElementById('dm_ducky_char_tags_list')?.addEventListener('click', async (e) => {
        const delBtn = e.target.closest('.dm-action-remove-tracked-char');
        if (!delBtn) return;
        const name = delBtn.dataset.charName;
        const current = ensureTrackedCharacters();
        if (current.length <= 1) {
            notify('warning', '최소 1명의 추적 캐릭터는 유지되어야 합니다.');
            return;
        }
        const next = current.filter((c) => c !== name);
        await updateTrackedCharactersManual(next);
        if (selectedCharFilter === name) {
            selectedCharFilter = 'all';
        }
        notify('info', `추적 캐릭터 "${name}"이(가) 목록에서 제외되었습니다.`);
        triggerParentRefresh();
    });

    // 7. 다중 캐릭터 필터 탭 클릭 위임
    document.getElementById('dm_ducky_char_tabs')?.addEventListener('click', (e) => {
        const tabBtn = e.target.closest('.dm-ducky-char-tab');
        if (!tabBtn) return;
        selectedCharFilter = tabBtn.dataset.char || 'all';
        renderDuckyTab();
    });

    // 8. 7개 감정 카테고리 이모지 필터 클릭 위임
    document.getElementById('dm_ducky_cat_filters')?.addEventListener('click', (e) => {
        const catBtn = e.target.closest('.dm-ducky-cat-btn');
        if (!catBtn) return;
        selectedCategoryFilter = catBtn.dataset.cat || 'all';
        renderDuckyTab();
    });

    // 9. [활성만 보기] / [비활성·해소 포함] 체크박스
    document.getElementById('dm_ducky_include_inactive')?.addEventListener('change', (e) => {
        includeInactiveAndResolved = Boolean(e.target.checked);
        renderDuckyTab();
    });

    // 10. 검색 입력
    document.getElementById('dm_ducky_search')?.addEventListener('input', () => {
        renderDuckyTab();
    });

    // 11. 감정 카드 액션 위임 (🌐 번역, 원문 토글, 📌, ✅, 👁️, ✏️, 🗑️)
    document.getElementById('dm_ducky_list')?.addEventListener('click', handleDuckyCardAction);

    // 12. 큰 관계 변화 시 말투 앵커(personaAnchor) 갱신 추천 배너 위임
    document.getElementById('dm_ducky_anchor_suggest_banner')?.addEventListener('click', (e) => {
        handleAnchorSuggestionBannerClick(e);
    });
}

/**
 * 감정기억 카드 액션 버튼(🌐 번역, 원문 토글, 📌, ✅, 👁️, ✏️, 🗑️) 및 수정 폼 이벤트 처리
 */
async function handleDuckyCardAction(e) {
    // 🌐 개별 수동 번역 버튼 (summary_ko가 빈 카드에만 표시)
    const translateBtn = e.target.closest('.dm-ducky-action-translate');
    if (translateBtn) {
        const id = translateBtn.dataset.id;
        if (!id || translatingEmotionIds.has(id)) return;
        translatingEmotionIds.add(id);
        renderDuckyTab();
        try {
            const res = await translateDuckyEmotionsBatch([id]);
            if (res.succeeded > 0) {
                notify('success', '감정기억 한글 번역이 완료되었습니다.');
            } else {
                notify('warning', '감정기억 한글 번역에 실패했습니다.');
            }
        } catch (err) {
            notify('error', `감정기억 번역 오류: ${err.message}`);
        } finally {
            translatingEmotionIds.delete(id);
            triggerParentRefresh();
        }
        return;
    }

    // [원문] 토글 버튼 (번역된 카드에서 영문 summary 펼치기/접기)
    const origToggleBtn = e.target.closest('.dm-ducky-action-toggle-orig');
    if (origToggleBtn) {
        const id = origToggleBtn.dataset.id;
        if (expandedOriginalIds.has(id)) {
            expandedOriginalIds.delete(id);
        } else {
            expandedOriginalIds.add(id);
        }
        renderDuckyTab();
        return;
    }

    // 📌 감쇠 고정(Pin) 토글
    const pinBtn = e.target.closest('.dm-ducky-action-pin');
    if (pinBtn) {
        const updated = await toggleDuckyEmotionFlag(pinBtn.dataset.id, 'is_pinned');
        if (updated) {
            await previewAndSyncInjection().catch(() => {});
            notify('info', updated.is_pinned ? '📌 감정이 고정되었습니다 (감쇠 없음 · 상단 주입).' : '고정이 해제되었습니다.');
        }
        triggerParentRefresh();
        return;
    }

    // ✅ 감정 해소(Resolved) 토글
    const resolveBtn = e.target.closest('.dm-ducky-action-resolve');
    if (resolveBtn) {
        const updated = await toggleDuckyEmotionFlag(resolveBtn.dataset.id, 'is_resolved');
        if (updated) {
            await previewAndSyncInjection().catch(() => {});
            notify(
                'info',
                updated.is_resolved
                    ? '✅ 감정이 해소 처리되어 자동 비활성화되었습니다.'
                    : '감정 해소 상태가 해제되고 다시 활성화되었습니다.',
            );
        }
        triggerParentRefresh();
        return;
    }

    // 👁️ 활성/비활성 토글
    const activeBtn = e.target.closest('.dm-ducky-action-active');
    if (activeBtn) {
        const updated = await toggleDuckyEmotionFlag(activeBtn.dataset.id, 'is_active');
        if (updated) {
            await previewAndSyncInjection().catch(() => {});
            notify('info', updated.is_active ? '👁️ 감정이 활성화되었습니다.' : '감정이 비활성화(주입 제외)되었습니다.');
        }
        triggerParentRefresh();
        return;
    }

    // ✏️ 수정 모드 토글
    const editBtn = e.target.closest('.dm-ducky-action-edit');
    if (editBtn) {
        const id = editBtn.dataset.id;
        editingEmotionId = editingEmotionId === id ? null : id;
        renderDuckyTab();
        return;
    }

    // 수정 취소
    const cancelBtn = e.target.closest('.dm-ducky-action-cancel-edit');
    if (cancelBtn) {
        editingEmotionId = null;
        renderDuckyTab();
        return;
    }

    // 💾 수정 저장 (영문 수정 시 summary_ko 초기화 + 자동 재임베딩 + 중요도 수정 시 남은 대화 즉시 재계산)
    const saveBtn = e.target.closest('.dm-ducky-action-save-edit');
    if (saveBtn) {
        const box = saveBtn.closest('.dm-edit-box');
        if (!box) return;
        const id = saveBtn.dataset.id;
        const character = box.querySelector('.dm-ducky-edit-char')?.value.trim() || '';
        const category = box.querySelector('.dm-ducky-edit-cat')?.value || 'conflict';
        const importance = Number(box.querySelector('.dm-ducky-edit-imp')?.value || 5);
        const quote = box.querySelector('.dm-ducky-edit-quote')?.value.trim() || '';
        const summary = box.querySelector('.dm-ducky-edit-summary')?.value.trim() || '';

        if (!summary) {
            notify('warning', '감정 요약 본문(영문)을 입력해 주세요.');
            return;
        }

        saveBtn.disabled = true;
        saveBtn.textContent = '⏳ 저장 중...';
        try {
            const res = await editDuckyEmotionAndReembed(id, {
                character,
                category,
                importance,
                quote,
                summary,
            });
            editingEmotionId = null;
            await previewAndSyncInjection().catch(() => {});

            const parts = ['감정기억이 저장되었습니다'];
            if (res.importanceChanged) {
                const maxLife = getInitialLifespanTurns(res.item.importance);
                parts.push(`중요도 📍${res.item.importance} → 수명 💭 ${maxLife === null ? '∞' : `${maxLife}대화`} 재계산됨`);
            }
            if (res.reembedded) {
                parts.push('자동 재임베딩 완료');
            }
            notify('success', `${parts.join(' · ')}.`);
        } catch (err) {
            notify('error', `감정기억 수정 실패: ${err.message}`);
        } finally {
            triggerParentRefresh();
        }
        return;
    }

    // 🗑️ 삭제
    const delBtn = e.target.closest('.dm-ducky-action-delete');
    if (delBtn) {
        if (!window.confirm('이 감정기억을 삭제하시겠습니까?')) return;
        await deleteDuckyEmotion(delBtn.dataset.id);
        editingEmotionId = null;
        expandedOriginalIds.delete(delBtn.dataset.id);
        await previewAndSyncInjection().catch(() => {});
        notify('info', '감정기억이 삭제되었습니다.');
        triggerParentRefresh();
    }
}

/**
 * `[감정기억 (Ducky)]` 탭 전체 렌더링
 */
export function renderDuckyTab() {
    if (typeof document === 'undefined') return;

    const store = getChatStore();
    const tabBadge = document.getElementById('dm_tab_ducky_badge');

    if (!isOneToOneChat() || !store) {
        if (tabBadge) tabBadge.textContent = '0';
        return;
    }

    const trackedChars = ensureTrackedCharacters();
    const personaAnchors = getPersonaAnchors();
    const allEmotions = Array.isArray(store.ducky) ? store.ducky : [];
    const activeEmotions = allEmotions.filter((e) => e && e.is_active && !e.is_resolved);
    const untranslatedEmotions = allEmotions.filter(
        (e) => e && String(e.summary || '').trim() && !String(e.summary_ko || '').trim(),
    );
    const currentTurn = countCompletedDialogueTurns();

    if (tabBadge) {
        tabBadge.textContent = String(activeEmotions.length);
    }

    const metricActive = document.getElementById('dm_metric_ducky_active');
    const metricTotal = document.getElementById('dm_metric_ducky_total');
    const metricTurn = document.getElementById('dm_metric_ducky_turn');
    if (metricActive) metricActive.textContent = String(activeEmotions.length);
    if (metricTotal) metricTotal.textContent = String(allEmotions.length);
    if (metricTurn) metricTurn.textContent = `${currentTurn}대화`;

    // 0-A. 큰 관계 변화 감지 시 personaAnchor 갱신 추천 배너 노출
    const anchorBannerEl = document.getElementById('dm_ducky_anchor_suggest_banner');
    if (anchorBannerEl) {
        const lore = getDuckLoreStore();
        const bannerHtml = buildAnchorSuggestionBannerHtml(lore);
        anchorBannerEl.innerHTML = bannerHtml;
        anchorBannerEl.classList.toggle('dm-hidden', !bannerHtml);
    }

    // 0. 상단 [🌐 미번역 일괄 번역 (N건)] 버튼: 미번역 항목이 1개 이상일 때만 노출
    const batchTranslateBtn = document.getElementById('dm_ducky_batch_translate_btn');
    if (batchTranslateBtn) {
        if (untranslatedEmotions.length > 0) {
            batchTranslateBtn.classList.remove('dm-hidden');
            if (!isBatchTranslating) {
                batchTranslateBtn.disabled = false;
                batchTranslateBtn.textContent = `🌐 미번역 일괄 번역 (${untranslatedEmotions.length}건)`;
            }
        } else {
            batchTranslateBtn.classList.add('dm-hidden');
        }
    }

    // 1. 다중 캐릭터 필터 탭: trackedChars가 2명 이상일 때만 표시, 1명일 때는 숨김
    const charTabsContainer = document.getElementById('dm_ducky_char_tabs');
    if (charTabsContainer) {
        if (trackedChars.length >= 2) {
            charTabsContainer.classList.remove('dm-hidden');
            if (selectedCharFilter !== 'all' && !trackedChars.includes(selectedCharFilter)) {
                selectedCharFilter = 'all';
            }
            const tabs = [
                `<button type="button" class="menu_button dm-ducky-char-tab ${selectedCharFilter === 'all' ? 'dm-btn-primary' : ''}" data-char="all">전체 (${activeEmotions.length})</button>`,
                ...trackedChars.map((cName) => {
                    const cCount = activeEmotions.filter((e) => e.character === cName).length;
                    const isAct = selectedCharFilter === cName;
                    return `<button type="button" class="menu_button dm-ducky-char-tab ${isAct ? 'dm-btn-primary' : ''}" data-char="${escapeHtml(cName)}">${escapeHtml(cName)} (${cCount})</button>`;
                }),
            ];
            charTabsContainer.innerHTML = tabs.join('');
        } else {
            charTabsContainer.classList.add('dm-hidden');
            charTabsContainer.innerHTML = '';
            selectedCharFilter = 'all';
        }
    }

    // 2. 추적 캐릭터 & personaAnchor 편집기 목록 렌더링 (사용자가 앵커 input을 직접 타이핑 중일 때는 덮어쓰기 방지)
    const charTagsList = document.getElementById('dm_ducky_char_tags_list');
    const isEditingAnchorInput = Boolean(document.activeElement?.closest?.('#dm_ducky_char_tags_list'));
    if (charTagsList && !isEditingAnchorInput) {
        charTagsList.innerHTML = trackedChars
            .map((cName) => {
                const anchorVal = personaAnchors[cName] || '';
                return `
                    <div class="dm-ducky-anchor-row">
                        <span class="dm-ducky-char-chip">
                            <span>👤 ${escapeHtml(cName)}</span>
                            ${
                                trackedChars.length > 1
                                    ? `<button type="button" class="dm-chip-remove dm-action-remove-tracked-char" data-char-name="${escapeHtml(cName)}" title="추적 제외">✕</button>`
                                    : ''
                            }
                        </span>
                        <input
                            type="text"
                            class="text_pole dm-ducky-anchor-input"
                            data-char-name="${escapeHtml(cName)}"
                            value="${escapeHtml(anchorVal)}"
                            placeholder="12~15단어 영문 말투·성격 앵커 (예: dry sarcasm, hides vulnerability behind composure, blunt Korean)"
                        />
                    </div>
                `;
            })
            .join('');
    }

    // 3. 7개 고정 감정 카테고리 7색 이모지 필터 렌더링
    const catContainer = document.getElementById('dm_ducky_cat_filters');
    if (catContainer) {
        const catBtns = [
            `<button type="button" class="menu_button dm-ducky-cat-btn ${selectedCategoryFilter === 'all' ? 'dm-btn-primary' : ''}" data-cat="all">전체</button>`,
            ...Object.values(DUCKY_CATEGORIES).map((cat) => {
                const isAct = selectedCategoryFilter === cat.key;
                return `<button type="button" class="menu_button dm-ducky-cat-btn ducky-emo-${cat.key} ${isAct ? 'is-selected' : ''}" data-cat="${cat.key}" title="${escapeHtml(cat.descKo)}">${cat.emoji} ${escapeHtml(cat.labelKo)}</button>`;
            }),
        ];
        catContainer.innerHTML = catBtns.join('');
    }

    // 4. 필터링 및 내림차순(최신이 맨 위) 정렬
    const query = (document.getElementById('dm_ducky_search')?.value || '').trim().toLowerCase();
    const sorted = [...allEmotions].sort((a, b) => {
        const endDiff = (b.msgRange?.[1] ?? 0) - (a.msgRange?.[1] ?? 0);
        if (endDiff !== 0) return endDiff;
        return (b.createdAt ?? 0) - (a.createdAt ?? 0);
    });

    const filtered = sorted.filter((emo) => {
        if (!emo) return false;
        if (!includeInactiveAndResolved && (!emo.is_active || emo.is_resolved)) {
            return false;
        }
        if (selectedCharFilter !== 'all' && emo.character !== selectedCharFilter) {
            return false;
        }
        if (selectedCategoryFilter !== 'all' && normalizeDuckyCategory(emo.category) !== selectedCategoryFilter) {
            return false;
        }
        if (query) {
            const catMeta = DUCKY_CATEGORIES[normalizeDuckyCategory(emo.category)];
            const hay = [
                emo.character,
                catMeta.labelKo,
                catMeta.key,
                emo.summary,
                emo.summary_ko || '',
                emo.quote,
                ...(emo.keywords || []),
            ]
                .join(' ')
                .toLowerCase();
            if (!hay.includes(query)) return false;
        }
        return true;
    });

    const listContainer = document.getElementById('dm_ducky_list');
    if (!listContainer) return;

    if (filtered.length === 0) {
        listContainer.innerHTML = `<div class="dm-empty-state">표시할 감정기억이 없습니다. 대화가 요약될 때 캐릭터 시점의 감정과 실제 대사가 추가 API 호출 없이(1-Call) 함께 기록됩니다.</div>`;
        return;
    }

    listContainer.innerHTML = filtered.map((emo) => renderDuckyEmotionCardHtml(emo, trackedChars)).join('');
}

/**
 * 단일 감정기억 카드 HTML 생성 (7색 감정 컬러 시스템 + 비활성/해소 회색 처리 + 번역/원문 토글)
 * - 헤더 형식: `💕 애정·신뢰 · 서연 · #11~20   📍 9   💭 21/25대화` (10점 또는 고정 시 `💭 ∞`)
 */
function renderDuckyEmotionCardHtml(emo, trackedChars) {
    const catKey = normalizeDuckyCategory(emo.category);
    const catMeta = DUCKY_CATEGORIES[catKey];
    const rangeLabel = Array.isArray(emo.msgRange) ? `#${emo.msgRange[0] + 1}~${emo.msgRange[1] + 1}` : '#?';
    const imp = Number(emo.importance) || 5;
    const isPermanent = Boolean(emo.is_pinned) || imp >= 10 || emo.max_turns === null;
    const maxTurns = getInitialLifespanTurns(imp);
    const remTurns = Number.isFinite(Number(emo.remaining_turns)) ? Number(emo.remaining_turns) : maxTurns;
    const lifespanLabel = isPermanent ? '💭 ∞' : `💭 ${remTurns}/${maxTurns}대화`;
    const isEditing = editingEmotionId === emo.id;
    const isInactive = !emo.is_active || Boolean(emo.is_resolved);
    const hasTranslation = Boolean(String(emo.summary_ko || '').trim());
    const isTranslating = translatingEmotionIds.has(emo.id);
    const showOrigEn = expandedOriginalIds.has(emo.id);
    const cleanSummaryEn = stripParentheticalKorean(emo.summary || '');

    const cardClasses = [
        'dm-ducky-card',
        `ducky-emo-${catKey}`,
        emo.is_pinned ? 'is-pinned' : '',
        isInactive ? 'is-inactive' : '',
    ]
        .filter(Boolean)
        .join(' ');

    const statusBadges = [];
    if (emo.is_pinned) statusBadges.push(`<span class="dm-badge dm-badge-pin">📌 고정</span>`);
    if (emo.is_resolved) statusBadges.push(`<span class="dm-badge dm-badge-active">✅ 해소됨</span>`);
    else if (!emo.is_active) statusBadges.push(`<span class="dm-badge dm-badge-muted-item">만료·비활성</span>`);
    if (Number(emo.recall_count) > 0) {
        statusBadges.push(
            `<span class="dm-badge dm-badge-muted" title="RAG 회상 보너스(+3대화) 적용 횟수">회상 +${emo.recall_count}</span>`,
        );
    }

    const catOptionsHtml = Object.values(DUCKY_CATEGORIES)
        .map(
            (c) =>
                `<option value="${c.key}" ${c.key === catKey ? 'selected' : ''}>${c.emoji} ${escapeHtml(c.labelKo)} (${c.key})</option>`,
        )
        .join('');

    const summarySectionHtml = hasTranslation
        ? `
        <div class="dm-ducky-summary-wrap">
            <div class="dm-ducky-summary-row">
                <div class="dm-ducky-analysis-box">${escapeHtml(emo.summary_ko)}</div>
                <button type="button" class="menu_button dm-ducky-orig-toggle dm-ducky-action-toggle-orig" data-id="${escapeHtml(emo.id)}" title="영문 원문 요약 펼치기/접기">
                    ${showOrigEn ? '원문 숨기기' : '원문'}
                </button>
            </div>
            ${showOrigEn ? `<div class="dm-ducky-summary-en-sub">${escapeHtml(cleanSummaryEn)}</div>` : ''}
        </div>
        `
        : `
        <div class="dm-ducky-summary-wrap">
            <div class="dm-ducky-summary-row">
                <div class="dm-ducky-analysis-box">${escapeHtml(cleanSummaryEn)}</div>
                <button type="button" class="menu_button dm-ducky-translate-btn dm-ducky-action-translate" data-id="${escapeHtml(emo.id)}" ${isTranslating ? 'disabled' : ''} title="이 감정기억을 한글로 번역 (UI 표시 전용 · 프롬프트/임베딩 영향 없음)">
                    ${isTranslating ? '<i class="fa-solid fa-spinner fa-spin"></i> 번역 중...' : '🌐 번역'}
                </button>
            </div>
        </div>
        `;

    const bodyHtml = isEditing
        ? `
        <div class="dm-edit-box" data-edit-emo-id="${escapeHtml(emo.id)}">
            <div class="dm-form-grid">
                <label class="dm-field">
                    <span>캐릭터 (Character)</span>
                    <input type="text" class="text_pole dm-ducky-edit-char" list="dm_ducky_tracked_datalist" value="${escapeHtml(emo.character || '')}" />
                    <datalist id="dm_ducky_tracked_datalist">
                        ${trackedChars.map((c) => `<option value="${escapeHtml(c)}"></option>`).join('')}
                    </datalist>
                </label>
                <label class="dm-field">
                    <span>감정 카테고리 (7종 고정)</span>
                    <select class="text_pole dm-ducky-edit-cat">${catOptionsHtml}</select>
                </label>
                <label class="dm-field">
                    <span>중요도 📍 (1~10점 · 수정 시 남은 대화 즉시 재계산)</span>
                    <input type="number" class="text_pole dm-ducky-edit-imp" min="1" max="10" step="1" value="${imp}" />
                </label>
            </div>
            <label class="dm-field">
                <span>결정적 실제 대사 1줄 (한국어 원문)</span>
                <input type="text" class="text_pole dm-ducky-edit-quote" value="${escapeHtml(emo.quote || '')}" placeholder="캐릭터가 실제로 했던 한국어 대사 1줄" />
            </label>
            <label class="dm-field">
                <span>감정 요약 본문 (1~2문장 순수 영문 · 수정 시 자동 재임베딩 &amp; 기존 번역 초기화)</span>
                <textarea class="text_pole dm-ducky-edit-summary" rows="2">${escapeHtml(cleanSummaryEn)}</textarea>
            </label>
            <div class="dm-row-end">
                <button type="button" class="menu_button dm-ducky-action-cancel-edit">취소</button>
                <button type="button" class="menu_button dm-btn-primary dm-ducky-action-save-edit" data-id="${escapeHtml(emo.id)}">
                    💾 저장 (자동 재임베딩 · 수명 재계산)
                </button>
            </div>
        </div>
        `
        : `
        ${
            emo.quote
                ? `<div class="dm-ducky-quote-box">
                       <span class="dm-ducky-quote-mark">💬</span>
                       <span>${escapeHtml(emo.quote)}</span>
                   </div>`
                : ''
        }
        ${summarySectionHtml}
        `;

    const pinTooltip = emo.is_pinned ? '감쇠 고정 해제' : '감쇠 고정 (영구 유지 · 상단 주입)';
    const resolveTooltip = emo.is_resolved ? '감정 해소 취소 (다시 활성화)' : '감정 해소 처리 (자동 비활성화)';
    const activeTooltip = emo.is_active ? '비활성화 (프롬프트 주입 제외)' : '활성화 (프롬프트 주입 포함)';

    return `
        <article class="${cardClasses}" data-emo-id="${escapeHtml(emo.id)}">
            <div class="dm-card-header">
                <div class="dm-ducky-header-meta">
                    <span class="dm-ducky-emotion-pill">${catMeta.emoji} ${escapeHtml(catMeta.labelKo)}</span>
                    <span class="dm-ducky-meta-sep">·</span>
                    <strong class="dm-ducky-char-name">${escapeHtml(emo.character || '')}</strong>
                    <span class="dm-ducky-meta-sep">·</span>
                    <span class="dm-badge dm-badge-active">${escapeHtml(rangeLabel)}</span>
                    <span class="dm-ducky-stat-chip" title="중요도 (1~10점)">📍 ${imp}</span>
                    <span class="dm-ducky-stat-chip" title="남은 수명 / 초기 수명 (1대화 = 유저1 + 캐릭터1 왕복 턴)">${escapeHtml(lifespanLabel)}</span>
                    ${statusBadges.join('')}
                </div>
                <div class="dm-card-actions">
                    <button type="button" class="menu_button dm-emoji-btn dm-ducky-action-pin" data-id="${escapeHtml(emo.id)}" title="${pinTooltip}" data-tooltip="${pinTooltip}" aria-label="${pinTooltip}">📌</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-ducky-action-resolve" data-id="${escapeHtml(emo.id)}" title="${resolveTooltip}" data-tooltip="${resolveTooltip}" aria-label="${resolveTooltip}">✅</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-ducky-action-active" data-id="${escapeHtml(emo.id)}" title="${activeTooltip}" data-tooltip="${activeTooltip}" aria-label="${activeTooltip}">👁️</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-ducky-action-edit" data-id="${escapeHtml(emo.id)}" title="내용·대사·카테고리·중요도 수정" data-tooltip="내용·대사·카테고리·중요도 수정" aria-label="내용·대사·카테고리·중요도 수정">✏️</button>
                    <button type="button" class="menu_button dm-emoji-btn dm-btn-danger dm-ducky-action-delete" data-id="${escapeHtml(emo.id)}" title="감정기억 삭제" data-tooltip="감정기억 삭제" aria-label="감정기억 삭제">🗑️</button>
                </div>
            </div>
            ${bodyHtml}
        </article>
    `;
}
