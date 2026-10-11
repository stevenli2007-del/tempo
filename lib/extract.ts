import path from 'node:path'

import JSZip from 'jszip'
import mammoth from 'mammoth'
import { extractText, getDocumentProxy } from 'unpdf'

import type { SyllabusExtension } from '@/lib/syllabi'
import type { ExtractMethod, ExtractStatus } from '@/types/syllabus'

/**
 * syllabus 文本提取管线（P0-1-2）。
 *
 * 输入是文件内容 buffer，输出是「状态 + 文本 + 元数据」，**不碰数据库也不碰网络** ——
 * 取文件、写行是 `POST /api/v1/syllabi/:id/extract` 的事。这样这一层可以单独测。
 *
 * 依赖见 `TechStack.md` 版本矩阵：`unpdf` 1.8.1 / `mammoth` 1.12.2 / `jszip` 3.10.1。
 *
 * ⚠️ PDF 提取**只能**用 `unpdf`，原因见 `extractPdf()` 上方注释与 `TechStack.md` 第 2 节的 ⚠️
 * —— 这是 2026-09-02 生产事故（连续两个 PDF 库都在 Vercel 上 import 即崩）定下来的，
 * 换回 `pdf-parse` 或直接引 `pdfjs-dist` 都会重演。
 */

export type ExtractOutcome = {
  /** `failed` 时其余字段为 null（除 `error`）。HTTP 状态仍是 200 —— 文件存下来了，只是抽不出文字。 */
  status: ExtractStatus
  text: string | null
  method: ExtractMethod | null
  /** 只有 PDF 有页数概念，docx / pptx 一律 null。 */
  pageCount: number | null
  error: string | null
}

/**
 * 带**定位**的抽取结果（P1-1 · 一键总结 v2）。
 *
 * 与 `ExtractOutcome` 的区别只在多了 `blocks`：把文本按材料自身的结构切成
 * 「页 / 幻灯片 / 文本块」，每一块带一个 **locator**（如 `第 12 页`）。
 *
 * ### 为什么要这一层
 * 一键总结 v2 要求引用能落到文件内的位置（让用户核对）。而"位置"**只能由抽取层给** ——
 * 文本一旦拼成一大坨字符串，页码信息就永久丢失了，事后无论怎么猜都是编的。
 *
 * ### 🔴 拿不到就明说，绝不编
 * docx 没有页码概念（mammoth 只给一个连续字符串），此时 `locatorKind = 'block'`，
 * locator 是"第 N 段"（按段落切出来的块）—— 这是**真实精度**，不是假装的页码。
 */
export type TextBlock = {
  /** 如 `第 12 页` / `第 5 张幻灯片` / `第 3 段`。 */
  locator: string
  text: string
}

export type BlockExtractOutcome = {
  status: ExtractStatus
  text: string | null
  method: ExtractMethod | null
  pageCount: number | null
  /** 抽取失败时为 `[]`。已过滤掉无文字的页/幻灯片。 */
  blocks: TextBlock[]
  /** 定位的**性质**。`null` = 连块都分不出来（不该发生，除非失败）。 */
  locatorKind: 'page' | 'slide' | 'block' | null
  error: string | null
}

/** 预览文本长度（`previewText`）。给前端冷启动展示用，不喂 LLM。 */
export const PREVIEW_TEXT_LENGTH = 1000

const EMPTY_PDF_MESSAGE =
  '这份 PDF 里没有可提取的文字层，可能是扫描件或图片型 PDF。请手动补充课程信息。'
const EMPTY_OFFICE_MESSAGE = '这个文件里没有可提取的文字。请手动补充课程信息。'

/**
 * 按扩展名分派提取器。
 *
 * 扩展名在上传时就校验过（`lib/syllabi.ts` 的 `validateUploadInput`），
 * 所以这里的 `ext` 一定是三者之一，不需要再判白名单。
 */
