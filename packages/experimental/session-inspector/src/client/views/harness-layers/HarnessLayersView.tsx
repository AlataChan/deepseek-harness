/** Five-layer (+ Execution Host) localized diagnostic summary panel inside Session Inspector. */

import { useState, type ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionInspectorKey } from '../../locales.ts'
import type { HarnessLayerId, HarnessLayersSummary, LoopStageId } from './model.ts'
import css from '../inspector.module.css'

/** Inputs for the five-layer diagnostic summary presentation. */
export interface HarnessLayersViewProps extends PropsLocale<'session-inspector'> {
  readonly useLayersSummary: <R>(selector: (value: HarnessLayersSummary) => R) => R
  readonly loadOlder: () => Promise<void>
  readonly modeSelector?: ReactNode
}

const LAYER_TITLE_KEYS: Readonly<Record<HarnessLayerId, SessionInspectorKey>> = {
  prompt: 'layers.layer.prompt.title',
  context: 'layers.layer.context.title',
  harness: 'layers.layer.harness.title',
  loop: 'layers.layer.loop.title',
  graph: 'layers.layer.graph.title',
  host: 'layers.host.title',
}

const LAYER_DESC_KEYS: Readonly<Record<HarnessLayerId, SessionInspectorKey>> = {
  prompt: 'layers.layer.prompt.desc',
  context: 'layers.layer.context.desc',
  harness: 'layers.layer.harness.desc',
  loop: 'layers.layer.loop.desc',
  graph: 'layers.layer.graph.desc',
  host: 'layers.host.desc',
}

const STAGE_LABEL_KEYS: Readonly<Record<LoopStageId, SessionInspectorKey>> = {
  build_prompt: 'layers.stage.buildPrompt',
  call_model: 'layers.stage.callModel',
  approve: 'layers.stage.approve',
  run_tool: 'layers.stage.runTool',
  check: 'layers.stage.check',
  answer: 'layers.stage.answer',
}

/**
 * Render the five concentric harness layers (`Prompt`, `Context`, `Harness`, `Loop`, `Graph`)
 * framed inside the outer Execution Host ring, plus the per-turn loop stage pipeline.
 *
 * @param props - Reactive summary selector, pagination callback, mode selector, and translator.
 * @returns Localized diagnostic summary view.
 */
export function HarnessLayersView({ useLayersSummary, loadOlder, modeSelector, t }: HarnessLayersViewProps) {
  const summary = useLayersSummary(value => value)
  const [loadingOlder, setLoadingOlder] = useState(false)

  const handleLoadOlder = (): void => {
    if (loadingOlder || !summary.hasOlder) return
    setLoadingOlder(true)
    void loadOlder().finally(() => { setLoadingOlder(false) })
  }

  return (
    <div className={css.root} data-session-inspector-layers="">
      <div className={css.toolbar}>
        <span>{modeSelector ?? t('view.harnessLayers')}</span>
        <span className={css.layersCount} aria-label={t('layers.metrics.events')}>
          {t('layers.summary.eventCount', { count: summary.totalEvents })}
        </span>
        {summary.hasOlder && (
          <button type="button" disabled={loadingOlder} onClick={handleLoadOlder}>
            {t(loadingOlder ? 'table.loading' : 'table.older')}
          </button>
        )}
      </div>

      <div className={css.layersScroller}>
        <section className={css.hostRing} aria-label={t('layers.host.title')}>
          <header className={css.hostHeader}>
            <div className={css.hostTitleRow}>
              <span className={css.hostTitle}>{t(LAYER_TITLE_KEYS.host)}</span>
              <span className={css.layerBadge} data-active={summary.host.active ? 'true' : 'false'}>
                {t(summary.host.active ? 'layers.status.active' : 'layers.status.idle')}
              </span>
            </div>
            <p className={css.hostDesc}>{t(LAYER_DESC_KEYS.host)}</p>
            <div className={css.metricRow}>
              <span className={css.metricItem}>
                {t('layers.metrics.turns', { count: summary.turnCount })}
              </span>
              <span className={css.metricItem}>
                {t('layers.metrics.steps', { count: summary.stepCount })}
              </span>
              <span className={css.metricItem}>
                {t('layers.metrics.tools', { count: summary.toolCallCount })}
              </span>
              <span className={css.metricItem}>
                {t('layers.metrics.approvals', { count: summary.approvalCount })}
              </span>
            </div>
          </header>

          <div className={css.stageStrip} role="region" aria-label={t('layers.stages.title')}>
            <div className={css.sectionCaption}>{t('layers.stages.title')}</div>
            <ol className={css.stageList}>
              {summary.stages.map(stage => (
                <li
                  key={stage.id}
                  className={css.stageChip}
                  data-stage={stage.id}
                  data-status={stage.status}
                >
                  <span>{t(STAGE_LABEL_KEYS[stage.id])}</span>
                  <span className={css.stageCount}>{stage.count}</span>
                </li>
              ))}
            </ol>
          </div>

          <div className={css.layerStack} role="list" aria-label={t('layers.stack.title')}>
            {summary.layers.map((layer, index) => (
              <article
                key={layer.id}
                role="listitem"
                className={css.layerCard}
                data-layer={layer.id}
                data-active={layer.active ? 'true' : 'false'}
              >
                <div className={css.layerCardHeader}>
                  <span className={css.layerOrder}>{index + 1}</span>
                  <span className={css.layerName}>{t(LAYER_TITLE_KEYS[layer.id])}</span>
                  <span className={css.layerBadge} data-active={layer.count > 0 ? 'true' : 'false'}>
                    {t('layers.summary.eventCount', { count: layer.count })}
                  </span>
                </div>
                <p className={css.layerDesc}>{t(LAYER_DESC_KEYS[layer.id])}</p>
                {layer.recentSignals.length > 0 ? (
                  <ul className={css.signalList} aria-label={t('layers.signals.title')}>
                    {layer.recentSignals.map((signal, signalIndex) => (
                      <li key={`${layer.id}-${signalIndex}`} className={css.signalChip}>
                        {signal}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className={css.signalEmpty}>{t('layers.signals.empty')}</div>
                )}
              </article>
            ))}
          </div>

          {summary.host.recentSignals.length > 0 && (
            <div className={css.hostSignals}>
              <div className={css.sectionCaption}>{t('layers.host.signals')}</div>
              <ul className={css.signalList}>
                {summary.host.recentSignals.map((signal, index) => (
                  <li key={`host-${index}`} className={css.signalChip}>
                    {signal}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {summary.totalEvents === 0 && (
            <div className={css.empty}>{t('layers.empty')}</div>
          )}
        </section>
      </div>
    </div>
  )
}
