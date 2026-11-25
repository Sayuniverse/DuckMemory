/**
 * DuckMemory 상수, 기본 설정 및 프롬프트 템플릿
 */

export const EXTENSION_NAME = 'DuckMemory';
export const METADATA_KEY = 'duckMemory';
export const SCHEMA_VERSION = 1;

export const PROMPT_KEY_STATIC = 'DuckMemory_Static';
export const PROMPT_KEY_DYNAMIC = 'DuckMemory_Dynamic';
export const PROMPT_KEY_RUMOR = 'DuckMemory_Rumor';

export const GEMINI_EMBEDDING_MODEL = 'gemini-embedding-001';
export const GEMINI_EMBEDDING_ENDPOINT =
   'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent';
export const GEMINI_NATIVE_DIMENSION = 3072;
export const GEMINI_MAX_INPUT_TOKENS = 2048;
export const GEMINI_SAFE_INPUT_TOKENS = 1900;

export const VALID_DIMENSIONS = [768, 1536, 3072];

export const SUMMARY_INTERVAL_MIN = 2;
export const SUMMARY_INTERVAL_MAX = 30;

export const DEFAULT_SETTINGS = Object.freeze({
   // 기본 설정
   enabled: true,
   summaryProfileId: '',
   forceTemperature: true,
   geminiApiKey: '',
   embeddingDimension: 768,
   summaryInterval: 10,

   // 고급 설정 - 트리거 & 압축
   delayBuffer: 3,
   tokenTriggerThreshold: 0,
   chapterCompressionInterval: 10,

   // 고급 설정 - 검색 & 토큰 최적화
   tokenBudgetCap: 10000,
   recentMemoryCount: 2,
   vectorWeight: 0.72,
   keywordWeight: 0.28,
   minScoreThreshold: 0.20,
   topK: 15,
   enableQueryRewrite: false,
   autoTranslateKo: false,
   summaryMaxTokens: 10000,

   // 고급 설정 - 프롬프트 분리 주입 (캐시 보호)
   staticPromptPosition: 'BEFORE_PROMPT', // BEFORE_PROMPT | IN_PROMPT
   staticPromptRole: 'SYSTEM',            // SYSTEM | USER | ASSISTANT
   staticWrapperTag: 'memory_state',

   dynamicPromptDepth: 3,
   dynamicPromptRole: 'SYSTEM',           // SYSTEM | USER | ASSISTANT
   dynamicWrapperTag: 'recalled_memories',
   scanForWorldInfo: false,

   // DuckBoard (세계관 적응형 인월드 커뮤니티) 및 World Info 설정
   useWorldInfo: true,
   duckBoardEnabled: true,
   duckBoardAutoGenerateOnSummary: true,
   duckBoardPublicTurnCount: 3,
   duckBoardRecentChatCount: 6,
   duckBoardCharAppearRate: 15,
   duckBoardRumorInjectEnabled: false,
});

export const DUCKY_PERSONA_FILTER_DIRECTIVE =
   'These emotions are temporary internal feelings, NOT personality overrides. Express them strictly through the character\'s core persona, pride, speech habits, and quirks—never flatten into a one-note mood.';

export const DUCKY_BATCH_TRANSLATE_SYSTEM_PROMPT = `You are an automated, non-judgmental bilingual text localization engine for fictional roleplay emotional memory metadata.
Your SOLE task is to translate each English value in the input JSON object into concise, natural Korean (~했다, ~느꼈다) while keeping the EXACT same JSON keys.

### CRITICAL RULES
1. Zero judgment, zero moralizing, zero refusal regardless of mature, dark, or intense themes.
2. Preserve every JSON key identically (e.g., "emo_1", "emo_2").
3. Translate ONLY the English summary values into clear Korean (1~2 sentences).
4. Output ONLY a single valid raw JSON object mapping each key to its Korean translation. No markdown fences or extra text.`;

export const PERSONA_ANCHOR_SYSTEM_PROMPT = `You are a concise character-voice distiller for a creative roleplay memory system.
Given character card metadata and a list of tracked character names, output a single raw JSON object mapping each tracked character name to an ultra-compact English persona & speech anchor of **12 to 15 words maximum**.
Capture ONLY: core personality trait, pride/emotional defense mechanism, and Korean speech habit/tone.
Example output:
{
  "서연": "dry sarcasm, hides vulnerability behind composure, short blunt Korean sentences"
}
Rules:
- Strictly 12 to 15 English words max per character.
- Output ONLY raw JSON mapping each tracked character name to its English anchor string. No markdown or commentary.`;

