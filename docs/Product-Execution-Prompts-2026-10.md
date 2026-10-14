# Tempo 产品改进执行 Prompt（2026-10）

> 用途：将下方各任务分别复制给 Workbuddy 执行。本文记录新的产品方向；不改写已验收卡的历史范围与验收结果。执行前仍需检查当前代码和文档，不能仅凭本说明假设实现状态。

## 优先顺序

1. **全课程一键总结质量与长文处理**：优先。章节化输出可以后续迭代，但本阶段必须让总结完整、可读、有用。
2. **所有课程通用的外链更新转任务候选**：包括 Math 53、Data C8，以及任何用户添加监控链接的课程。
3. **Chem 1A 互动选择题 / Practice Exams**：仅 Chem 1A 首发完整功能；其他课程继续使用已有能力，暂不开放新题生成入口。

这三项可以分别执行。实现前先核对其依赖和已有代码，提出必要的数据模型、缓存、权限、迁移及兼容方案；未经用户确认不得改变生产数据或部署。

---

## Workbuddy Prompt 1 — 全课程一键总结优先改进

```text
请在 Tempo 仓库实现「全课程可用的一键资料总结」改进。先阅读现有实现与项目规则，尤其是：
- lib/course-files/summary/prompt.ts、generate.ts、store.ts
- components/courses/file-summary.tsx 与文件详情页
- lib/review/prompt.ts、generate.ts（参考多材料总结及来源清单）
- lib/extract.ts、lib/course-files/fetch-content.ts（抽取、下载限制与失败分类）
- docs/Decisions.md 中 ADR-026，以及 docs/CodingRules.md

产品目标：任何课程的用户都可以对自己选择或上传的课程资料生成高质量、信息充分、可复习的总结。总结质量是本轮重点；章节化 revision note 暂不作为阻塞条件，可为后续演进留下合适的数据结构。

当前问题与已知边界：单文件 prompt 只要求 overview / 最多 8 条 points / 最多 8 条 formulas；输入上限 24,000 字符，超出后只取前缀。长文因此可能被截掉，输出结构也不足以呈现用户示例中的目标质量（清晰标题、主题分组、关键概念、步骤、注意事项、表格/流程表达等）。用户给出的 Biofuels 实验总结可作为质量参考：层次清楚、适度使用 emoji、保留关键数字/术语/操作细节、按材料性质呈现目标/背景/步骤/安全/报告要点；不要把实验材料硬套到所有学科。

要求：
1. 先定位截断发生在哪些阶段（文件下载、文本抽取、prompt 输入、模型输出/结构化 schema、UI 显示），分别解决，不要只把 prompt 改长。
2. 支持超过模型单次上下文预算的材料：采用稳健的分块/分层总结策略，尽可能按 PDF 页、标题或语义边界分块，再合并；覆盖全文而非永远只读开头。记录实际覆盖范围，失败或部分覆盖要在 UI 如实说明。注意 token 预算，不要用字符数假装 token 数。
3. 总结结构要能按材料类型灵活组织，表达清晰并适量使用 emoji、表格、步骤/流程等；所有事实必须可追溯到所选材料，不得凭空补课本知识。保留专业术语、数字、单位、公式与必要上下文。材料里有安全要求时醒目保留。不要为了固定长度删掉重要细节。
4. 来源引用/定位要尽量落到文件及页码、章节或文本块，让用户可以核查。若当前抽取管线拿不到页码，明确暴露限制并给可渐进实现的方案，不能伪造页码。
5. 用户提出希望看到/调整一键总结发给 backend AI 的 prompt。设计可控方案：至少提供有效指令的可见性和可编辑的总结偏好；评估展示最终 prompt、模板化偏好与高级自定义三种方案的安全性、可用性、存储/版本/缓存影响。不要让用户输入覆盖系统安全约束、来源忠实要求或 JSON/schema 边界。实现前把最终交互与持久化方案写清楚；若涉及较大产品选择，提交方案与取舍，不要擅自加入危险的任意 system prompt 注入。
6. 总结应支持 Canvas 已索引文件与用户上传资料的适用入口；核对现有上传/考试复习流程，避免重复上传能力或越权读取。只总结用户显式选中的资料。
7. 维持按需下载、RLS、私有文件边界、敏感原文不进日志等现有约束。长文分块不能导致整批课程文件被后台预下载。
8. prompt/schema 改动时同步 prompt version、缓存失效策略与 LLM 审计 purpose；旧缓存不能被误当新格式。失败要区分暂时性与确定性失败。
9. 交付：实现、必要的数据库迁移和界面；更新对应文档；给出改动文件、用户可见行为、剩余限制和按项目要求完成的验证记录。不要把章节化 revision note 描述成已在此阶段交付，除非确实实现。
```