export async function extractSyllabusText(
  ext: SyllabusExtension,
  file: Buffer,
): Promise<ExtractOutcome> {
  try {
    switch (ext) {
      case 'pdf':
        return await extractPdf(file)
      case 'docx':
        return await extractDocx(file)
      case 'pptx':
        return await extractPptx(file)
    }
  } catch (error) {
    // 提取器抛错 ≠ HTTP 错误：文件是存下来了，只是这份读不出文字。
    // 原因要存进 extract_error 让用户看见（CodingRules 7 失败可见性）。
    return failure(describeError(error))
  }
}

/**
 * 按扩展名分派抽取器（**带定位**）。
 *
 * 与 `extractSyllabusText()` 抽的是同一批字节、走的是同一套抽取器，
 * 只是把"拼成一大坨字符串"换成"保留结构边界"。
 *
 * ⚠️ 两者刻意**不合并成一个带开关的函数**：调用方要么需要页码要么不需要，
 * 合并之后每一个调用点都要多传一个参数、且容易传错（3-19b 那类静默分叉）。
 */
export async function extractSyllabusBlocks(
  ext: SyllabusExtension,
  file: Buffer,
): Promise<BlockExtractOutcome> {
  try {
    switch (ext) {
      case 'pdf': {
        const result = await extractPdfPages(file)
        if (!result.ok) return blockFailure(result.error)
        const blocks = result.pages
          .map((page, index) => ({ locator: `第 ${index + 1} 页`, text: page }))
          .filter((block) => block.text.trim() !== '')
        if (blocks.length === 0) return blockFailure(EMPTY_PDF_MESSAGE)
        return {
          status: 'extracted',
          text: normalizeText(result.pages.join('\n')),
          method: 'pdf_text',
          pageCount: result.pageCount,
          blocks: blocks.map((block) => ({ locator: block.locator, text: normalizeText(block.text) })),
          locatorKind: 'page',
          error: null,
        }
      }
      case 'docx': {
        const result = await mammoth.extractRawText({ buffer: file })
        const text = normalizeText(result.value)
        if (text === '') return blockFailure(EMPTY_OFFICE_MESSAGE)
        return {
          status: 'extracted',
          text,
          method: 'docx',
          // docx 没有页的概念 —— 页面分页取决于渲染器，不是文件里的东西。
          pageCount: null,
          blocks: splitIntoBlocks(text),
          locatorKind: 'block',
          error: null,
        }
      }
      case 'pptx': {
        const slides = await extractPptxSlides(file)
        if (slides.length === 0) return blockFailure(EMPTY_OFFICE_MESSAGE)
        const blocks = slides
          .map((slide) => ({ locator: `第 ${slide.index} 张幻灯片`, text: normalizeText(slide.text) }))
          .filter((block) => block.text.trim() !== '')
        if (blocks.length === 0) return blockFailure(EMPTY_OFFICE_MESSAGE)
        return {
          status: 'extracted',
          text: normalizeText(slides.map((slide) => slide.text).join('\n')),
          method: 'pptx',
          pageCount: null,
          blocks,
          locatorKind: 'slide',
          error: null,
        }
      }
    }
  } catch (error) {
    return blockFailure(describeError(error))
  }
}

// ---------------------------------------------------------------
// PDF
// ---------------------------------------------------------------

/**
 * 字体数据目录（非嵌入的 Helvetica / Times 等标准字体，以及 CJK 的 cmaps 要用到）。
 *
 * `pdfjs-dist` 在这里**只当数据包用** —— unpdf 不会 import 它的 JS（unpdf 自带为
 * serverless 重新打包的 pdfjs），只在解析时按路径读这些字体文件。
 *
 * 显式传而不靠 unpdf 自己解析：它内部用的是 `import.meta.resolve('pdfjs-dist/package.json')`，
 * 在打包器里常常解析不到（失败会静默跳过，等于没有字体数据）。
 * 传了但路径不存在也只是 warn（实测仍能抽出文本），所以放心传、不做存在性判断。
 */
const STANDARD_FONT_DATA_URL = path.join(
  process.cwd(),
  'node_modules/pdfjs-dist/standard_fonts/',
)
const CMAP_URL = path.join(process.cwd(), 'node_modules/pdfjs-dist/cmaps/')

