/**
 * `file_summaries` 的读写（P0-3-19b）。
 *
 * ### 与 `lib/messages/summary/store.ts` 同一套纪律
 * 1. **调用方必须传会话 client**（不是 service role）：归属全靠 RLS
 *    （`file_summaries → course_files → courses.user_id`）。
 *    这里的 `courseFileId` 来自**客户端 URL**，用 service role 就是"能读别人的课件总结"
 *    —— 那是把越权写在明面上（Sync-Strategy §3 的同一纪律）。
 * 2. **不抛异常**：一律返回 `{ ..., error }`，由界面决定怎么画。
 * 3. **失败也落一行**（`status='failed'`）：那行的意义是"别再重试"。
 */

import type {
  FileSummaryPayload,
  KeyTerm,
  MapCall,
  MaterialType,
  SectionKind,
  SummaryCoverage,
} from './prompt'
import { MATERIAL_TYPES, SECTION_KINDS } from './prompt'
import type { SummaryLocale } from './locale'

import type { createClient } from '@/lib/supabase/server'

type ServerSupabase = Awaited<ReturnType<typeof createClient>>

/** 库里的一行总结（读取侧形状）。 */
export type StoredSummary = {
  status: 'ok' | 'failed'
  payload: FileSummaryPayload
  sourceChars: number
  sourceTruncated: boolean
  pageCount: number | null
  extractMethod: string | null
  /** 生成时那份文件在 Canvas 的 `modified_at` —— 与当前值不同 = 老师换过文件 = 重算。 */
  sourceModifiedAt: string | null
  model: string | null
  errorMessage: string | null
  /**
   * 生成这份总结的 prompt 版本。
   *
   * 🔴 **旧缓存不能被误当新格式**：v1 的行是 `{overview,points,formulas}`，
   * 渲染 v2 会整页空白（不是报错，是"看起来这份材料没内容"）—— 那比报错坏得多。
   * 所以版本不同一律重算，不复用。
   */
  promptVersion: string | null
  /** 生成时用的偏好键（`preferencesKey()`）。偏好一改，缓存即失效。 */
  prefsKey: string | null
  /** 覆盖事实（块数 / 覆盖到哪 / 放弃了什么）。界面据此如实说明。 */
  coverage: SummaryCoverage | null
  createdAt: string
}

type Row = {
  status: string
  summary: unknown
  source_chars: number
  source_truncated: boolean
  page_count: number | null
  extract_method: string | null
  source_modified_at: string | null
  model: string | null
  error_message: string | null
  prompt_version: string | null
  prefs_key: string | null
  coverage: unknown
  created_at: string
}

/** 读一份文件的总结缓存。 */
export async function loadSummary(
  supabase: ServerSupabase,
  courseFileId: string,
  locale: SummaryLocale,
): Promise<{ summary: StoredSummary | null; error: string | null }> {
  const { data, error } = await supabase
    .from('file_summaries')
    .select(
      'status, summary, source_chars, source_truncated, page_count, extract_method, source_modified_at, model, error_message, prompt_version, prefs_key, coverage, created_at',
    )
    .eq('course_file_id', courseFileId)
    .eq('locale', locale)
    .maybeSingle()

  if (error) return { summary: null, error: error.message }

  const row = data as Row | null
  if (!row) return { summary: null, error: null }

  return { summary: toStoredSummary(row), error: null }
}

/** 写一行总结（成功或失败都写）。 */
export async function saveSummary(params: {
  supabase: ServerSupabase
  courseFileId: string
  locale: SummaryLocale
  status: 'ok' | 'failed'
  payload: FileSummaryPayload
  sourceChars: number
  sourceTruncated: boolean
  pageCount: number | null
  extractMethod: string | null
  sourceModifiedAt: string | null
  model: string | null
  errorMessage: string | null
  promptVersion: string
  prefsKey: string
  coverage: SummaryCoverage | null
}): Promise<{ error: string | null }> {
  const { supabase, ...fields } = params

  const { error } = await supabase.from('file_summaries').upsert(
    {
      course_file_id: fields.courseFileId,
      locale: fields.locale,
      status: fields.status,
      summary: fields.payload,
      source_chars: fields.sourceChars,
      source_truncated: fields.sourceTruncated,
      page_count: fields.pageCount,
      extract_method: fields.extractMethod,
      source_modified_at: fields.sourceModifiedAt,
      model: fields.model,
      error_message: fields.errorMessage,
      prompt_version: fields.promptVersion,
      prefs_key: fields.prefsKey,
      coverage: fields.coverage,
    },
    { onConflict: 'course_file_id,locale' },
  )

  if (error) return { error: error.message }
  return { error: null }
}

/**
 * 把行读成视图形状。
 *
 * `summary` 是 jsonb，理论上是 `validateSummaryOutput()` 写进去的干净结构；
 * 但**读的时候不能假设**：手改过的行、旧版本写的行都可能缺字段。
 * 缺就降级成空值 —— 一份"要点为空"的总结总好过一个把 `undefined` 渲染进
 * `points.map()` 的整页崩溃。
 */
function toStoredSummary(row: Row): StoredSummary {
  return {
    status: row.status === 'failed' ? 'failed' : 'ok',
    payload: readPayload(row.summary),
    sourceChars: row.source_chars ?? 0,
    sourceTruncated: row.source_truncated === true,
    pageCount: row.page_count ?? null,
    extractMethod: row.extract_method ?? null,
    sourceModifiedAt: row.source_modified_at ?? null,
    model: row.model ?? null,
    errorMessage: row.error_message ?? null,
    promptVersion: row.prompt_version ?? null,
    prefsKey: row.prefs_key ?? null,
    coverage: readCoverage(row.coverage),
    createdAt: row.created_at,
  }
}

