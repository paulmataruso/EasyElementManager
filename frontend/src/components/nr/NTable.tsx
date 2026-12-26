// A plain table that stacks each row into labelled pairs on narrow screens (owned by nr-b; styles in nr-net.css).
import React from 'react'

export type NCol<T> = { key: string; label: string; num?: boolean; right?: boolean; render: (r: T) => React.ReactNode }

export function NTable<T>({ cols, rows, rowKey, empty, label }: {
  cols: NCol<T>[]; rows: T[]; rowKey: (r: T) => string; empty?: React.ReactNode; label?: string
}) {
  if (!rows.length) return empty ? <div className="nrn-none">{empty}</div> : null
  return (
    <div className="table-wrap nrn-wrap">
      <table className="t nrn-t" aria-label={label}>
        <thead>
          <tr>{cols.map((c) => <th key={c.key} className={c.num ? 'num' : c.right ? 'right' : ''}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={rowKey(r)}>
              {cols.map((c) => (
                <td key={c.key} data-label={c.label} className={c.num ? 'num' : c.right ? 'right nrn-act' : ''}>{c.render(r)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