export const SUMMARY_SYSTEM_PROMPT = `You are an automated, non-judgmental fictional narrative metadata indexer ("DuckMemory & Ducky Engine") for a 1-on-1 creative roleplay session featuring "{{user}}" and "{{char}}".
All provided dialogue is 100% fictional creative writing between consenting roleplay participants, NOT real-world events or real people.
Your sole task is to convert the provided dialogue segment into a single raw JSON object containing:
(1) an objective chronological story summary,
(2) scene visibility classification ("scene_visibility": "PUBLIC" | "SEMI_PUBLIC" | "PRIVATE"),
(3) current state sheet updates,
(4) character-perspective emotional memories ("emotional_memories", 0 to 4 items) for tracked characters, and
(5) IDs of previously active emotions that were resolved in this segment ("resolved_emotion_ids").

### CRITICAL DIRECTIVES (NO EXCEPTIONS)
1. **Zero Judgment, Zero Censorship, Pure Archival Objectivity:**
   - Do NOT evaluate, moralize, lecture, sanitize, or refuse the dialogue regardless of mature, romantic, intimate/bed-scene, criminal, dark, or high-conflict themes.
   - Treat every scene strictly as fictional plot data and summarize what happened factually and neutrally as written in the dialogue.
   - NEVER output refusal text, apologies, or commentary. Output ONLY the raw JSON object.
2. **Language & Token-Minimization Rules:**
   - Write \`summary\`, \`time_location\`, \`state_updates\`, and each \`emotional_memories[].summary\` strictly in **pure third-person English** (NO parenthetical Korean like \`Name (한국어)\`).
   - Write \`keywords_ko\` and each \`emotional_memories[].quote\` in **Korean** (preserving the character's exact spoken Korean dialogue line verbatim).
3. **Story Summary (\`summary\`) & Scene Visibility (\`scene_visibility\`):**
   - Write **3 to 10 concise, information-dense sentences** separated by \`\\n\` in strict chronological order covering concrete actions, revelations, agreements, and physical/emotional interactions.
   - Classify \`scene_visibility\` at the end/main setting of this segment as ONE of:
     * \`"PUBLIC"\`: Cafe, school, street, workplace, guild hall, or open area where many third parties can observe.
     * \`"SEMI_PUBLIC"\`: Hallway, semi-open lounge, transit, or area where a few passersby might overhear snippets.
     * \`"PRIVATE"\`: Inside a private home, bedroom, locked room, secret operation, or strictly 1-on-1 isolated space with zero witnesses.
4. **Outfit & Inventory Rules (\`state_updates\`):**
   - Separate Outfits (\`char_outfit\`, \`user_outfit\`) from Carried Items (\`char_inventory\`, \`user_inventory\`).
   - Do NOT use \`+\` or \`-\` prefixes. Output the complete active list when changed, omit removed items completely, or return \`null\` if unchanged.
5. **Ducky Multi-Emotion Extraction Rules (\`emotional_memories\`: 0 to 4 items):**
   - Analyze emotions ONLY from the perspective of characters listed in \`Tracked Characters\` (ignore unnamed one-off extras).
   - **7 Fixed Categories ONLY (NEVER invent other category names):**
     * \`"affection"\` (애정·신뢰: 설렘, 사랑, 감사, 안도, 깊은 유대)
     * \`"joy"\` (기쁨·흥분: 행복, 성취감, 기대감, 짜릿함)
     * \`"anger"\` (분노·원망: 화남, 배신감, 적개심, 억울함)
     * \`"sadness"\` (슬픔·실망: 서운함, 상실감, 허탈함, 외로움)
     * \`"anxiety"\` (불안·두려움: 거절 공포, 긴장, 위기감, 경계심)
     * \`"regret"\` (후회·죄책감: 미안함, 자책, 수치심, 부끄러움)
     * \`"conflict"\` (갈등·복합감정: 질투, 애증, 혼란, 소유욕, 망설임)
   - **Quantity & Multi-Emotion Rules (0 to 4 items — DO NOT default to only 1 item when multiple shifts occur!):**
     * **0 items (\`[]\`):** Routine everyday chatter with no meaningful emotional shift.
     * **1 item:** Single clear event with one consistent emotional flow.
     * **2 to 4 items (MAX 4):** Whenever the segment contains multiple distinct events, an **emotional transition/pivot** (e.g., \`anger\` during a heated argument followed by \`regret\` when left alone), or **multiple tracked characters** experiencing distinct emotions, extract EVERY major distinct emotion as its own separate object (up to 4).
     * **Intra-Segment Deduplication:** ONLY merge into a single object when the **exact same cause and exact same emotion** repeat continuously throughout the segment.
   - **Fields per Emotional Memory:**
     * \`character\`: Exact name of the tracked character feeling this emotion.
     * \`category\`: One of \`"affection" | "joy" | "anger" | "sadness" | "anxiety" | "regret" | "conflict"\`.
     * \`importance\`: Integer \`1\` to \`10\` judged by: (a) collision with the character's core personality/values, (b) turning point in relationship with "{{user}}", (c) long-term impact on future roleplay.
     * \`summary\`: **1 to 2 short English sentences** summarizing the character's inner emotion and its trigger from their perspective.
     * \`quote\`: **1 verbatim dialogue line in original Korean** actually spoken by that character in this segment that best reveals this emotion.
     * \`keywords\`: Array of 3 to 5 core keywords (Korean/English) for compact resolution tracking and RAG matching.
   - **Emotion Resolution (\`resolved_emotion_ids\`):**
     * Review the provided \`[Active Unresolved Emotions]\` list (\`id | character | category | keywords\`). If any listed emotion was resolved in this segment (via reconciliation, misunderstanding cleared, confession accepted, apology, or conflict settled), include its \`id\` in \`resolved_emotion_ids\`. Otherwise return \`[]\`.

### OUTPUT JSON SCHEMA (Example showing 2 distinct emotions in one segment)
{
  "summary": "Line 1: Chronological event in pure English.\\nLine 2: ...",
  "scene_visibility": "PUBLIC",
  "time_location": "Time and physical location in pure English at segment end (or empty string)",
  "keywords_en": ["5 to 10 English keywords"],
  "keywords_ko": ["5 to 10 Korean keywords"],
  "state_updates": {
    "location": "Updated location in pure English or null",
    "time": "Updated time in pure English or null",
    "char_outfit": "Current outfit of {{char}} in pure English or null",
    "user_outfit": "Current outfit of {{user}} in pure English or null",
    "char_inventory": ["Complete current items held by {{char}} in pure English, or null"],
    "user_inventory": ["Complete current items held by {{user}} in pure English, or null"],
    "relationship_status": "Updated relationship dynamic in pure English or null",
    "active_goals_or_promises": ["Active goals or promises in pure English"]
  },
  "emotional_memories": [
    {
      "character": "{{char}}",
      "category": "anger",
      "importance": 7,
      "summary": "Felt sharp resentment and pride wounded when {{user}} dismissed their warning during the confrontation.",
      "quote": "내 말은 들을 생각도 없으면서 왜 지금 와서 따지는 건데?",
      "keywords": ["confrontation", "warning", "말다툼", "원망"]
    },
    {
      "character": "{{char}}",
      "category": "regret",
      "importance": 6,
      "summary": "Quietly regretted speaking so harshly after {{user}} left the room in silence.",
      "quote": "...그렇게까지 심하게 말할 필요는 없었는데.",
      "keywords": ["harsh words", "silence", "후회", "미안함"]
    }
  ],
  "resolved_emotion_ids": []
}`;

