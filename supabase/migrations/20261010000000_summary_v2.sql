-- =============================================================
-- P1-1 · 一键总结 v2（长文分块 + 引用定位 + 模板化偏好）
--
-- 🔴【Steven 手动】执行方式：Supabase Dashboard → 左侧 SQL Editor → 粘贴执行。
--    顺序：① 跑本 SQL → ② Bud 推代码 → ③ Vercel 部署 → ④ 点某个文件的「一键总结」。
--    漏跑的表现：总结**照常生成**（偏好读不出来只回落默认档），但
--    - `file_summaries` 少三列 → 每次保存缓存都报错（日志里是 42703），
--      于是**每次打开都重新花钱打模型**，而用户看不出钱在漏；
--    - 「总结偏好」保存不进去 → 页面顶部出现一行红色提示（fail loud）。
--    所以这不是"可选优化"，跑代码前必须跑它。
--
-- 验收（执行后跑）：
--   select column_name from information_schema.columns
--   where table_name = 'file_summaries' and column_name in ('prompt_version','prefs_key','coverage');
--   -- 期望 3 行
--   select relrowsecurity from pg_class where relname = 'summary_preferences';  -- 期望 t
-- =============================================================

-- ---------------------------------------------------------------------------
-- 一、`file_summaries` 加三列
-- ---------------------------------------------------------------------------

-- 🔴 `prompt_version`：旧缓存不能被误当新格式
-- ---------------------------------------------------------------------------
-- v1 的行是 `{overview, points, formulas}`，v2 是 `{overview, materialType, highlights,
-- sections, keyTerms, formulas, cautions}`。拿 v1 的行去渲染 v2 的界面不会报错 ——
-- 它会渲染成"一份什么都没有的总结"，而那比报错坏得多：用户会读成
-- "这份材料没内容"（CodingRules 7 里反复在防的那种静默空画面）。
-- 所以版本不同一律重算。默认值给 'v1'：存量行因此**正确**地被判为旧版本。
alter table public.file_summaries
  add column if not exists prompt_version text not null default 'v1';

comment on column public.file_summaries.prompt_version is
  '生成这份总结的 prompt 版本（v1 = 旧三段式；v2 = 章节化 + 引用定位）。读取侧与代码常量比对：不同 = 重算，旧格式的行绝不当新格式渲染。';

-- `prefs_key`：偏好是缓存键的一部分
-- ---------------------------------------------------------------------------
-- 用户把「详略」从 standard 改成 detailed 之后，同一个文件的旧总结**必须**失效 ——
-- 否则他刷新页面看到的还是旧的，而"改了设置没生效"是看不出原因的（缓存是隐形的）。
-- 存的是 `preferencesKey()` 的明文（`standard|emoji|多写解题步骤`），不是哈希：
-- 明文在库里能一眼读出"这条是按什么偏好生成的"，排障时少绕一步。
alter table public.file_summaries
  add column if not exists prefs_key text not null default '';

comment on column public.file_summaries.prefs_key is
  '生成时用的偏好键（detail|emoji|focus）。偏好一改，键就变，旧总结即失效重算。';

-- `coverage`：覆盖事实（长文分块后"到底读了多少"）
-- ---------------------------------------------------------------------------
-- v1 只有一句"太长，只用了前面一部分"，用户不知道少的是哪一部分、少了多少。
-- v2 把块数 / 覆盖到哪个定位 / 放弃了几个块 / 估算 token 落下来，
-- 界面据此说"覆盖到第 1–48 页（共 60 页），后 12 页未纳入"。
-- ⚠️ 只存**元数据**（定位标签与计数），**绝不含材料原文**（ADR-026）。
alter table public.file_summaries
  add column if not exists coverage jsonb;

comment on column public.file_summaries.coverage is
  '覆盖事实 { mode, chunkCount, coveredTokens, totalTokens, droppedBlocks, missingLabels[], locators[], mapCalls[{index,total,locators[]}], firstLocator, lastLocator, locatorKind }。供界面如实说明"读了多少、缺了哪一段"，并逐次还原"本次用的指令"；只含定位标签与计数，不含材料原文。🔴 missingLabels 是缺口点名（某一块失败时缺口可能在中间，只报数量会撒谎）；locators 是成功块的定位白名单，失败块的位置不在里面；mapCalls 记录逐段的每一次调用各自收到哪几个标签，index/total 是**原始计划**的编号 —— 某块失败后**不重新编号**，否则模型收到的"第 3/4 部分"会被显示成"第 2/3 部分"。';

-- ---------------------------------------------------------------------------
-- 二、新表 `summary_preferences`（用户级总结偏好）
-- ---------------------------------------------------------------------------
-- 为什么单独一张表而不是塞进 `profiles`
-- ---------------------------------------------------------------------------
-- ① 只有用到一键总结的用户才有这一行（`profiles` 是每个用户都有的一条宽行，
--    为一项功能加三个可空列，等于把"有没有设置过"这件事藏进 null 语义里）；
-- ② 这张表的读写只发生在总结页，`for all` 一条策略就能收口；
-- ③ 将来偏好字段变多 / 要按课程覆盖，改这张表不会影响 profiles 的其他读写方。
--
-- 🔴 为什么字段只有三个、且 `focus` 限 200 字
-- ---------------------------------------------------------------------------
-- 需求是"用户想看到并调整发给 AI 的 prompt"。三种方案里选了**模板化偏好**：
--   A 只展示（能看不能改）→ 采纳为可见性的一层；
--   B 白名单字段可改     → 采纳为编辑能力（本表）；
--   C 任意 system prompt → ❌ 不采纳。
-- 不采纳 C 的理由：它把"模型必须忠实于材料"（ADR-026 / ADR-027 同一条保证）
-- 降级成一句可编辑的话。用户一旦写"顺便把重点补上"，总结就从"材料说了什么"
-- 变成"模型以为材料说了什么"。剩下那个自由文本口子（`focus`）因此被限到 200 字、
-- 压平换行、且拼进 prompt 时明确标注"与硬性规则冲突时以硬性规则为准"。

create table if not exists public.summary_preferences (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  -- 详略档位（brief / standard / detailed）。加 CHECK：它是**代码分支**（决定条数上限），
  -- 不是一个自由标签 —— 与 `file_summaries.locale` 不加 CHECK 是相反的取舍，原因就在这里。
  detail text not null default 'standard' check (detail in ('brief', 'standard', 'detailed')),
  emoji boolean not null default true,
  -- 用户的一句"额外侧重"。上限 200 字：够写具体要求，不够塞一整段指令。
  focus text not null default '' check (char_length(focus) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.summary_preferences is
  'P1-1 用户级「一键总结」偏好（模板化，非任意 system prompt）。偏好键进 file_summaries.prefs_key 参与缓存失效。';
comment on column public.summary_preferences.focus is
  '用户的一句额外侧重（≤200 字，换行已压平）。只影响组织与详略，不得覆盖"只依据材料"等硬性规则。';

drop trigger if exists trg_summary_preferences_updated_at on public.summary_preferences;
create trigger trg_summary_preferences_updated_at
  before update on public.summary_preferences
  for each row execute function public.set_updated_at();

-- ---------- RLS（与 file_summaries 同一写法：一条 for all 收口） ----------

alter table public.summary_preferences enable row level security;

drop policy if exists summary_preferences_own on public.summary_preferences;
create policy summary_preferences_own on public.summary_preferences
  for all
  using (user_id = auth.uid())
  with check (user_id = auth.uid());