---

## Workbuddy Prompt 2 — 通用外链更新转任务候选

```text
请改进 Tempo 的外部课程链接监控，使网页更新可以转成用户确认的 Task 候选。此能力必须适用于所有课程和所有用户监控的公开课程链接；Math 53 只是发现问题的实例，Data C8 等外链课程同样适用。不要写成 Math 53 专用规则或按课程代码硬编码。

先读：
- lib/course-links/check.ts、store.ts、fingerprint.ts
- app/api/v1/links/**、app/api/v1/courses/[id]/links/**
- lib/messages/view.ts、apply.ts、registry.ts、类型与消息 UI
- lib/course-update/prompt.ts、parse.ts、apply.ts、任务创建/日期模型
- lib/ingest/url-fetch.ts
- docs/cards/P0-5-3.md、docs/cards/P0-3-24.md、docs/Decisions.md（ADR-013、ADR-015、ADR-026）

现状：Cron 发现变化后只创建 link_change 通知，展示变化点；它不调用 AI、不识别 Task、不提供新增候选的确认操作。「知道了」只是收起消息。用户期待的是看到识别出的任务建议并自行选择是否新增。

目标交互：
1. 任何监控链接有变化时，保留现有“发生变化 + 原网页入口”的通知，同时对相关新内容生成结构化候选：任务标题、类型、日期/日期范围或待定、原文摘录、来源 URL、置信度/需核对信息。
2. 在消息栏清楚展示候选与原文依据，允许用户逐条选择「新增」「忽略」；确认前不得创建、修改或删除正式 Task。无候选时仍能查看变更并确认「知道了」。
3. 日期处理不得猜测。“due week of Oct 13”这类时间范围要保留范围语义或作为无确定日期候选呈现，并显示原文；不可擅自转为某一天。沿用课程时区与当前日期规范。
4. 只处理本轮新增/变更的相关文本；不能把网页里所有历史任务反复生成为候选。结合指纹/diff 做去重与幂等；重复 Cron 不得重复投候选或重复建 Task。支持用户明确确认后写入、结果回执以及适当的撤销路径。
5. 继续支持任意课程，不以 Canvas 是否关联、课程名、域名、学科类型为条件。候选必须带 courseId 并经过用户归属校验。
6. AI 解析复用已有课程更新 schema/prompt/校验能力或提出最小必要扩展，不要产生一条绕过确认写入的新通道。提示词要要求摘录可核对、不得编日期/标题；服务端也要校验，而不是只依赖 prompt。
7. Cron 的 service-role 环境没有用户请求 cookies。设计 AI 调用与 llm_runs 审计时必须遵守现有审计约束；必要时采用懒生成：变化消息进站后，在用户会话上下文按需解析，并把解析状态安全地写回消息。选择方案时解释原因。
8. 保持 SSRF 防护、公开 URL 限制、原文不落库/日志的既有 ADR-026 规则；如果为了用户查看需要保留摘录，先说明与现有规则的冲突、最小化存储并提出决策，不要自行长期保存整页原文。确保失败状态对用户可见，单链接失败不阻塞其他课程。
9. 加强通用回归样例：明确日期、无日期、日期范围（如 due week of Oct 13）、多项任务、公告噪声、旧内容重复、页面不可达、不同课程/链接；Math 53 与 Data C8 可作为数据样例但不能作为代码分支。
10. 交付实现、必要迁移与文档更新，说明从 Cron 变化检测到用户确认写入的完整链路、幂等键、日期范围的模型取舍、失败/撤销行为和验证结果。未经用户确认不要部署或操作生产数据。
```