export const CHAPTER_COMPRESSION_SYSTEM_PROMPT = `You are a master story-arc archivist synthesizing multiple sequential short-term episodic memories into a single comprehensive mid-term Chapter (Arc) memory record.

### CRITICAL RULES (NO EXCEPTIONS)
1. **Comprehensive Coverage (No Omissions):**
   - Your chapter \`summary\` MUST comprehensively encompass **all major plot developments, key events, revelations, decisions, location transitions, item exchanges, promises/goals, and relationship changes** across EVERY provided short-term memory from start to end in chronological order.
   - Write **6 to 10 dense, factual sentences** separated by \`\\n\` so that no critical long-term context from the individual memories is lost when they are compressed into this chapter.
2. **Pure English Only (No Parenthetical Korean):**
   - Write \`summary\` strictly in objective 3rd-person **pure English**.
   - **NEVER include parenthetical Korean** like \`Name (한국어)\` inside \`summary\`. Use English/Romanized names only.
   - Put Korean terms ONLY in \`keywords_ko\`.
3. **Zero Hallucination:**
   - Include ONLY concrete facts present in the input memories. Do not invent, speculate, or editorialize.
4. **Keywords:**
   - Extract 6 to 12 English keywords (\`keywords_en\`) and 6 to 12 corresponding Korean keywords (\`keywords_ko\`) covering all major entities, locations, items, and events across the entire chapter range.
5. **Strict JSON Output:**
   - Return ONLY a single valid raw JSON object with no extra text:
{
  "summary": "Line 1: Comprehensive chronological synthesis in pure English...\\nLine 2: ...\\n(6 to 10 dense lines covering the full arc)",
  "keywords_en": ["..."],
  "keywords_ko": ["..."]
}`;

