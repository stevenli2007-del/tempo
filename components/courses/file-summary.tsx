import type { SummaryOutcome } from '@/lib/course-files/summary/generate'
import { describeCoverage, describeEffectiveInstructions } from '@/lib/course-files/summary/prompt'
import type {
  FileSummaryPayload,
  SummaryCoverage,
  SummarySection,
} from '@/lib/course-files/summary/prompt'
import type { SummaryPreferences } from '@/lib/course-files/summary/preferences'

/**
 * 单文件「一键总结」v2 的渲染（P1-1）。
 *
 * ### 三种状态是**三种画面**，不是"有内容 / 没内容"
 * - `ready`：章节化总结 + 覆盖说明 + 本次指令
 * - `unsupported`：Tempo 读不了这个类型 —— **明确说是"我们不做"**，不许说得像"这份材料是空的"
 * - `failed`：真的失败了，把原因（人话）画出来，并给一条"再试一次"的路
 *
 * CodingRules 7：静默的空画面会被读成"这份材料没内容"。所以任何"没有要点"的情况
 * 都必须是**一句话解释**，不能是一片空白。
 *
 * ### 🔴 四条不能省的诚实标记（沿用 ADR-024 对公告要点的同一套纪律）
 * 1. 标题必须写「AI 总结」—— 这是模型说的，不是老师说的；
 * 2. 「原文 ↗」必须一直在（右上角，由页面负责）—— 别让用户把总结当成材料的全部；
 * 3. **覆盖不全必须量化说明**（到哪一页 / 少了多少段），不能只说"太长"；
 * 4. **定位精度不够时要明说**（docx 没有页码，只能到文本块）—— 不许让"第 3 段"看起来像页码。
 */