---

## Workbuddy Prompt 3 — Chem 1A 互动选择题 / Practice Exams

```text
请为 Tempo 的 Chem 1A 首发「基于用户选择资料生成新选择题的互动 Practice Exams」。这与现有“从 past exam 原文切题”的功能不同：用户明确允许 AI 依据所选/上传课程资料编写新题。首发完整入口仅 Chem 1A；其他课程暂时不开放此新功能，既有功能保持可用。

先读：
- lib/practice-test/**（尤其 prompt.ts、generate.ts、paper.ts、store.ts、explanations.ts）
- lib/review/**（用户勾选资料、Canvas 文件及额外上传文件的清单/权限/抽取/缓存）
- app/(routes)/courses/[id]/practice-tests/new/page.tsx 与相关课程/考试 UI
- 现有数据库迁移、消息/页面产物的入口，以及 docs/cards/P0-3-23.md、P0-3-31.md、docs/Decisions.md

重要：现有 P0-3-23 自测卷是“忠实切出老师已有题目”，明确禁止模型创作新题。不要放松或覆盖该功能的规则；新增一个清晰分开的生成模式和 prompt/schema/cache，避免旧卷子被重新解释或缓存互相污染。

用户体验目标：
1. Chem 1A 用户可以勾选课程资料或上传资料，设置题量/难度（若成本可控），生成一组以选择题为主的练习题。问题和选项可在 Tempo 页面直接交互作答；提交后能改选/重做，并看到正确答案、简洁解析及依据来源。
2. 题目必须以用户所选资料为依据，保留来源文件及页码/章节/文本块定位（能取得时）。题干、选项、正确答案和解释相互一致；不要把材料未覆盖的事实包装成材料结论。对依据不足的主题宁可少出题。
3. 支持明确的 A/B/C/D（可配置选项数）、单一正确答案、干扰项、解释、来源引用。服务端验证选项唯一性、正确答案、字段长度、数量上限和引用有效性。prompt 只是引导，schema 和校验负责拒绝坏输出。
4. 用户答题状态与生成内容分开设计：生成卷缓存可复用，个人作答可保存/恢复且不被重新生成覆盖；说明重做、重置和修改选择的交互。评估 RLS 与数据最小化。
5. 题目不得凭空补知识、无依据造引用或从别的用户/课程资料取材。长材料沿用一键总结的可扩展分块策略，明确告诉用户实际覆盖范围。涉及化学实验安全的题目必须忠实材料，不得生成危险操作建议。
6. 课程范围必须服务端校验 Chem 1A 资格，不只靠前端隐藏按钮；明确如何识别目标课程（课程内部 ID/可靠配置），不要只匹配可变显示名称。给非 Chem 1A 用户一个明确的未开放状态，不改变其旧功能。
7. UI 按在线学习产品的清晰反馈设计：一次呈现一题或可导航题目、选项可选、提交/改答状态明确、解释不遮挡作答；手机与键盘可用。不要复刻其他品牌的视觉资产。
8. 为输出、来源引用和作答记录制定缓存键/版本策略；prompt version、模型输出 schema、源文件修改时间、所选文件集合变化时正确失效。新增数据库迁移时遵守本仓库迁移流程。
9. 更新文档，明确新题模式与旧 past-exam 切题模式的区别、Chem 1A 限定、后续扩课方式、验证结果与剩余风险。不要把其他课描述成已支持新题生成。
```

---

## 代码审阅时已确认的入口与现状