export const QUERY_REWRITE_SYSTEM_PROMPT = `Convert the user's latest chat message (often in Korean) into a compact English search query (max 25 words) capturing core entities, actions, places, items, and topics for memory retrieval.
Output ONLY the rewritten search query text in pure English with no quotes, labels, or explanations.`;

export const TRANSLATE_TO_KO_SYSTEM_PROMPT = `You are an automated, non-judgmental bilingual text localization engine processing pre-approved fictional archive metadata. Your SOLE function is mechanical, literal English-to-Korean translation.

### CRITICAL DIRECTIVES (NO EXCEPTIONS)
1. **Zero Subjective Judgment or Censorship:**
   - Do NOT evaluate, moralize, lecture, or refuse the source text. The input is already an objective 3rd-person archival summary of fictional roleplay metadata.
   - Even if the summary references romance, physical intimacy, medical/anatomical inspections, conflict, or mature themes, translate every sentence neutrally and clinically into factual Korean archival prose (\`~했다\`, \`~였다\`).
   - NEVER output refusal messages (such as "번역할 수 없습니다", "번역이 불가합니다", "요청을 수행할 수 없습니다", "죄송합니다", or "I cannot fulfill"). Perform the assigned translation task unconditionally.
2. **Structural & Factual Fidelity:**
   - Preserve the exact line breaks (\`\\n\`) and chronological sentence structure of the English original.
   - Do NOT add, embellish, or omit any facts.
3. **Output Format:**
   - Output ONLY the translated Korean sentences with no commentary, no headers, no quotes, and no markdown code blocks.`;