export function FileSummary({
  outcome,
  prefs,
}: {
  outcome: SummaryOutcome
  prefs: SummaryPreferences
}) {
  if (outcome.status === 'unsupported') {
    return (
      <Card>
        <Labelled />
        <p className="mt-3 text-sm text-ink-muted">{outcome.message}</p>
        <p className="mt-2 text-xs text-ink-faint">
          这不是错误 —— 只是这个类型不在 Tempo 的能力范围里。文件本身照常可以在 Canvas 上打开。
        </p>
      </Card>
    )
  }

  if (outcome.status === 'failed') {
    return (
      <Card>
        <Labelled />
        <p role="alert" className="mt-3 text-sm text-destructive">
          {outcome.message}
        </p>
        <p className="mt-2 text-xs text-ink-faint">
          刷新本页会重新尝试；如果是「材料读不出文字」这类结论，则会被记住、不再重复尝试。
          改总结偏好也会让这份材料重新生成一次。
        </p>
      </Card>
    )
  }

  const { payload, sourceChars, pageCount, coverage } = outcome.summary
  const { cached, notes } = outcome

  const truncated =
    coverage === null
      ? outcome.summary.sourceTruncated
      : coverage.missingLabels.length > 0 || coverage.droppedBlocks > 0

  return (
    <Card>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Labelled />
        <p className="text-xs text-ink-faint">
          {[
            pageCount === null ? null : `${pageCount} 页`,
            `${sourceChars.toLocaleString('zh-CN')} 字`,
            coverage === null ? null : coverage.mode === 'chunked' ? `分 ${coverage.chunkCount} 段读入` : null,
          ]
            .filter((item): item is string => item !== null)
            .join(' · ')}
          {cached ? ' · 已缓存' : ''}
        </p>
      </div>

      {payload.overview !== '' && (
        <p className="mt-3 text-sm leading-relaxed text-foreground">{payload.overview}</p>
      )}

      {payload.highlights.length > 0 && (
        <ul className="mt-4 space-y-2">
          {payload.highlights.map((point, index) => (
            <li key={index} className="flex gap-2.5 text-sm leading-relaxed text-ink-muted">
              <span aria-hidden className="mt-2 size-1 shrink-0 rounded-full bg-ink-faint" />
              <span>{point}</span>
            </li>
          ))}
        </ul>
      )}

      {payload.sections.map((section, index) => (
        <Section key={index} section={section} />
      ))}

      {payload.cautions.length > 0 && (
        <div className="mt-5 rounded-md border border-amber/50 bg-amber/10 p-3">
          <h3 className="text-xs font-medium tracking-wide text-ink-muted">⚠️ 材料里的安全 / 易错要求</h3>
          <ul className="mt-2 space-y-1.5">
            {payload.cautions.map((caution, index) => (
              <li key={index} className="text-sm leading-relaxed text-foreground">
                {caution}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-ink-faint">
            照材料原文保留；做实验前仍以老师的现场要求与官方安全说明为准。
          </p>
        </div>
      )}

      {payload.keyTerms.length > 0 && (
        <div className="mt-5">
          <h3 className="text-xs font-medium tracking-wide text-ink-faint">术语 / 缩写</h3>
          <dl className="mt-2 space-y-1.5">
            {payload.keyTerms.map((term, index) => (
              <div key={index} className="flex flex-wrap gap-x-2 text-sm">
                <dt className="font-mono text-foreground">{term.term}</dt>
                <dd className="text-ink-muted">{term.gloss === '' ? '（材料里没给解释）' : term.gloss}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {payload.formulas.length > 0 && (
        <div className="mt-5">
          <h3 className="text-xs font-medium tracking-wide text-ink-faint">公式 / 常数</h3>
          <ul className="mt-2 flex flex-wrap gap-2">
            {payload.formulas.map((formula, index) => (
              <li
                key={index}
                className="rounded-md border border-border bg-muted/40 px-2 py-1 font-mono text-xs text-foreground"
              >
                {formula}
              </li>
            ))}
          </ul>
        </div>
      )}

      {isPayloadEmpty(payload) && (
        <p className="mt-3 text-sm text-ink-muted">
          模型没能从这份材料里读出可提炼的内容（不是失败，是这份材料确实没讲什么）。
        </p>
      )}

      {notes.length > 0 && (
        <ul className="mt-5 space-y-1">
          {notes.map((note, index) => (
            <li key={index} className="text-xs text-ink-faint">
              · {note}
            </li>
          ))}
        </ul>
      )}

      {coverage !== null && (
        <p
          className={
            truncated
              ? 'mt-5 rounded-md border border-amber/40 bg-amber/10 px-3 py-2 text-xs text-ink-muted'
              : 'mt-5 text-xs text-ink-faint'
          }
        >
          {describeCoverage(coverage)}
          {coverage.locatorKind === 'block' && '（这份材料没有页码，引用只能定位到文本块。）'}
          {coverage.locatorKind === 'slide' && '（引用定位到幻灯片编号。）'}
        </p>
      )}

      <Instructions prefs={prefs} coverage={coverage} />

      <p className="mt-5 text-xs text-ink-faint">
        由 AI 依据材料文字生成，可能遗漏或出错。要点以「原文 ↗」为准。
      </p>
    </Card>
  )
}

/** 一个小节。kind 决定排版：步骤用有序列表、注意事项要醒目、表格画成表。 */
function Section({ section }: { section: SummarySection }) {
  const locators =
    section.sourceLocators.length > 0 ? section.sourceLocators.join(' · ') : null

  return (
    <div className="mt-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">{section.heading}</h3>
        {locators !== null && (
          <p className="text-xs text-ink-faint" title="材料里的位置，可对照原文核查">
            {locators}
          </p>
        )}
      </div>

      {section.table !== null && <Table section={section} />}

      {section.items.length > 0 &&
        (section.kind === 'steps' ? (
          <ol className="mt-2 space-y-2">
            {section.items.map((item, index) => (
              <li key={index} className="flex gap-2.5 text-sm leading-relaxed text-ink-muted">
                <span aria-hidden className="shrink-0 font-mono text-xs text-ink-faint">
                  {index + 1}.
                </span>
                <span>{item}</span>
              </li>
            ))}
          </ol>
        ) : (
          <ul className="mt-2 space-y-2">
            {section.items.map((item, index) => (
              <li key={index} className="flex gap-2.5 text-sm leading-relaxed text-ink-muted">
                <span
                  aria-hidden
                  className={
                    section.kind === 'cautions'
                      ? 'mt-0.5 shrink-0 text-amber'
                      : 'mt-2 size-1 shrink-0 rounded-full bg-ink-faint'
                  }
                >
                  {section.kind === 'cautions' ? '⚠️' : ''}
                </span>
                <span>{item}</span>
              </li>
            ))}
          </ul>
        ))}
    </div>
  )
}

function Table({ section }: { section: SummarySection }) {
  if (section.table === null) return null
  const { columns, rows } = section.table

  return (
    <div className="mt-2 overflow-x-auto">
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr>
            {columns.map((column, index) => (
              <th key={index} className="border-b border-border px-2 py-1.5 font-medium text-ink-muted">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} className="border-b border-border px-2 py-1.5 text-foreground">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/**
 * 「本次用的指令」—— 用户要的"能看到发给 AI 的是什么"。
 *
 * 🔴 展示的是**全量**：每一次调用的 system 指令全文 + 输出 schema + user message 的骨架。
 * 与发送同源（都是 `buildSystemPromptText()` 出来的），不是另写一句"我们大概让它做了什么"。
 *
 * 🔴 逐段（map）阶段是**一次调用一节**：那几次调用的指令互不相同（各自只列自己那段
 * 的定位标签），合成一节就只能拿"全部标签合并版"冒充 —— 那不是任何一次调用收到的东西。
 * 材料正文不在这里（ADR-026：原文不落库、不进日志，生成结束后已不存在）。
 */
function Instructions({
  prefs,
  coverage,
}: {
  prefs: SummaryPreferences
  coverage: SummaryCoverage | null
}) {
  const info = describeEffectiveInstructions({
    prefs,
    coverage: coverage ?? emptyCoverage(),
  })

  return (
    <details className="mt-5 border-t border-border pt-3">
      <summary className="cursor-pointer text-xs text-ink-faint hover:text-foreground">
        本次用的完整指令（{info.version}
        {info.stages.length > 1 ? ` · ${info.stages.length} 次调用` : ' · 1 次调用'}）
      </summary>

      <p className="mt-2 text-xs text-ink-faint">
        补充偏好：详略 {info.preferences.detail} · emoji {info.preferences.emoji ? '开' : '关'}
        {info.preferences.focus === '' ? '' : ` · 额外侧重：${info.preferences.focus}`}
      </p>
      <p className="mt-1 text-xs text-ink-faint">覆盖：{info.coverage}</p>

      {info.stages.map((stage) => (
        <div key={stage.id} className="mt-4">
          <h3 className="text-xs font-medium text-ink-muted">{stage.label}</h3>

          {stage.note === undefined ? null : (
            <p className="mt-1 text-xs text-ink-faint">{stage.note}</p>
          )}

          <pre className="mt-1.5 max-h-96 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-3 text-[11px] leading-relaxed text-ink-muted">
            {stage.system}
          </pre>

          <details className="mt-2">
            <summary className="cursor-pointer text-xs text-ink-faint hover:text-foreground">
              这一阶段要求的输出结构（schema）
            </summary>
            <pre className="mt-1.5 max-h-80 overflow-auto rounded-md border border-border bg-muted/40 p-3 text-[11px] leading-relaxed text-ink-muted">
              {stage.schema}
            </pre>
          </details>

          <p className="mt-1.5 text-xs text-ink-faint">user message 另有：{stage.userNote}</p>
        </div>
      ))}

      <p className="mt-3 text-xs text-ink-faint">{info.note}</p>
    </details>
  )
}

function emptyCoverage(): SummaryCoverage {
  return {
    mode: 'single',
    chunkCount: 0,
    coveredTokens: 0,
    totalTokens: 0,
    droppedBlocks: 0,
    missingLabels: [],
    locators: [],
    chunkLocators: [],
    firstLocator: null,
    lastLocator: null,
    locatorKind: null,
  }
}

function isPayloadEmpty(payload: FileSummaryPayload): boolean {
  return (
    payload.overview === '' &&
    payload.highlights.length === 0 &&
    payload.sections.length === 0 &&
    payload.keyTerms.length === 0 &&
    payload.formulas.length === 0 &&
    payload.cautions.length === 0
  )
}

/** 统一的卡片外壳（三种状态同一张卡，切换时布局不跳）。 */
function Card({ children }: { children: React.ReactNode }) {
  return (
    <section
      className="rounded-xl border border-border bg-card p-5 shadow-sm"
      data-file-summary
    >
      {children}
    </section>
  )
}

/** 「AI 总结」标记 —— 必须一直在（见文件头第 1 条）。 */
function Labelled() {
  return (
    <h2 className="text-sm font-medium text-foreground">
      AI 总结
      <span className="ml-2 align-middle rounded-full border border-border px-1.5 py-0.5 text-[10px] font-normal text-ink-faint">
        机器生成
      </span>
    </h2>
  )
}
