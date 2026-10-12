/**
 * 长文分块计划（P1-1 · 一键总结 v2）—— **纯函数、零依赖**。
 *
 * ### 上一版的病：截断发生在"喂模型之前"，且永远只留开头
 * `MAX_SOURCE_CHARS = 24_000` 的做法是 `text.slice(0, 24_000)`。
 * 一份 80 页的讲义因此**只有前 20 页进过模型**，而界面只说了一句
 * "太长，本次用了前面一部分" —— 用户不知道少的是哪一部分、少了多少。
 *
 * ### 这一版：map-reduce（分块摘要 → 合并）
 * ① 按**抽取层给的结构边界**切块（PDF 页 / pptx 幻灯片 / docx 段落块）；
 * ② 每块单独出一份"块摘要"（带它自己的定位标签）；
 * ③ 把所有块摘要一起喂给模型，合成最终的章节化总结。
 * 这样**全文都进过模型一次**，只是不出现在同一次上下文里。
 *
 * ### 🔴 预算是 token，不是字符（见 `tokens.ts`）
 * ### 🔴 覆盖不全必须**量化**上报，不能只说"太长"
 * `ChunkPlan` 里的 `coveredTokens / totalTokens / droppedBlocks / firstLocator / lastLocator`
 * 就是给界面与 `describeCoverage()` 用的原始事实。界面据此说
 * "覆盖到第 1–48 页（共 60 页），后 12 页未纳入" —— 而不是含糊的一句"太长"。
 *
 * ### 为什么要 `MAX_CHUNKS`
 * 这条链跑在 SSR 里（`<Suspense>` 下），一次点开要串行/并发打多次模型。
 * 不设上限的话，一份几百页的讲义会打几十次调用，撞上 Vercel 函数超时，
 * 用户看到的是"这次失败了"而不是"这份材料太长"。所以设上限 + **如实说放弃了什么**，
 * 而不是偷偷只读开头。
 */

import { cutAtTokenBudget, estimateTokens } from './tokens'

/** 定位标签的**性质** —— 决定界面上"引用"能精确到什么程度（不许伪造更细的粒度）。 */
export type LocatorKind = 'page' | 'slide' | 'block' | null

/** 抽取层给的一个文本块（带它自己的定位标签）。 */
export type TextBlock = {
  /** 如 `第 12 页` / `第 5 张幻灯片` / `第 3 段`。**由抽取层给，本文件不生成**。 */
  locator: string
  text: string
}

/** 分出来的一块（可能含多个 block）。 */
export type SummaryChunk = {
  index: number
  /** 给模型与界面看的区间标签，如 `第 1 页 – 第 12 页`。 */
  label: string
  /** 这一块覆盖到的所有定位标签（模型引用时**只能**用这些）。 */
  locators: string[]
  text: string
  tokens: number
}

export type ChunkPlan = {
  /** `single` = 一块装得下，直接一次调用出最终总结（省钱、省时）。 */
  mode: 'single' | 'chunked'
  chunks: SummaryChunk[]
  locatorKind: LocatorKind
  /** 全部块合起来的估算 token（截断/放弃之前）。 */
  totalTokens: number
  /** 真正进模型的 token（放弃掉的块不算）。 */
  coveredTokens: number
  /** 因撞上 `MAX_CHUNKS` 被放弃的**块**数。>0 = 覆盖不全。 */
  droppedBlocks: number
  /**
   * 被放弃的块**各自**的区间标签（与 `droppedBlocks` 同源，只是颗粒更细）。
   *
   * 只有"数量"的话，界面与模型只能说"后面还有 12 段没纳入" —— 一旦缺口出现在
   * **中间**（某一块这次没总结成功），光有数量就说不清缺的是哪一段，
   * 而"缺一段却看起来连续"正是最容易被读成全文的那种谎。
   */
  droppedLabels: string[]
  firstLocator: string | null
  lastLocator: string | null
}

/**
 * 单块的 token 预算。
 *
 * 取 24K 而不是顶到模型上下文上限：块里除了材料文字还有指令与 schema，
 * 且估算本身是保守的（估高），留一倍余量比"刚好卡边"稳。
 */
export const CHUNK_TOKEN_BUDGET = 24_000

/** 材料特别长时允许把单块预算顶到这里，用"块更大"换"块更少"。 */
export const HARD_CHUNK_TOKEN_BUDGET = 40_000

/**
 * 一块材料的最大块数（不含最后的合并调用）。
 *
 * 4 块的来由：一次点开最多 4 次块调用（并发 3）+ 1 次合并，
 * 落在"十几秒到半分钟"这个量级里 —— 与 3-19b 实测的 3–15 秒是同一档体验。
 * 再多就要改成后台任务（ADR-024 那条懒生成路径），那是另一张卡的事。
 */
export const MAX_CHUNKS = 4

/**
 * 块的区间标签。单块就是它自己，多块取首尾。
 *
 * **导出**：「本次用的指令」面板要给每一次逐段调用标出"这次收到的是哪一段"，
 * 标签的写法必须与分块时用的是同一份（另写一份就会分叉）。
 */
export function rangeLabel(locators: readonly string[]): string {
  if (locators.length === 0) return ''
  if (locators.length === 1) return locators[0]
  return `${locators[0]} – ${locators[locators.length - 1]}`
}

