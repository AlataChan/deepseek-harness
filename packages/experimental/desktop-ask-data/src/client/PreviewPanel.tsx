/**
 * Table schema and bounded sample preview for the selected ask-data source.
 */

import { useEffect, useState } from 'react'
import clsx from 'clsx'
import type { AskDataKey } from './locales.ts'
import css from './DataSourcePage.module.css'

/** One cell value in a bounded sample row. */
export type PreviewCell = string | number | null

/** One imported or stored table as shown in preview. */
export interface PreviewTable {
  readonly name: string
  readonly rowCount: number
  readonly columns: readonly string[]
  readonly sampleRows?: readonly (readonly PreviewCell[])[]
}

/** Preview panel props. */
export interface PreviewPanelProps {
  tables: readonly PreviewTable[]
  warnings: readonly string[]
  note?: string
  showLimits?: boolean
  t: (key: AskDataKey) => string
  warningText: (id: string) => string
}

/**
 * Render real table schema, bounded sample rows when available, and import warnings.
 * @param props - preview rows, warnings, and localized labels.
 * @returns the preview block.
 */
export function PreviewPanel({
  tables, warnings, note, showLimits = false, t, warningText,
}: PreviewPanelProps) {
  const [activeIndex, setActiveIndex] = useState(0)

  useEffect(() => {
    setActiveIndex(0)
  }, [tables])

  const totalRows = tables.reduce((sum, table) => sum + table.rowCount, 0)
  const activeTable = tables[activeIndex] ?? tables[0]
  const summaryText = t('inspectorTablesSummary')
    .replace('{tables}', String(tables.length))
    .replace('{rows}', totalRows.toLocaleString())

  return (
    <section className={css.previewBody}>
      {showLimits ? <p className={css.limits}>{t('previewLimits')}</p> : null}
      {warnings.length > 0 ? (
        <div className={css.calloutWarn} role="note">
          {warnings.map(id => (
            <div key={id}>
              {t('importWarningPrefix')}
              {warningText(id)}
            </div>
          ))}
        </div>
      ) : null}
      {tables.length > 0 ? (
        <>
          <div className={clsx(css.previewSummary, css.tabular)}>
            <span>{summaryText}</span>
            {note !== undefined && note !== '' ? <span>{` · ${note}`}</span> : null}
          </div>
          {tables.length > 1 ? (
            <div className={css.sheetTabs} role="tablist" aria-label={t('tables')}>
              {tables.map((table, index) => (
                <button
                  key={table.name}
                  type="button"
                  role="tab"
                  aria-selected={index === activeIndex}
                  className={clsx(css.sheetTab, index === activeIndex && css.sheetTabActive)}
                  onClick={() => { setActiveIndex(index) }}
                >
                  <span>{table.name}</span>
                  <span className={clsx(css.sheetTabCount, css.tabular)}>
                    {`${table.rowCount.toLocaleString()} ${t('rows')}`}
                  </span>
                </button>
              ))}
            </div>
          ) : null}
          {activeTable !== undefined && activeTable.columns.length > 0 ? (
            <div className={css.miniTableWrap}>
              <table className={clsx(css.miniTable, css.tabular)}>
                <thead>
                  <tr>
                    {activeTable.columns.map(column => (
                      <th key={column} title={column}>{column}</th>
                    ))}
                  </tr>
                </thead>
                {activeTable.sampleRows !== undefined && activeTable.sampleRows.length > 0 ? (
                  <tbody>
                    {activeTable.sampleRows.map((row, rowIndex) => (
                      <tr key={rowIndex}>
                        {activeTable.columns.map((column, colIndex) => {
                          const cell = row[colIndex]
                          const text = cell === null || cell === undefined || cell === ''
                            ? t('sampleNull')
                            : String(cell)
                          return <td key={column} title={text}>{text}</td>
                        })}
                      </tr>
                    ))}
                  </tbody>
                ) : null}
              </table>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  )
}
