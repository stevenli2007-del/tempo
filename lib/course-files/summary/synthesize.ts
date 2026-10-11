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
 * ### 🔴 部分失败**不**静默降级为"少一块的总结"
 * 某个块暂时读不出来时，整次中止 —— 少了一块的合并总结会被读成"这些就是全部"
 * （3-31 复习总结踩过同一条）。用户看得到"这次没读到、请重试"。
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
  const coverage = toCoverage(input.plan)
  const allLocators = plannedLocators(input.plan)
  const notes: string[] = []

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
        continue
      }

      const parsed = validateChunkDigest(chunkResult.data)
      if (!parsed.ok) {
        notes.push(`「${chunk.label}」这次没总结成功：模型没读出内容`)
        continue
      }
      if (parsed.dropped > 0) dropped += parsed.dropped
      digests.push({ label: chunk.label, locators: chunk.locators, digest: parsed.digest })
    }

    if (digests.length === 0) {
      return {
        ok: false,
        permanent: true,
        message: `${'schema_mismatch'}: 每一段都没读出内容`.slice(0, ERROR_MESSAGE_MAX),
        notes,
      }
    }

    // 🔴 没读到的段要算进"未纳入"，否则界面会声称全文已覆盖。
    coverage.droppedBlocks += input.plan.chunks.length - digests.length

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
        allLocators,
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

  const validated = validateSummaryOutput(result.data, allLocators, prefs)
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