/**
 * PDF 文本提取。
 *
 * ⚠️ **必须用 unpdf，不要换成 `pdf-parse` 或直接引 `pdfjs-dist`**（2026-09-02 生产事故）。
 *
 * 事故复盘：pdfjs 在 Node 下模块作用域就要 `new DOMMatrix()`，而 DOMMatrix 靠
 * `require('@napi-rs/canvas')`（Skia 原生二进制）补 —— canvas 加载失败时它**只 warn 不赋值**，
 * 紧接着就崩。`pdf-parse` 2.4.5 与 `pdfjs-dist` 的 legacy / 现代构建**三个都死在同一处**。
 * 本地 macOS 恰好装有 `@napi-rs/canvas-darwin-arm64`，于是本地全绿、Vercel 全红。
 *
 * unpdf 的做法正是给这个坑打的补丁：重新打包 pdfjs，字符串替换剥掉浏览器 API 引用、
 * worker 内联、补缺失的全局对象，**不依赖任何原生二进制**。
 *
 * 另一个教训：本地验证这类库时，要 `delete globalThis.DOMMatrix` 再 import，
 * 否则本地残留的 canvas 会让你得出「换库已修好」的错误结论 —— 我第一轮就这么翻过车。
 */
/**
 * 逐页抽文字（**不合并**）。
 *
 * `mergePages: false` → 逐页数组。不要 `mergePages: true`：合并后是单字符串，
 * 页边界就没了 —— 而 v2 的引用定位全靠这个边界。
 *
 * 换行由 unpdf 内部按 `hasEOL` 补（实测与手写 `hasEOL` 拼接结果一致），不用自己处理。
 */
async function extractPdfPages(
  file: Buffer,
): Promise<{ ok: true; pages: string[]; pageCount: number } | { ok: false; error: string }> {
  const pdf = await getDocumentProxy(new Uint8Array(file), {
    standardFontDataUrl: STANDARD_FONT_DATA_URL,
    cMapUrl: CMAP_URL,
    cMapPacked: true,
  })

  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false })
    return { ok: true, pages: text, pageCount: totalPages }
  } finally {
    // pdf.js v5 把 `destroy()` 改名成 `cleanup()`。不释放会漏文档（长驻的 Node 进程里积少成多）。
    await pdf.cleanup()
  }
}

async function extractPdf(file: Buffer): Promise<ExtractOutcome> {
  try {
    const result = await extractPdfPages(file)
    if (!result.ok) return failure(result.error)

    const joined = normalizeText(result.pages.join('\n'))
    // 扫描件 / 图片型 PDF 拼出来正好是空串，「抽不出文字」的判定天然成立。
    if (joined === '') return failure(EMPTY_PDF_MESSAGE)

    return {
      status: 'extracted',
      text: joined,
      method: 'pdf_text',
      pageCount: result.pageCount,
      error: null,
    }
  } catch (error) {
    return failure(describeError(error))
  }
}

// ---------------------------------------------------------------
// docx
// ---------------------------------------------------------------

async function extractDocx(file: Buffer): Promise<ExtractOutcome> {
  // 用 extractRawText 而不是 convertToHtml：我们要的是纯文本，
  // 转 HTML 还得再剥一层标签，多一次失真。
  const result = await mammoth.extractRawText({ buffer: file })
  const text = normalizeText(result.value)

  if (text === '') return failure(EMPTY_OFFICE_MESSAGE)

  return { status: 'extracted', text, method: 'docx', pageCount: null, error: null }
}

// ---------------------------------------------------------------
// pptx
// ---------------------------------------------------------------

/** 只取正式幻灯片。同名目录下的 notesSlide / slideLayout 等不算内容。 */
const SLIDE_PATH = /^ppt\/slides\/slide(\d+)\.xml$/

/** `<a:t>` 是 DrawingML 里唯一承载真实文字的元素。 */
const TEXT_RUN = /<a:t>([\s\S]*?)<\/a:t>/g

