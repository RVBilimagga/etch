import type { ReactNode } from 'react'

// Small markdown subset for the agent report: headings, paragraphs, lists, tables, **bold**, *em*, `code`.
// Builds React nodes (no innerHTML), so report text can never inject markup.

function inline(s: string, key = 0): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index))
    const t = m[0]
    const k = `${key}-${m.index}`
    if (t.startsWith('**')) out.push(<strong key={k} className="font-semibold text-ink">{t.slice(2, -2)}</strong>)
    else if (t.startsWith('`')) out.push(<code key={k} className="num rounded-[4px] border border-rule bg-well px-1 py-px text-[0.88em] text-ink">{t.slice(1, -1)}</code>)
    else out.push(<em key={k}>{t.slice(1, -1)}</em>)
    last = m.index + t.length
  }
  if (last < s.length) out.push(s.slice(last))
  return out
}

export function Markdown({ src }: { src: string }) {
  const lines = src.replace(/\r\n/g, '\n').split('\n')
  const blocks: ReactNode[] = []
  let i = 0
  while (i < lines.length) {
    const l = lines[i]
    if (!l.trim()) { i++; continue }
    const h = /^(#{1,4})\s+(.*)$/.exec(l)
    if (h) {
      const lvl = h[1].length
      blocks.push(lvl <= 2
        ? <h3 key={i} className="mt-6 text-[20px] font-semibold tracking-[-0.02em] text-ink first:mt-0">{inline(h[2])}</h3>
        : <h4 key={i} className="mt-5 text-[15px] font-semibold text-ink">{inline(h[2])}</h4>)
      i++
      continue
    }
    if (/^\s*\|/.test(l)) {
      const rows: string[][] = []
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        const cells = lines[i].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim())
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells)
        i++
      }
      const [head, ...body] = rows
      blocks.push(
        <div key={i} className="my-3 overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead><tr>{head.map((c, k) => <th key={k} scope="col" className={`anno border-b border-rule-2 py-2 pr-4 font-normal ${k ? 'text-right' : 'text-left'}`}>{inline(c)}</th>)}</tr></thead>
            <tbody>{body.map((r, j) => <tr key={j} className="border-b border-rule">{r.map((c, k) => <td key={k} className={`py-1.5 pr-4 ${k ? 'num text-right' : ''}`}>{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      )
      continue
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const items: string[] = []
      const ordered = /^\s*\d+\./.test(l)
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ''))
      const Tag = ordered ? 'ol' : 'ul'
      blocks.push(<Tag key={i} className={`my-2 flex flex-col gap-1 pl-5 ${ordered ? 'list-decimal' : 'list-[square]'} marker:text-mute`}>{items.map((t, k) => <li key={k}>{inline(t)}</li>)}</Tag>)
      continue
    }
    const para: string[] = []
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|\s*\||\s*([-*]|\d+\.)\s)/.test(lines[i])) para.push(lines[i++])
    blocks.push(<p key={i} className="my-2">{inline(para.join(' '))}</p>)
  }
  return <div className="text-[14px] leading-[1.6] text-ink-2">{blocks}</div>
}
