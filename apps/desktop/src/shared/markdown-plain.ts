/**
 * Markdown → 纯文本转换：供消息「复制纯文本」使用。
 *
 * 目标：去掉标题井号、粗斜体/删除线、行内代码反引号、围栏代码标记、引用符号、链接 URL、
 * 分隔线与表格对齐行等 Markdown 语法，保留可读内容、代码正文与有序列表编号。
 * 不剥离裸 `<tag>`（渲染器本身未启用 rehype-raw，避免误伤 `Array<string>` 等泛型写法）。
 */

const ESCAPABLE_RE = /^[\\`*_{}[\]()#+\-.!~|>]$/
const TABLE_SEP_RE =
  /^ {0,3}(?:\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)+\|?[ \t]*|\|[ \t]*:?-{1,}:?[ \t]*\|[ \t]*)$/
const HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const SETEXT_RE = /^ {0,3}(?:={2,}|-{2,})[ \t]*$/
const REF_DEF_RE = /^ {0,3}\[[^\]]+\]:[ \t]*\S+(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/
const FENCE_OPEN_RE = /^( {0,3}(?:>[ \t]?)*) {0,3}(`{3,}|~{3,})([^`]*)$/

interface PlaceholderStore {
  values: string[]
  push: (value: string) => string
  restore: (text: string) => string
}

function createPlaceholders(): PlaceholderStore {
  const values: string[] = []
  return {
    values,
    push(value: string): string {
      const idx = values.length
      values.push(value)
      return `\u0000P${idx}\u0000`
    },
    restore(text: string): string {
      return text.replace(/\u0000P(\d+)\u0000/g, (_m, n) => values[Number(n)] ?? '')
    }
  }
}

/** 保护行内代码与反斜杠转义，避免其中的 `*` / `_` / `[` 等被后续行内规则误改。 */
function protectInlineCodeAndEscapes(input: string, store: PlaceholderStore): string {
  let out = ''
  let i = 0
  while (i < input.length) {
    const ch = input[i]
    if (ch === '\\' && i + 1 < input.length && ESCAPABLE_RE.test(input[i + 1])) {
      out += store.push(input[i + 1])
      i += 2
      continue
    }
    if (ch === '`') {
      let tickEnd = i
      while (tickEnd < input.length && input[tickEnd] === '`') tickEnd++
      const len = tickEnd - i
      const fence = input.slice(i, tickEnd)
      // 查找等长反引号闭合串（不能是更长反引号序列的一部分）
      let close = -1
      let scan = tickEnd
      while (scan < input.length) {
        const hit = input.indexOf(fence, scan)
        if (hit < 0) break
        const beforeOk = hit === tickEnd || input[hit - 1] !== '`'
        const afterOk = hit + len >= input.length || input[hit + len] !== '`'
        if (beforeOk && afterOk) {
          close = hit
          break
        }
        scan = hit + 1
      }
      if (close >= 0) {
        let code = input.slice(tickEnd, close)
        // CommonMark：首尾各有一个空格且不全为空格时去掉这一对填充空格
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) {
          code = code.slice(1, -1)
        }
        out += store.push(code)
        i = close + len
        continue
      }
      out += fence
      i = tickEnd
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * 展开 `[label](url)` / `![alt](url)`（支持 URL 内成对括号，如 `Foo_(bar)`）以及引用式链接 `[label][ref]`。
 */
function unwrapLinksAndImages(input: string): string {
  let out = ''
  let i = 0
  while (i < input.length) {
    const isImage = input[i] === '!' && input[i + 1] === '['
    if (input[i] === '[' || isImage) {
      const labelStart = isImage ? i + 2 : i + 1
      let depth = 1
      let j = labelStart
      while (j < input.length && depth > 0) {
        if (input[j] === '[') depth++
        else if (input[j] === ']') depth--
        if (depth > 0) j++
      }
      if (depth === 0) {
        const label = input.slice(labelStart, j)
        const next = j + 1
        // 行内链接/图片：(...url...)
        if (input[next] === '(') {
          let paren = 1
          let k = next + 1
          while (k < input.length && paren > 0) {
            if (input[k] === '(') paren++
            else if (input[k] === ')') paren--
            if (paren > 0) k++
          }
          if (paren === 0) {
            out += unwrapLinksAndImages(label)
            i = k + 1
            continue
          }
        }
        // 引用式链接/图片：[ref] 或 []
        if (input[next] === '[') {
          const refClose = input.indexOf(']', next + 1)
          if (refClose >= 0) {
            out += unwrapLinksAndImages(label)
            i = refClose + 1
            continue
          }
        }
      }
    }
    out += input[i]
    i++
  }
  return out
}

/** 剥离单行中的行内 Markdown 语法。 */
function stripInlineMarkdown(line: string): string {
  if (!line) return ''
  const store = createPlaceholders()
  let s = protectInlineCodeAndEscapes(line, store)
  // 自动链接：<https://...> / <mailto:...> / <file://...> / <user@host>
  s = s.replace(/<((?:https?|mailto|file):\/\/[^\s<>]+|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/gi, '$1')
  s = unwrapLinksAndImages(s)
  // 粗体 / 斜体 / 删除线（循环剥离嵌套组合，如 `***text***`、`~~**text**~~`）
  for (let pass = 0; pass < 4; pass++) {
    const prev = s
    s = s.replace(/~~([^~]+?)~~/g, '$1')
    s = s.replace(/\*\*\*([^*]+?)\*\*\*/g, '$1')
    s = s.replace(/(?<![\p{L}\p{N}])___([^_]+?)___(?![\p{L}\p{N}])/gu, '$1')
    s = s.replace(/\*\*([^*]+?)\*\*/g, '$1')
    s = s.replace(/(?<![\p{L}\p{N}])__([^_]+?)__(?![\p{L}\p{N}])/gu, '$1')
    s = s.replace(/\*([^*\s](?:[^*]*?[^*\s])?)\*/g, '$1')
    s = s.replace(/(?<![\p{L}\p{N}])_([^_\s](?:[^_]*?[^_\s])?)_(?![\p{L}\p{N}])/gu, '$1')
    if (s === prev) break
  }
  return store.restore(s)
}

/** 从行首剥掉最多 `count` 层 `> ` 引用前缀（用于引用块内的围栏代码）。 */
function stripQuotePrefix(line: string, count: number): string {
  let s = line
  for (let i = 0; i < count; i++) {
    const next = s.replace(/^ {0,3}>[ \t]?/, '')
    if (next === s) break
    s = next
  }
  return s
}

/** 把 GFM 表格行拆成单元格并用制表符连接，便于直接粘贴到文本或表格软件。 */
function formatTableRow(line: string): string {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let cur = ''
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      cur += '|'
      i++
    } else if (trimmed[i] === '|') {
      cells.push(stripInlineMarkdown(cur.trim()))
      cur = ''
    } else {
      cur += trimmed[i]
    }
  }
  cells.push(stripInlineMarkdown(cur.trim()))
  return cells.join('\t')
}

export function markdownToPlainText(source: string): string {
  if (!source) return ''
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []

  let fence: { char: string; len: number; quotes: number } | null = null
  let inTable = false

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]

    // 围栏代码块内部：原样保留代码，只识别匹配的结束围栏
    if (fence) {
      const unquoted = fence.quotes > 0 ? stripQuotePrefix(raw, fence.quotes) : raw
      const closeRe = new RegExp(`^ {0,3}${fence.char}{${fence.len},}[ \\t]*$`)
      if (closeRe.test(unquoted)) {
        fence = null
        continue
      }
      out.push(unquoted)
      continue
    }

    // 检查是否进入围栏代码块（含 `> ```lang` 这种引用内的代码块）
    const openMatch = FENCE_OPEN_RE.exec(raw)
    if (openMatch) {
      const quotePart = openMatch[1]
      const marker = openMatch[2]
      const info = openMatch[3]
      // CommonMark：反引号围栏的 info string 不能包含反引号
      if (marker[0] === '~' || !info.includes('`')) {
        const quotes = (quotePart.match(/>/g) ?? []).length
        fence = { char: marker[0], len: marker.length, quotes }
        inTable = false
        continue
      }
    }

    // 去掉行首引用标记（支持多层 `> > `）
    const line = raw.replace(/^ {0,3}(?:>[ \t]?)+/, '')

    // 引用式链接定义行（`[id]: https://...`）直接忽略
    if (REF_DEF_RE.test(line)) {
      inTable = false
      continue
    }

    // 表格：当前行含 `|` 且下一行是分隔行 → 进入表格
    const nextRaw = i + 1 < lines.length ? lines[i + 1].replace(/^ {0,3}(?:>[ \t]?)+/, '') : ''
    if (!inTable && line.includes('|') && TABLE_SEP_RE.test(nextRaw)) {
      out.push(formatTableRow(line))
      inTable = true
      i++ // 跳过对齐分隔行
      continue
    }
    if (inTable) {
      if (line.includes('|') && line.trim()) {
        out.push(formatTableRow(line))
        continue
      }
      inTable = false
    }

    // Setext 标题下划线（紧跟在非空普通文本之后）
    if (SETEXT_RE.test(line) && out.length > 0 && out[out.length - 1].trim() !== '') {
      // 若是 `---` 且上一行看起来不是标题而是普通分隔，仍当作去下划线/分隔处理，直接忽略此行即可
      continue
    }

    // 分隔线（`---` / `***` / `___`）
    if (HR_RE.test(line)) {
      out.push('')
      continue
    }

    // ATX 标题（`# 标题` / `## 标题 ##`）
    const headingMatch = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line)
    if (headingMatch) {
      out.push(stripInlineMarkdown(headingMatch[1]))
      continue
    }

    // 无序列表（`- item` / `* item` / `+ item`）：保留缩进，去掉列表符
    const ulMatch = /^([ \t]*)[-*+][ \t]+(.*)$/.exec(line)
    if (ulMatch) {
      out.push(ulMatch[1] + stripInlineMarkdown(ulMatch[2]))
      continue
    }

    // 有序列表（`1. item` / `1) item`）：保留编号与缩进
    const olMatch = /^([ \t]*\d+[.)][ \t]+)(.*)$/.exec(line)
    if (olMatch) {
      out.push(olMatch[1] + stripInlineMarkdown(olMatch[2]))
      continue
    }

    out.push(stripInlineMarkdown(line))
  }

  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '')
}