/**
 * 把抽取层给的块切成"喂得进模型"的块。
 *
 * 顺序：先按**块边界**贪心装箱 → 单块本身超预算时再按段落 / token 预算硬切。
 * 不做语义切分（没有可靠的标题检测），但块边界本身就是页 / 幻灯片 —— 那已经是
 * 课程材料最自然的语义单位。
 */
export function planSummaryChunks(
  blocks: readonly TextBlock[],
  opts: { locatorKind?: LocatorKind } = {},
): ChunkPlan {
  const locatorKind = opts.locatorKind ?? null

  // 空块先丢：扫描件里整页无文字是常态，留着会让"共 N 块"虚高。
  // ⚠️ 判据是 `trim()` 之后有没有东西 —— 只判 token 数的话，
  // 一页只有空格/换行的 PDF 会被算成"一块有内容的材料"（空格也是字符）。
  const usable = blocks.filter((block) => block.text.trim() !== '')

  if (usable.length === 0) {
    return {
      mode: 'single',
      chunks: [],
      locatorKind,
      totalTokens: 0,
      coveredTokens: 0,
      droppedBlocks: 0,
      droppedLabels: [],
      firstLocator: null,
      lastLocator: null,
    }
  }

  const totalTokens = usable.reduce((sum, block) => sum + estimateTokens(block.text), 0)

  // 预算自适应：块数超上限时把单块预算顶大（上限内尽量装下全文），
  // 但绝不超过 HARD —— 那会真的撞上下文。
  let budget = CHUNK_TOKEN_BUDGET
  if (Math.ceil(totalTokens / budget) > MAX_CHUNKS) {
    budget = Math.min(HARD_CHUNK_TOKEN_BUDGET, Math.ceil(totalTokens / MAX_CHUNKS))
  }

  const raw: Array<{ locators: string[]; text: string }> = []
  let currentLocators: string[] = []
  let currentText = ''

  const flush = () => {
    if (currentLocators.length === 0) return
    raw.push({ locators: currentLocators, text: currentText })
    currentLocators = []
    currentText = ''
  }

  for (const block of usable) {
    const blockTokens = estimateTokens(block.text)

    if (blockTokens > budget) {
      // 单块自己就超预算（一页塞了整章文字 / 一个巨大段落）→ 硬切成若干块。
      flush()
      for (const piece of splitOversized(block.text, budget)) {
        // 硬切出来的几块共享同一个定位标签（无法更精确，**不许**编一个"第 12 页上半"）。
        raw.push({ locators: [block.locator], text: piece })
      }
      continue
    }

    if (currentLocators.length > 0 && estimateTokens(currentText) + blockTokens > budget) {
      flush()
    }
    currentLocators.push(block.locator)
    currentText = currentText === '' ? block.text : `${currentText}\n\n${block.text}`
  }
  flush()

  // 撞上限：留前 MAX_CHUNKS 块，剩下的如实记为"未纳入"。
  // 🔴 不做均匀抽样 —— 抽样看起来覆盖了全文，实际每一处都是断的，那才是真撒谎。
  const kept = raw.slice(0, MAX_CHUNKS)
  const dropped = raw.slice(MAX_CHUNKS)
  const droppedBlocks = dropped.length
  const droppedLabels = dropped.map((entry) => rangeLabel(entry.locators)).filter((label) => label !== '')

  const chunks: SummaryChunk[] = kept.map((entry, index) => ({
    index,
    label: rangeLabel(entry.locators),
    locators: entry.locators,
    text: entry.text,
    tokens: estimateTokens(entry.text),
  }))

  const allLocators = chunks.flatMap((chunk) => chunk.locators)

  return {
    mode: chunks.length <= 1 ? 'single' : 'chunked',
    chunks,
    locatorKind,
    totalTokens,
    coveredTokens: chunks.reduce((sum, chunk) => sum + chunk.tokens, 0),
    droppedBlocks,
    droppedLabels,
    firstLocator: allLocators.length > 0 ? allLocators[0] : null,
    lastLocator: allLocators.length > 0 ? allLocators[allLocators.length - 1] : null,
  }
}

/** 单块超预算时：先按段落切，段落自己还超就按 token 预算硬切。 */
function splitOversized(text: string, budget: number): string[] {
  const pieces: string[] = []
  let buffer = ''

  const pushBuffer = () => {
    if (buffer.trim() !== '') pieces.push(buffer)
    buffer = ''
  }

  for (const paragraph of text.split('\n')) {
    const candidate = buffer === '' ? paragraph : `${buffer}\n${paragraph}`

    if (estimateTokens(candidate) > budget && buffer !== '') {
      pushBuffer()
      buffer = paragraph
    } else {
      buffer = candidate
    }

    // 单个段落自己就超预算（长 PDF 常见：整页不换行）→ 反复硬切。
    while (estimateTokens(buffer) > budget) {
      const cut = cutAtTokenBudget(buffer, budget)
      pieces.push(buffer.slice(0, cut))
      buffer = buffer.slice(cut)
    }
  }

  pushBuffer()
  return pieces
}

/** 计划里出现过的**全部**定位标签 —— 模型引用时的白名单（防伪造页码）。 */
export function plannedLocators(plan: ChunkPlan): string[] {
  const out: string[] = []
  for (const chunk of plan.chunks) {
    for (const locator of chunk.locators) {
      if (!out.includes(locator)) out.push(locator)
    }
  }
  return out
}