/**
 * 把 jsonb 读成 v2 载荷。
 *
 * `summary` 是 jsonb，理论上是 `validateSummaryOutput()` 写进去的干净结构；
 * 但**读的时候不能假设**：手改过的行、旧版本写的行都可能缺字段
 * （v1 的行是 `{overview, points, formulas}`）。
 * 缺就降级成空值 —— 一份"要点为空"的总结总好过一个把 `undefined` 渲染进
 * `sections.map()` 的整页崩溃。
 */
function readPayload(raw: unknown): FileSummaryPayload {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return emptyPayload()
  }
  const record = raw as Record<string, unknown>

  const materialType = MATERIAL_TYPES.includes(record.materialType as MaterialType)
    ? (record.materialType as MaterialType)
    : 'other'

  const sections: FileSummaryPayload['sections'] = []
  const rawSections = Array.isArray(record.sections) ? record.sections : []
  for (const entry of rawSections) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    const heading = typeof item.heading === 'string' ? item.heading : ''
    if (heading === '') continue
    sections.push({
      heading,
      kind: SECTION_KINDS.includes(item.kind as SectionKind) ? (item.kind as SectionKind) : 'notes',
      items: readStringList(item.items),
      table: readTable(item.table),
      sourceLocators: readStringList(item.sourceLocators),
    })
  }

  const keyTerms: KeyTerm[] = []
  const rawTerms = Array.isArray(record.keyTerms) ? record.keyTerms : []
  for (const entry of rawTerms) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    const term = typeof item.term === 'string' ? item.term : ''
    if (term === '') continue
    keyTerms.push({ term, gloss: typeof item.gloss === 'string' ? item.gloss : '' })
  }

  return {
    overview: typeof record.overview === 'string' ? record.overview : '',
    materialType,
    highlights: readStringList(record.highlights),
    sections,
    keyTerms,
    formulas: readStringList(record.formulas),
    cautions: readStringList(record.cautions),
  }
}

function emptyPayload(): FileSummaryPayload {
  return { overview: '', materialType: 'other', highlights: [], sections: [], keyTerms: [], formulas: [], cautions: [] }
}

/** 覆盖事实也是 jsonb —— 缺字段时返回 null（界面据此"不显示覆盖面板"而不是显示错的）。 */
function readCoverage(raw: unknown): SummaryCoverage | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (typeof record.chunkCount !== 'number') return null

  return {
    mode: record.mode === 'chunked' ? 'chunked' : 'single',
    chunkCount: record.chunkCount,
    coveredTokens: typeof record.coveredTokens === 'number' ? record.coveredTokens : 0,
    totalTokens: typeof record.totalTokens === 'number' ? record.totalTokens : 0,
    droppedBlocks: typeof record.droppedBlocks === 'number' ? record.droppedBlocks : 0,
    // 缺这两个字段 = 老行（或手改过的行）：宁可不点名缺口，也不凭 `droppedBlocks`
    // 现编一句"后面还有 N 段" —— 缺口可能在中间，编出来就是假的。
    missingLabels: readStringList(record.missingLabels),
    locators: readStringList(record.locators),
    // 逐段调用记录缺失 = 老行（或手改过的行）。**不**拿 `locators` 现编一份 ——
    // 那会让界面把"全部标签合并版"当成每一次逐段调用实际收到的指令展示。
    mapCalls: readMapCalls(record.mapCalls),
    firstLocator: typeof record.firstLocator === 'string' ? record.firstLocator : null,
    lastLocator: typeof record.lastLocator === 'string' ? record.lastLocator : null,
    locatorKind:
      record.locatorKind === 'page' || record.locatorKind === 'slide' || record.locatorKind === 'block'
        ? record.locatorKind
        : null,
  }
}

/**
 * 把 jsonb 读成"逐段调用"记录。
 *
 * 🔴 编号（`index` / `total`）**不猜**：字段不对就整条丢掉，绝不拿"在数组里的位置"
 * 顶替 —— 那正是"第 3/4 部分被显示成第 2/3 部分"的来源（复审第三轮）。
 * 少展示一次调用的指令，好过展示一条编号错的版本。
 */
function readMapCalls(raw: unknown): MapCall[] {
  if (!Array.isArray(raw)) return []
  const out: MapCall[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    if (typeof item.index !== 'number' || !Number.isInteger(item.index) || item.index < 0) continue
    if (typeof item.total !== 'number' || !Number.isInteger(item.total) || item.total <= 0) continue
    out.push({
      index: item.index,
      total: item.total,
      locators: readStringList(item.locators),
    })
  }
  return out
}

function readTable(raw: unknown): FileSummaryPayload['sections'][number]['table'] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (!Array.isArray(record.columns) || !Array.isArray(record.rows)) return null

  const columns = record.columns.filter((item): item is string => typeof item === 'string')
  if (columns.length === 0) return null

  const rows: string[][] = []
  for (const entry of record.rows) {
    if (!Array.isArray(entry)) continue
    const cells = entry.filter((item): item is string => typeof item === 'string')
    while (cells.length < columns.length) cells.push('')
    rows.push(cells.slice(0, columns.length))
  }
  if (rows.length === 0) return null

  return { columns, rows }
}

function readStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is string => typeof item === 'string')
}
