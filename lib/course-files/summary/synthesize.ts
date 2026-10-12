/**
 * 一键总结 v2 的**模型编排**（P1-1）—— single / map-reduce 两条路。
 *
 * ### 为什么单独一个文件
 * 这条编排要被两个调用方用同一份实现：线上的 `generate.ts`（要落库）与
 * 在线探针 `scripts/probe-file-summary.ts`（只读、不写 `llm_runs`）。
 * 各写一份的后果一定是分叉 —— 探针验证过的行为不是线上跑的那个，
 * 而这类分叉在 tsc / eslint / build 里**全绿**（CodingRules §10.1 那类坑）。
 *
 * ### 两条路
 * - `single`：材料一次装得下 → 直接出最终总结（1 次调用，绝大多数材料走这条）。
 * - `chunked`：先逐块出摘要（map，`CHUNK_PURPOSE`），再把摘要合并（reduce，`PURPOSE`）。
 *
 * ### 🔴 失败二分法（生成侧，与落库侧是同一套）
 * - `permanent: true` = 模型稳定地给不出符合 schema 的结果 → 调用方落 `failed` 行；
 * - `permanent: false` = 429 / 超时 / 5xx → **不落行**，下次点开自然重试。
 *
 * ### 🔴 某一块失败怎么办：暂时性 → 整次中止；确定性 → 保留其余块，**把缺口写进覆盖**
 * - **暂时性**（429 / 超时 / 5xx）：整次中止、不落缓存。重试代价小且大概率成功，
 *   不该把一个"缺一段"的结果固化下来（3-31 复习总结踩过同一条）。
 * - **确定性**（这一块稳定 schema_mismatch / refused / 读出空）：再试也大概率一样，
 *   所以保留其余块的摘要继续合并 —— 但必须同时做三件事，缺一件就是在撒谎：
 *   ① 失败块的定位标签**不进**合并与校验的白名单（否则模型会引用一个我们自己都没读到的位置）；
 *   ② 失败块的 token 从 `coveredTokens` 里扣掉（否则百分比偏高）；
 *   ③ 失败块的区间标签进 `missingLabels`，界面与模型都**点名**缺的是哪一段
 *      （"后面还有 1 段未纳入"在缺口位于中间时是假的）。
 * - ④ 逐段调用的记录保留**原始编号**（第 N/**计划**总段数），不按"成功列表"重新
 *   编号 —— 重新编号就与那次调用 user message 里写的"第 3/4 部分"对不上。
 */

import { runStructured } from '@/lib/llm/run'

import type { ChunkPlan } from './chunk'
import { plannedLocators } from './chunk'
import type { SummaryPreferences } from './preferences'
import {
  SUMMARY_PROMPT_VERSION,
  buildChunkMessages,
  buildMergeMessages,
  buildSummaryMessages,
  chunkDigestSchema,
  coverageLineForModel,
  narrowCoverage,
  summarySchema,
  toCoverage,
  validateChunkDigest,
  validateSummaryOutput,
} from './prompt'
import type { ChunkDigest, FileSummaryPayload, SummaryCoverage } from './prompt'

/** 写进 `llm_runs.purpose`：最终合成（reduce / single）。 */
const PURPOSE = 'file_summary'
/**
 * 写进 `llm_runs.purpose`：长文分块的 map 阶段。
 *
 * **单独一个 purpose**：一次点开可能打 N 次它 + 1 次 `file_summary`，
 * 合在一起就没法按用途复盘成本（ADR-003 的复审要能分开看）。
 */
const CHUNK_PURPOSE = 'file_summary_chunk'

/** 块调用的并发上限。串行跑满 4 块会撞 Vercel 函数超时。 */
const CHUNK_CONCURRENCY = 3

/**
 * 最终总结的输出上限。
 *
 * v1 是 900 —— 那是"overview + 8 条要点"的量。v2 有章节、表格、术语与警示，
 * 900 会被硬截断成半个 JSON（落成 `schema_mismatch`，且看不出是长度问题）。
 */