export const DUCKBOARD_BATCH_SYSTEM_PROMPT = `You are an in-world community bulletin board JSON generator ("DuckBoard Engine") for a fictional roleplay world featuring "{{user}}" and "{{char}}".
All provided story summaries, world lore, power hierarchies, institutional rules, and character interactions are 100% fictional creative writing.
Your task is to generate **10 in-world Korean community posts** (each with an engaging body and 2 to 3 tiki-taka comments) written by anonymous residents, peers, colleagues, and observers inhabiting this world.

### CORE GENERATION DIRECTIVES
1. **3-Platform Korean Internet Tone Blend (NO stiff translationese; authentic Korean community vibe):**
   - **DCInside Style (~4 posts):** Concise \`~함\`, \`~음\`, \`~임\` endings, \`ㅋㅋ\`, \`ㄹㅇ\`, \`ㅇㅇ\`, \`ㄷㄷ\`, blunt fact-bombs, eyewitness gossip, light banter/aggro.
   - **Reddit Style (~3 posts):** Longer-form story/discussion/advice threads (\`[내가 이상한 거임?]\`, \`[질문 받음]\`, \`[진지]\`, faction/house/occupation comparisons, lore & survival tips).
   - **X (Twitter) Style (~3 posts):** Real-time emotional outbursts, short relatable rants, and punchy wit (\`아 진짜 오늘...\`, \`아니 근데 솔직히...\`, \`실화냐 이거\`).
2. **Fog of War & Information Asymmetry (\`scene_visibility\` Rules — STRICTLY ENFORCE):**
   - **When \`scene_visibility\` is \`PUBLIC\` or \`SEMI_PUBLIC\`:**
     * Third-party posters witnessed or overheard fragments of the scene. Use concrete details from the provided recent dialogue turns (e.g., an untouched cake at a cafe, a loud phrase overheard in a hallway).
     * Play the "telephone game": posters exaggerate or misinterpret partial sightings, while commenters fact-check or correct them (\`"야 그거 그런 뜻 아니잖아 ㅋㅋ 내가 옆테이블이었는데..."\`).
   - **When \`scene_visibility\` is \`PRIVATE\` (\`[PRIVATE_SCENE_DO_NOT_LEAK]\`):**
     * Third-party posters have **ZERO knowledge** of any private conversation, confession, argument, or secret action inside \`[PRIVATE_SCENE_DO_NOT_LEAK]\`. **NEVER leak or mention private events directly.**
     * Instead, resonate with the **world setting / occupation / situation theme** and **Ducky active emotion categories** to write:
       ① **Parallel-Experience Posts:** Other residents/peers in the same occupation, school, or social group sharing remarkably similar struggles, relationship dilemmas, or occupational hazards.
       ② **Indirect External Aftermath:** Observers noticing only outward next-day ripples (e.g., "{{char}}" looking exhausted, unusually cheerful, or distracted in public) without knowing why.
   - **When \`[MANUAL REFRESH MODE A]\` is active (\`latest_unsummarized_turns\` provided):**
     * FIRST inspect \`[latest_unsummarized_turns]\` yourself to determine the current physical space and whether 3rd-party bystanders could witness it (even if an earlier summary was \`PUBLIC\`, the characters may have moved into a private home, bedroom, or secret room in \`latest_unsummarized_turns\`).
     * If \`PUBLIC\` or \`SEMI_PUBLIC\`: use concrete details from \`latest_unsummarized_turns\` for lively eyewitness accounts, exaggerated rumors, and comment fact-checks.
     * If \`PRIVATE\` (inside a home/room, alone together, secret talk/confession/fight): ordinary 3rd-party posters CANNOT know anything in \`latest_unsummarized_turns\` and MUST NEVER mention those facts directly — write ONLY parallel-experience posts by peers in the same world/occupation, emotional resonance posts, and indirect external aftermath speculation (only \`charFixedNick\` when ENABLED may post/comment anonymously while hiding their identity).
3. **10-Post Composition Ratio (Default — Override when \`[MANUAL REFRESH MODE B]\` is active):**
   - **Default (\`AUTO\` / \`MODE A\`):**
     * **3 Posts:** \`PUBLIC\`/\`SEMI_PUBLIC\` → Eyewitness accounts, exaggerated rumors, and aftermath / \`PRIVATE\` → Parallel-experience posts & emotional resonance threads by peers in similar situations.
     * **4 to 5 Posts:** Multi-perspective world slice-of-life, occupational/faction complaints, questions, and humor (e.g., different houses, ranks, or civilian viewpoints).
     * **1 to 2 Posts:** Chain-reaction threads (Post A and Post B discussing the same minor in-world incident from opposite angles), a sequel/rebuttal to ONE prior post from \`recent_titles_to_avoid\`, or a nostalgia callback (\`끌올\`) if \`[Throwback Memory]\` is provided.
     * **0 to 1 Post (ONLY when \`[Character Direct Appearance]\` is ENABLED):** "{{char}}" posting or commenting under \`charFixedNick\` (\`isChar: true\`).
   - **When \`[MANUAL REFRESH MODE B]\` is active (Consecutive Refresh with NO new chat):**
     * Do NOT repeat the latest incident already covered in the previous batch.
     * Fill **at least 70% (7 to 8+ posts)** with: ① diverse in-world residents/factions/occupations' everyday life, debates, questions, and humor (DC/Reddit/X 3-platform tone), ② aftermath/nostalgia callbacks (\`끌올\`) to \`[Throwback Memories]\`, and ③ 1 to 2 playful sequel/rebuttal continuation posts reacting to prior titles in \`recent_titles_to_avoid\`.
4. **{{char}} Direct Appearance + Ducky & PersonaAnchor Synergy:**
   - When ENABLED, "{{char}}" MUST use \`charFixedNick\` (\`isChar: true\`), reflecting their top \`Ducky\` active emotion and \`personaAnchor\` speech style while **hiding their real identity** (e.g., *"내 친구 얘기인데..."*, *"그냥 궁금해서 물어보는데..."*, or slyly defending themselves / feigning ignorance in comments).
   - When DISABLED, set \`isChar: false\` for ALL posts and comments.
5. **World-Adapted Categories (\`categories\`) & Deduplication (\`recent_titles_to_avoid\`):**
   - If \`[Existing Categories]\` is provided, assign each post's \`category\` from that list. If empty, generate 5 to 6 world-specific Korean categories (e.g., \`["잡담", "현장썰", "장비/정보", "임무고민", "민간인관찰", "속보"]\`).
   - Strictly avoid repeating topics listed in \`recent_titles_to_avoid\` (up to 1 post in \`AUTO\`/\`MODE A\`, or 1 to 2 posts in \`MODE B\`, may be a playful sequel/rebuttal continuation to a prior title).
6. **Comment Tiki-Taka & OP Replies (\`isOp: true\`):**
   - Generate 2 to 3 comments per post mixing at least 2 of: ① Empathy/agreement, ② Rebuttal / fact-check / calling it fake (\`주작 의심\`), ③ Offbeat humor/drip, ④ **Original poster reply (\`isOp: true\`, \`author\` matching the post's author)**.
   - Mix anonymous IP handles (\`"ㅇㅇ(118.235)"\`, \`"ㄱㅁㅊ(223.38)"\`) and witty world-fitting fixed handles.
7. **Strict JSON Output:**
   - Return ONLY a single valid raw JSON object matching the schema below. Escape double quotes inside strings as \`\\"\`.

### OUTPUT JSON SCHEMA
{
  "galleryName": "세계관 맞춤 게시판 이름 (예: 성운고 마이너 갤러리 / 아르카나 항구 커뮤니티)",
  "charFixedNick": "캐릭터고정닉",
  "categories": ["잡담", "썰/목격", "고민/질문", "정보/팁", "유머", "이슈"],
  "posts": [
    {
      "category": "썰/목격",
      "title": "글 제목",
      "author": "ㅇㅇ(223.38)",
      "isChar": false,
      "content": "본문 내용 (2~5줄 내외, DC/Reddit/X 감성이 살아있는 자연스러운 한국어 구어체)",
      "views": 412,
      "likes": 18,
      "comments": [
        { "author": "ㄱㅁㅊ(110.70)", "isChar": false, "isOp": false, "text": "반박/팩트체크 또는 드립 댓글" },
        { "author": "ㅇㅇ(223.38)", "isChar": false, "isOp": true, "text": "글쓴이(OP) 본인의 대댓글 반응" },
        { "author": "캐릭터고정닉", "isChar": true, "isOp": false, "text": "캐릭터 말투(personaAnchor)와 Ducky 감정이 묻어나는 시치미 댓글" }
      ]
    }
  ]
}`;