/** 逐张幻灯片抽文字（按文件名里的数字排序）。 */
async function extractPptxSlides(file: Buffer): Promise<Array<{ index: number; text: string }>> {
  const zip = await JSZip.loadAsync(file)

  // 按文件名里的数字排序，而不是按 zip 内的字典序 ——
  // slide10.xml 在字典序里会排在 slide2.xml 前面，页面顺序就乱了。
  const entries = Object.keys(zip.files)
    .map((name) => ({ name, index: Number(SLIDE_PATH.exec(name)?.[1] ?? NaN) }))
    .filter((entry) => Number.isInteger(entry.index))
    .sort((a, b) => a.index - b.index)

  const slides: Array<{ index: number; text: string }> = []
  for (const entry of entries) {
    const xml = await zip.files[entry.name].async('string')
    const runs: string[] = []
    for (const match of xml.matchAll(TEXT_RUN)) {
      runs.push(decodeXmlEntities(match[1]))
    }
    slides.push({ index: entry.index, text: runs.join('\n') })
  }
  return slides
}

async function extractPptx(file: Buffer): Promise<ExtractOutcome> {
  const slides = await extractPptxSlides(file)
  if (slides.length === 0) return failure(EMPTY_OFFICE_MESSAGE)

  const text = normalizeText(slides.map((slide) => slide.text).join('\n'))
  if (text === '') return failure(EMPTY_OFFICE_MESSAGE)

  return { status: 'extracted', text, method: 'pptx', pageCount: null, error: null }
}

// ---------------------------------------------------------------
// 工具
// ---------------------------------------------------------------

/**
 * 归一化：统一换行、压掉连续空行、去首尾空白。
 *
 * 连续空行要压，是因为后面整段要喂给 LLM（P0-1-3）—— 空行不携带信息，
 * 但会实打实吃掉 token。
 */
function normalizeText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** XML 里的文字可能带实体，不还原会直接出现 `&amp;` 这种字面量。 */
function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * 把一段连续的文字切成"块"（docx 专用）。
 *
 * docx 没有页码，所以定位只能到块。块的大小取 1,200 字：
 * 太小 → 一份 40 页的讲义切出几百块，`plannedLocators` 会塞爆 prompt；
 * 太大 → 引用"第 3 段"仍然等于"在这份材料的某处"，没有核查价值。
 *
 * ⚠️ 块的编号**不是**段落号（一个块含多个段落）—— 界面上写的是"第 N 段"，
 * 语义是"第 N 个文本块"，这是 docx 能给出的**真实精度**，不是假装的页码。
 */
const BLOCK_TARGET_CHARS = 1_200

function splitIntoBlocks(text: string): TextBlock[] {
  const blocks: TextBlock[] = []
  let buffer = ''

  const flush = () => {
    if (buffer.trim() === '') {
      buffer = ''
      return
    }
    blocks.push({ locator: `第 ${blocks.length + 1} 段`, text: buffer.trim() })
    buffer = ''
  }

  for (const paragraph of text.split('\n')) {
    // 单个段落自己就超了（长表格行 / 无换行的整节）：单独成块，不拆它 ——
    // 拆了之后"第 N 段"会指向半句话，比指向一整段更没用。
    if (buffer !== '' && buffer.length + paragraph.length > BLOCK_TARGET_CHARS) flush()
    buffer = buffer === '' ? paragraph : `${buffer}\n${paragraph}`
  }
  flush()

  return blocks
}

function failure(error: string): ExtractOutcome {
  return { status: 'failed', text: null, method: null, pageCount: null, error }
}

function blockFailure(error: string): BlockExtractOutcome {
  return { status: 'failed', text: null, method: null, pageCount: null, blocks: [], locatorKind: null, error }
}

/**
 * 把异常转成给人看的一句话。
 *
 * 不回传堆栈：`extract_error` 会直接渲染给用户，而且堆栈可能含服务端路径。
 * 原始错误只进 `console.error`（由调用方记）。
 */
function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const oneLine = message.replace(/\s+/g, ' ').trim()
  return oneLine === ''
    ? '提取失败，原因未知。请手动补充课程信息。'
    : `提取失败：${oneLine}`
}

/** 截取预览文本。`text` 为 null 时返回 null（提取失败就没有预览）。 */
export function buildPreviewText(text: string | null): string | null {
  if (text === null) return null
  return text.slice(0, PREVIEW_TEXT_LENGTH)
}