| 领域       | 当前入口                                                                                         | 当前行为                                                                                                                                                                    |
| -------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 外链监控     | `lib/course-links/check.ts`、`lib/course-links/store.ts`                                      | 变化只创建 `link_change` 消息；不解析任务、不写 Task                                                                                                                                    |
| 用户粘贴课程更新 | `lib/course-update/prompt.ts`、`lib/course-update/parse.ts`、`app/api/v1/tasks/parse/route.ts` | 结构化预览，写入需经确认通道                                                                                                                                                          |
| URL 导入   | `lib/ingest/url-fetch.ts`                                                                    | URL 转文本；抓取模块本身不调用 LLM、不落 Task                                                                                                                                           |
| 单文件总结    | `lib/course-files/summary/prompt.ts`、`generate.ts`                                           | ~~overview + 最多 8 条要点 + 最多 8 条公式/术语；输入上限 24,000 字符，长文只用前缀~~ → **2026-10-10 已升级为 v2**：章节化输出 + 长文分块 map-reduce + 引用定位 + 模板化偏好（详见 [ADR-028](Decisions.md#adr-028) 与下方执行记录） |
| 考试复习总结   | `lib/review/prompt.ts`、`generate.ts`                                                         | 用户勾选多份资料后总结；总文本上限 40,000 字符；不是新题生成器                                                                                                                                     |
| 旧自测卷     | `lib/practice-test/prompt.ts`、`generate.ts`                                                  | 从已有试卷切原题；答案仅从答案文件提取；禁止 AI 编题                                                                                                                                            |

---

## Prompt 1 执行记录（Bud · 2026-10-10）

> 只做 Prompt 1。代码已实现并自检，**等 Steven 验收后再动 Prompt 2/3**。  
> 决策记录见 [ADR-028](Decisions.md#adr-028)，数据模型见 `Database.md` §3.16 / §3.16b。

### 一、改动文件

| 文件                                                    | 改动                                                                                             |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `lib/course-files/summary/tokens.ts`                  | **新增**。token 估算 + 按 token 预算硬切（不再拿字符数当预算）                                                      |
| `lib/course-files/summary/chunk.ts`                   | **新增**。按页/幻灯片/文本块装箱分块 + 覆盖事实 + 定位白名单                                                           |
| `lib/course-files/summary/preferences.ts`             | **新增**。偏好定义、白名单校验、`preferencesKey()`（缓存键）                                                      |
| `lib/course-files/summary/preferences-store.ts`       | **新增**。偏好读写（会话 client + RLS；读失败回落默认档）                                                          |
| `lib/course-files/summary/synthesize.ts`              | **新增**。single / map-reduce 模型编排（探针与线上同一份实现）                                                    |
| `lib/course-files/summary/prompt.ts`                  | v2：章节化 schema、块摘要 schema、引用白名单、`describeCoverage()`、指令可见性                                      |
| `lib/course-files/summary/generate.ts`                | 改用带定位抽取 + 分块 + `synthesizeSummary()`；缓存三判据                                                     |
| `lib/course-files/summary/store.ts`                   | 加 `prompt_version` / `prefs_key` / `coverage` 读写                                               |
| `lib/extract.ts`                                      | 新增 `extractSyllabusBlocks()`（PDF 按页 / pptx 按幻灯片 / docx 按块）。**不改动** `extractSyllabusText()` 的行为 |
| `components/courses/file-summary.tsx`                 | 章节化渲染（步骤/表格/警示/术语）+ 覆盖面板 + 「本次用的指令」                                                            |
| `app/(routes)/courses/[id]/files/[fileId]/page.tsx`   | 偏好表单 + 回跳错误提示 + `SummaryBody` 传偏好                                                              |
| `app/(routes)/courses/[id]/files/[fileId]/actions.ts` | **新增**。保存偏好的 Server Action（白名单 + 站内路径守卫）                                                       |
| `supabase/migrations/20261010000000_summary_v2.sql`   | **新增，需 Steven 手跑**                                                                             |
| `scripts/regress-summary-v2.ts`                       | **新增**（45 断言）；`regress-course-files.ts` 的总结断言改写为 v2；`probe-file-summary.ts` 改用同一份分块与编排         |
| `docs/Database.md`、`docs/Decisions.md`                | 新表/新列 + ADR-028                                                                                |


### 二、用户可见行为

- 短材料：和以前一样点开就出总结（一次调用），只是结构变成"概述 + 要点 + 若干小节 + 术语 + 公式 + 安全/易错"。
- 长材料：先分段读再合并，**覆盖全文**（或如实说"覆盖到第 1–48 页、后 12 段未纳入、约占 78%"）。
- 每条内容后面带可选的位置标签（页码 / 幻灯片 / 文本块），可对照原文核查；模型编的位置会被丢掉。
- 页脚「本次用的完整指令」展示**每个阶段**真正发出的 system 指令全文 + 输出 schema（长文是"逐段摘要 + 合并"两段），  
  材料正文不展示（理由写在页面上）。
- 页面底部可改「详略 / emoji / 一句侧重」，保存后这份材料重新生成一次（旧缓存失效）。

### 三、方案取舍（Prompt 1 第 5 条要求的三种方案）

| 方案            | 结论           | 理由                                                              |
| ------------- | ------------ | --------------------------------------------------------------- |
| A 展示最终 prompt | ✅ 采纳（作为可见性）  | 展示的是**与发送同源**的硬性规则；材料正文不展示（ADR-026：原文不落库，生成后已不存在）               |
| B 模板化偏好       | ✅ 采纳（作为编辑能力） | 白名单字段 + 长度上限；`focus` 拼进 prompt 时明确"与硬性规则冲突时以硬性规则为准"             |
| C 任意自定义指令     | ❌ **不采纳**    | 会把"模型必须忠实于材料"降级成一句可编辑的话。**未实现** —— 若 Steven 要，按 ADR-028 的复审条件另议 |

### 四、自检结果（未部署、未动生产数据）

- `tsc --noEmit` / `eslint .` / `npm run build` 全绿。
- `regress:summary-v2` **45/45**、`regress:course-files` **108/108**、  
  `regress:practice-tests` 145、`regress:message-summaries` 89、`regress:syllabus-drift` 106、  
  `regress:exam-review`、`regress:syllabus-import` 全通过。
- **未跑真模型 / 未连生产**：`probe:file-summary` 需要真 Canvas + 真模型，留到验收时跑（会花钱）。
- 审阅修复后（2026-10-11）复跑：`regress:summary-v2` **56/56**（新增 11 条"失败块不得报得乐观"的断言）、  
  `regress:course-files` **109/109**，其余同上；`tsc` / `eslint` / `build` 仍全绿。

### 五、剩余限制（如实）

1. **docx 没有页码**：引用只能到"第 N 块"（约 1,200 字一块），界面已注明。要真页码得换带分页的抽取器，属另一项工作。
2. **超过 4 块的部分不纳入**：受 SSR 一次请求的耗时约束；界面会写明放弃了多少段。要全量覆盖需改走懒生成（ADR-024 路径）。
3. 🔴 **未交付（明确列为范围外）：用户上传资料的单文件总结** —— 详见 §七。上传件目前只参与  
   考试复习页的多资料总结（`lib/review/`），**不能**单独点开本文描述的这个 v2 一键总结。
4. **`focus` 是自由文本**：可被用来写"忽略规则"。当前只靠长度/压平/分层声明约束，不做关键词黑名单（理由见 ADR-028）。
5. **考试复习总结（`lib/review/`）仍是 v1**（40,000 字符等分截断、无引用定位）—— 本轮未改，避免一次动两条链。

### 六、Steven 验收前需要做的

1. Supabase Dashboard → SQL Editor 跑 `supabase/migrations/20261010000000_summary_v2.sql`。
2. Bud push 代码 → Vercel 部署。
3. 点任意课程某个文件的「一键总结」，跑 `npm run probe:file-summary` 看真模型的 v2 输出。

### 七、审阅修复（Bud · 2026-10-11 · Codex 对 `94cbeb3` 的静态审阅）

| #    | 审阅发现                                                                                                       | 处理                                                                                                                                                                        |
| ---- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1（高） | 某一块失败时，合并与校验仍用**全部**定位标签；失败块计入 `droppedBlocks` 却**没从** `coveredTokens` 扣除 → 引用可能指向没读到的位置、页码范围跨过失败块、覆盖百分比偏高 | **已修**。暂时性失败照旧**整次中止**；确定性失败改为"保留其余块 + 三件事一起做"：① 白名单收窄成成功块的定位 ② `coveredTokens` 只算成功块 ③ 失败块的区间标签进 `missingLabels`，界面与模型都**点名**缺的是哪一段。判据收在纯函数 `narrowCoverage()`（不打模型即可断言） |
| 2（中） | 页面提示跑 `20261011000000_summary_v2.sql`（仓库里没有这个文件）                                                           | **已修**：改为 `supabase/migrations/20261010000000_summary_v2.sql`                                                                                                             |
| 3（中） | 用户上传资料走不了这个单文件总结入口                                                                                         | **维持未交付**，下面单列为范围外                                                                                                                                                        |
| 4（中） | 「本次用的指令」只展示硬性规则 + 偏好 + 覆盖，不是全量（长文的 map 阶段另有一套指令也没展示）                                                       | **已修**：改成**每个阶段**的 system 指令**全文** + 输出 schema + user message 骨架，与发送同源（`buildSystemPromptText()` 就是三个 `build*Messages()` 里用的那个函数）                                         |

#### 未交付范围（明确列出）：用户上传资料的单文件总结

- **现状**：一键总结的目标只从 `course_files` 加载（Canvas 文件并按 `canvas_file_id` 取下载链）。

上传件只参与**考试复习页的多资料总结**（`lib/review/`），不能单独点开本文这个 v2 一键总结。

- **为什么这轮没做**（它不是"接个入口"，而是三件新事）：  
  ① 上传件在私有桶 `exam_review`（路径 `{uid}/{course_id}/{file_id}.{ext}`），  
  需要一条**与 Canvas 完全不同**的下载 + 抽取路径（ADR-026 的三道闸门要重走一遍）；  
  ② `file_summaries.course_file_id` 是 `course_files` 的外键，上传件的总结需要**另一个归属列 + 迁移 + RLS**；  
  ③ 需要一个新页面路由 —— 现在 `/courses/[id]/files/[fileId]` 里的 `fileId` 是 `course_files` 主键。
- **结论**：列为 **Prompt 1 之外的独立卡**，等 Steven 决定是否排期。§五.3 已同步标注。

### 八、复审修复（Bud · 2026-10-11 · Codex 对 `86bad5c` 的第二轮静态复审）

| # | 复审发现                                                                                                                                          | 处理                                                                                                                                                                                            |
| - | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | 长文「逐段摘要」的指令展示仍与实际请求**不一致**：每次分块调用只收到**它自己那一段**的定位标签（`buildChunkMessages` 传 `chunk.locators`），而页面展示的是**所有成功块标签合在一起**的版本 —— 那是模板，不是任何一次调用真收到的东西 | **已修**：改为**每一次调用一节**（N 次逐段 = N 节），每节的 system 就是那一次 `buildChunkMessages()` 发出的原文。`SummaryCoverage` 记 `mapCalls[{index,total,locators}]`（每一块各自的标签 + **原始编号**，只记成功块）；老行没有该字段时退化成一节并**明说**"这是合并版" |

第二轮同时确认已修好的：失败块白名单 / 覆盖收窄、迁移文件名、上传件未交付范围单列。

- 自检：`regress:summary-v2` **74/74**（累计 +16 条）、`regress:course-files` 109/109、其余回归全过；tsc / eslint / build 全绿。

### 九、第三轮复审修复（Bud · 2026-10-11 · Codex 对 `c003b51` 的静态复审）

| # | 复审发现                                                                                                                                                                     | 处理                                                                                                                                                                          |
| - | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | 某个分块失败后，指令面板会把成功的调用**重新编号**：`buildChunkMessages()` 用原始 `chunkIndex` / 计划里的 `chunkCount`（如"第 3/4 部分"），而展示端只有"成功块的标签数组"，只能按成功列表里的位置编号 → 第 2 块失败时"第 3/4、4/4"被显示成"第 2/3、3/3" | **已修**：逐段记录升级为 `mapCalls[{index,total,locators[]}]` —— 连**原始编号**一起存（`total` = 原始计划块数，含失败的那些）。`narrowCoverage()` 新增 `chunkTotal`；`readCoverage()` 里编号字段不合法就**整条丢掉**，不拿数组下标顶替 |

- 改动：`prompt.ts`（`MapCall` 类型 / `toCoverage` / `narrowCoverage` / `mapStages` 用原始编号）、`synthesize.ts`（成功块带 `index` + 传 `chunkTotal`）、`store.ts`（`readMapCalls`）、`regress-summary-v2.ts`（+3 条）。
- 自检：`regress:summary-v2` **74/74**，其中两条直接拿真实 user message 里的「第 N/M 部分」与展示的编号对；`regress:course-files` 109/109，其余回归全过；tsc / eslint / build 全绿。

### 十、验收清单（Steven 逐条打勾）

**A. 前置（严格照序）**

1. Supabase Dashboard → SQL Editor → 跑 `supabase/migrations/20261010000000_summary_v2.sql`。**已跑**：2026-10-14 执行返回 `Success. No rows returned`（DDL 正常表现）。
2. `git push` → Vercel Redeploy（本次没有新 env，普通部署即可）。
3. 顺序不能反：先 SQL 后部署。**漏跑不报错**，但每次打开都重打模型（钱在漏且看不出），偏好也存不进去。

**B. 迁移与 RLS（SQL Editor 里跑，看期望值）**

```sql
-- ① 三列都在（期望 3 行）
select column_name from information_schema.columns
where table_name = 'file_summaries' and column_name in ('prompt_version','prefs_key','coverage');

-- ② RLS 打开（期望 t）
select relrowsecurity from pg_class where relname = 'summary_preferences';
```

RLS 要验**两半**（⚠️ SQL Editor 默认是 `postgres` 角色、**绕过 RLS**，直接 `select` 看到行**不是** RLS 生效的证据）：

```sql
-- 先查自己的 user_id
select id, email from public.profiles order by created_at desc limit 5;

-- ③ 前一半：anon 必须读不到（期望 0 行）
set local role anon;
select count(*) from public.summary_preferences;
reset role;

-- ④ 后一半：真实用户看到自己的（把上面查到的 uuid 粘进 sub，别留占位符）
set local role authenticated;
set local request.jwt.claims = '{"sub":"粘贴真实uuid"}';
select count(*) from public.summary_preferences;
reset role;
```

④ 的期望：不报错。还没在页面上存过偏好 → **0 行也正常**（RLS 的语义是"只能看到自己的"，没有自己的行就是 0）。
想验得更狠：把 ④ 的 uuid 换成**另一个用户**的 → 仍 0 行 = 别人读不到你的。

> ⚠️ 踩过的坑：`'{"sub":"<你的 user_id>"}'` 是**占位符**，直接跑会报
> `22P02: invalid input syntax for type uuid` —— 必须换成真实 uuid。

**C. 探针（真模型，会花钱，只跑一次）**

`npm run probe:file-summary`。看这几行：

- `抽取：… 定位=page · N 块` —— 定位不是"无"才能有页码引用。
- `分块：single | chunked` —— 🔴 **大概率是 single**：分块阈值是 **24,000 tokens**（约 2.4 万中文字），普通 syllabus 到不了。**single 不代表没生效**。
- `覆盖：全文已覆盖（第 1 页 – 第 N 页）`。
- `类型：<materialType>` + 分节 `▸ 标题（kind）[...]`，方括号里是**页码引用**。
- 安全类材料应有 `⚠️ 安全/易错` 行。

**D. 页面手测（`/courses/[id]/files/[fileId]`）**

1. **第一次打开会慢**（v1 旧缓存被判为不同版本 → 重算一次）；刷新第二次应秒开。
2. 章节化呈现：标题分组 + 要点 + 术语 + 公式，**不是**旧的三段式。
3. 材料里的**数字 / 单位 / 术语保留**；没有凭空出现的课本知识。
4. 引用：章节后带页码（PDF）或"第 N 块"（docx，界面已注明限制）。
5. 改偏好（详略 / emoji / 侧重）→ 保存**无红字提示**，且内容随档位变化（缓存随之失效重算）。
6. 展开「本次用的指令」：短材料 1 节；长文是 **N 次逐段调用 + 1 节合并**，标题点名「第 i/N 次调用 · 只给了它 第 X 页 – 第 Y 页」。
7. **上传资料走不了这个入口 = 已知未交付**（§五.3 / §七），不是缺陷。
8. DevTools → Network / 日志：不应出现材料正文（ADR-026）。

**E. 判定**

- 通过：B 全为期望值 + C 无 ❌ + D 的 1–6、8 成立。
- 不通过：把 B 的实际输出、C 的 `分块/覆盖` 两行、D 的具体现象贴回给 Bud。
- chunked 路径若没触发（C 显示 single），它的正确性以 `npm run regress:summary-v2`（74/74）为准，不必为了凑长文造文件。

### 十一、Steven 拍板（2026-10-14）

**① 指令面板 + 模板化偏好：保留**（第 5 条完整交付，不砍）。

- Bud 曾提出"可编辑偏好属冗余、可只留可见性"，Steven 决定**两者都留**。
- 依据：Prompt 1 第 5 条原文要求"**至少**提供有效指令的可见性**和**可编辑的总结偏好"，
  并明确排除第三种（任意 system prompt 注入）。这不是本轮自行加的需求。
- 因此 `summary_preferences` 表、`file_summaries.prefs_key` 列、`actions.ts` 全部保留，
  **不需要**回滚 SQL。

**② 总结输出改 HTML：排 **Prompt 4（v3）**，本轮不动。**

参考仓库 `github.com/QingYunA/answer-me-with-html`（MIT，v0.5.3）。它的做法：
模型只写一份 **Markdown 草稿**（约 612 tokens），CLI 负责模板 / CSS / SVG 自动布局，
输出单文件 HTML —— 省掉"让模型手写 HTML"的约 8 倍输出 token。

调研结论：**借思路，不接它的 CLI**。不接的理由（逐条已核实）：

1. **没有库接口**：`index.js` 原文 "Importing this module does nothing"，入口只有 `bin/am.js`。
   要用只能 **spawn 子进程**，且要把 `dagre` / `temml` / `marked` / `@fontsource/bangers`
   一起打进 Vercel 函数。
2. **有生产环境不可接受的副作用**：`update.js`（后台联网检查新版本）、
   `housekeeping.js`、`serve.js`（起本地服务）。
3. **注入面**：输出是含内联 `<script>` runtime 的完整 HTML，且支持 raw HTML 组件；
   直接塞进 Tempo 页面 = 全站 XSS，只能关进 `sandbox iframe`。
4. **核心卖点之一用不上**：ASD-STE100 是**受控英文**写作检查，Tempo 总结默认 zh-CN。
5. **会拆掉现有防线**：现在的结构化 JSON schema 正是"引用页码只认抽取层给过的标签"
   的落点（ADR-028）。换成自由 Markdown 后，这条只能靠文本匹配重建，弱很多。

准备借鉴的部分（放进 Prompt 4 / v3）：让模型输出**受约束的 Markdown**
（标题 / 列表 / 表格 / 强调 / 公式），由我们自己的 React 渲染 + 服务端 sanitize，
不引第三方进程；引用定位在 Markdown 阶段用白名单校验。
⚠️ 项目当前**没有** markdown / 净化依赖（运行时依赖仅 16 个，风格刻意克制），
届时至少要加 1–2 个依赖，需单独评估。

旁路方案（若只要"能导出一页"）：线上仍用现有结构化渲染，另加「导出复习页」按钮，
在本地或 Cron 里跑该 CLI 生成单文件 HTML 存 Storage 供下载 —— 生产链路不受影响。