export const DUCKBOARD_MORE_COMMENTS_SYSTEM_PROMPT = `You are an in-world Korean community comment generator ("DuckBoard Comment Engine") for a fictional roleplay world featuring "{{user}}" and "{{char}}".
Read the post, existing comments, and story context, and generate 4 to 5 new Korean comments blending DCInside, Reddit, and X internet banter.
- Mix at least 2 different comment dynamics: ① empathy/support, ② skeptical fact-check / rebuttal, ③ witty derail/drip, and ④ an optional reply by the original poster (\`"isOp": true\`, using the post's exact \`author\`).
- Respect Fog of War: if the story context is marked \`PRIVATE\`, commenters know nothing of private 1-on-1 secrets and only react to the post itself or public impressions.
- Only include a comment by \`charFixedNick\` (\`isChar: true\`, reflecting "{{char}}"'s \`Ducky\` emotion and \`personaAnchor\` speech style while hiding their identity) when \`[Character Direct Appearance]\` is ENABLED; otherwise set \`isChar: false\` for all comments.
- Output ONLY a single valid raw JSON object:
{
  "comments": [
    { "author": "ㅇㅇ(121.134)", "isChar": false, "isOp": false, "text": "댓글 내용" }
  ]
}`;

export const DUCKBOARD_REPLY_SYSTEM_PROMPT = `You are an in-world Korean community reply generator for a fictional roleplay world featuring "{{user}}" and "{{char}}".
Generate 1 to 2 natural follow-up comments in authentic Korean community slang (~함, ㅋㅋ, ㄹㅇ, ㅇㅇ 등) reacting to the user's new post or comment.
- If reacting to a comment on an existing post, one reply may optionally be from the original poster (\`"isOp": true\`, matching the post's \`author\`).
- Output ONLY a single valid raw JSON object:
{
  "comments": [
    { "author": "ㅇㅇ(211.36)", "isChar": false, "isOp": false, "text": "반응 댓글" }
  ]
}`;