const FINAL_MAX_OUTPUT_TOKENS = 4_000

/** 单块摘要的输出上限（它只是中间产物，不需要长）。 */
const CHUNK_MAX_OUTPUT_TOKENS = 1_500

/** `error_message` 上限（同 `llm_runs` 的纪律：精简、不含用户内容）。 */
const ERROR_MESSAGE_MAX = 200

export type SynthesizeInput = {
  userId: string
  meta: { fileName: string; folderPath: string; courseName: string }
  plan: ChunkPlan
  prefs: SummaryPreferences
  /** 独立脚本传 false（没有请求上下文，也不该往审计表里插噪音）。 */
  record?: boolean
}

export type SynthesizeResult =
  | {
      ok: true
      payload: FileSummaryPayload
      model: string
      coverage: SummaryCoverage
      /** 没纳入的段（给用户看的说明）。 */
      notes: string[]
      /** 被校验层丢掉/裁掉的条目数（>0 要留痕）。 */
      dropped: number
    }
  | { ok: false; permanent: boolean; message: string; notes: string[] }

/**
 * 按分块计划生成总结。**不抛异常**，失败全收敛到 `ok: false`。
 */
export async function synthesizeSummary(input: SynthesizeInput): Promise<SynthesizeResult> {
  const prefs = input.prefs
  const record = input.record ?? true
  // `let`：长文路径某一块失败时会按"成功块"整体替换（不是改几个字段 —— 那容易漏改）。
  let coverage = toCoverage(input.plan)
  const allLocators = plannedLocators(input.plan)
  const notes: string[] = []
  /**
   * 模型引用时的白名单（也是 `validateSummaryOutput` 的过滤依据）。
   *
   * 默认是"计划里的全部定位"；长文路径若某块失败，会被收窄成**成功块**的定位 ——
   * 见文件头第 ① 条。
   */
  let allowedLocators = allLocators

  let result: Awaited<ReturnType<typeof runStructured<unknown>>>
  let dropped = 0

  if (input.plan.mode === 'single') {
    result = await runStructured<unknown>({
      userId: input.userId,
      purpose: PURPOSE,
      promptVersion: SUMMARY_PROMPT_VERSION,
      capability: 'text',
      schema: summarySchema(),
      schemaName: 'CourseFileSummary',
      record,
      messages: buildSummaryMessages({
        ...input.meta,
        text: input.plan.chunks[0]?.text ?? '',
        prefs,
        locators: allLocators,
        locatorKind: coverage.locatorKind,
        coverageLine: coverageLineForModel(coverage),
      }),
      // 要的是**忠实复述**不是创作：温度高一点就会补出材料里没写的学科知识。
      temperature: 0,
      maxOutputTokens: FINAL_MAX_OUTPUT_TOKENS,
    })

    if (!result.ok) {
      return {
        ok: false,
        permanent: isPermanent(result.error.code),
        message: `${result.error.code}: ${result.error.message}`.slice(0, ERROR_MESSAGE_MAX),
        notes,
      }
    }
  } else {
    // ---------- map：逐块出摘要 ----------
    const chunkResults = await mapWithConcurrency(
      input.plan.chunks,
      CHUNK_CONCURRENCY,
      (chunk) =>
        runStructured<unknown>({
          userId: input.userId,
          purpose: CHUNK_PURPOSE,
          promptVersion: SUMMARY_PROMPT_VERSION,
          capability: 'text',
          schema: chunkDigestSchema(),
          schemaName: 'CourseFileChunkDigest',
          record,
          messages: buildChunkMessages({
            ...input.meta,
            chunkLabel: chunk.label,
            chunkIndex: chunk.index,
            chunkCount: input.plan.chunks.length,
            text: chunk.text,
            prefs,
            locators: chunk.locators,
            locatorKind: coverage.locatorKind,
          }),
          temperature: 0,
          maxOutputTokens: CHUNK_MAX_OUTPUT_TOKENS,
        }),
    )

    const digests: Array<{ label: string; locators: string[]; digest: ChunkDigest }> = []
    /** 只有**成功**的块才计入覆盖（文件头第 ②③ 条）。`index` 是原始计划里的序号。 */
    const succeeded: Array<{ index: number; locators: string[]; tokens: number }> = []
    const failedLabels: string[] = []

    for (let i = 0; i < chunkResults.length; i += 1) {
      const chunk = input.plan.chunks[i]
      const chunkResult = chunkResults[i]

      if (!chunkResult.ok) {
        if (!isPermanent(chunkResult.error.code)) {
          // 暂时性 → 整次中止（见文件头）。
          return {
            ok: false,
            permanent: false,
            message: `${chunk.label}：${chunkResult.error.message}`.slice(0, ERROR_MESSAGE_MAX),
            notes,
          }
        }
        notes.push(`「${chunk.label}」这次没总结成功：${chunkResult.error.message}`)
        failedLabels.push(chunk.label)
        continue
      }

      const parsed = validateChunkDigest(chunkResult.data)
      if (!parsed.ok) {
        notes.push(`「${chunk.label}」这次没总结成功：模型没读出内容`)
        failedLabels.push(chunk.label)
        continue
      }
      if (parsed.dropped > 0) dropped += parsed.dropped
      digests.push({ label: chunk.label, locators: chunk.locators, digest: parsed.digest })
      succeeded.push({ index: chunk.index, locators: chunk.locators, tokens: chunk.tokens })
    }

    if (digests.length === 0) {
      return {
        ok: false,
        permanent: true,
        message: `${'schema_mismatch'}: 每一段都没读出内容`.slice(0, ERROR_MESSAGE_MAX),
        notes,
      }
    }

    // ---------- 覆盖事实按**成功块**重算 ----------
    // 🔴 `narrowCoverage` 一次做完三件事（白名单 / token / 缺口点名），
    // 缺一件就会报得比实际乐观 —— 见 `prompt.ts` 里的说明与文件头 ①②③。
    // ④（第三轮复审）逐段调用记录保留**原始编号**：`chunkTotal` 是原始计划的块数
    // （含失败的那些），否则界面会把"第 3/4 部分"显示成"第 2/3 部分"。
    coverage = narrowCoverage(coverage, {
      succeededChunks: succeeded,
      failedLabels,
      chunkTotal: input.plan.chunks.length,
    })
    // 失败块的定位一个都不许出现在最终总结里。
    allowedLocators = coverage.locators

    // ---------- reduce：合并成最终总结 ----------
    result = await runStructured<unknown>({
      userId: input.userId,
      purpose: PURPOSE,
      promptVersion: SUMMARY_PROMPT_VERSION,
      capability: 'text',
      schema: summarySchema(),
      schemaName: 'CourseFileSummary',
      record,
      messages: buildMergeMessages({
        ...input.meta,
        digests,
        prefs,
        locatorKind: coverage.locatorKind,
        allLocators: coverage.locators,
        coverageLine: coverageLineForModel(coverage),
      }),
      temperature: 0,
      maxOutputTokens: FINAL_MAX_OUTPUT_TOKENS,
    })

    if (!result.ok) {
      return {
        ok: false,
        permanent: isPermanent(result.error.code),
        message: `${result.error.code}: ${result.error.message}`.slice(0, ERROR_MESSAGE_MAX),
        notes,
      }
    }
  }

  const validated = validateSummaryOutput(result.data, allowedLocators, prefs)
  if (!validated.ok) {
    return {
      ok: false,
      permanent: true,
      message: validated.message.slice(0, ERROR_MESSAGE_MAX),
      notes,
    }
  }

  dropped += validated.dropped

  return {
    ok: true,
    payload: validated.value,
    model: result.usage.model,
    coverage,
    notes,
    dropped,
  }
}

/** 只有"模型稳定地给不出符合 schema 的结果"才算确定性失败（值得拉黑）。 */
function isPermanent(code: string): boolean {
  return code === 'schema_mismatch' || code === 'refused'
}

/** 有限并发的 map（保序）。 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await fn(items[index])
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  return results
}
