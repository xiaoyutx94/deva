/**
 * 消息底部复制操作条：提供「复制纯文本」与「复制 Markdown」两个按钮。
 */
import { useEffect, useRef, useState } from 'react'
import { Check, Copy, FileCode2 } from 'lucide-react'
import { markdownToPlainText } from '../../../shared/markdown-plain'
import { useI18n } from '../i18n/i18n'

type CopyMode = 'plain' | 'markdown'

/** 优先走主进程原生 clipboard 桥（sandbox 下最稳），失败回退 navigator.clipboard。 */
async function writeClipboard(text: string): Promise<boolean> {
  if (!text) return false
  if (window.deva?.clipboard?.writeText) {
    try {
      await window.deva.clipboard.writeText(text)
      return true
    } catch {
      // 回退浏览器剪贴板 API
    }
  }
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }
  return false
}

export function MessageCopyActions({
  markdown,
  align = 'left'
}: {
  markdown: string
  align?: 'left' | 'right'
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [copied, setCopied] = useState<CopyMode | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    []
  )

  if (!markdown.trim()) return null

  const handleCopy = async (mode: CopyMode): Promise<void> => {
    const content = mode === 'markdown' ? markdown : markdownToPlainText(markdown) || markdown
    const ok = await writeClipboard(content)
    if (!ok) return
    if (timerRef.current) clearTimeout(timerRef.current)
    setCopied(mode)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setCopied(null)
    }, 1500)
  }

  const plainLabel = copied === 'plain' ? t('cf.msgCopied') : t('cf.msgCopyPlain')
  const mdLabel = copied === 'markdown' ? t('cf.msgCopied') : t('cf.msgCopyMarkdown')

  return (
    <div
      className={`cf-msg__actions${align === 'right' ? ' is-right' : ''}${copied ? ' is-copied' : ''}`}
    >
      <button
        type="button"
        className={`cf-msg__act${copied === 'plain' ? ' is-copied' : ''}`}
        aria-label={plainLabel}
        data-tip={plainLabel}
        onClick={(e) => {
          e.stopPropagation()
          void handleCopy('plain')
        }}
      >
        {copied === 'plain' ? <Check size={14} /> : <Copy size={14} />}
      </button>
      <button
        type="button"
        className={`cf-msg__act${copied === 'markdown' ? ' is-copied' : ''}`}
        aria-label={mdLabel}
        data-tip={mdLabel}
        onClick={(e) => {
          e.stopPropagation()
          void handleCopy('markdown')
        }}
      >
        {copied === 'markdown' ? <Check size={14} /> : <FileCode2 size={14} />}
      </button>
    </div>
  )
}
