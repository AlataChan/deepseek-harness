// @vitest-environment jsdom
/** Specialist capability item and independent below-composer fallback menu rendering. */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SpecialistCapabilityItem, SpecialistFallbackMenu } from '../../src/client/CommerceChip.tsx'
import { zh, type CommerceKey } from '../../src/client/locales.ts'

afterEach(cleanup)

const t = (key: CommerceKey): string => zh[key]

describe('SpecialistCapabilityItem and SpecialistFallbackMenu', () => {
  it('renders SpecialistCapabilityItem as card and row and forwards inert NGO workspace requests', () => {
    const close = vi.fn()
    const open = vi.fn()
    const onRequestWorkspace = vi.fn()

    const { rerender } = render(
      <SpecialistCapabilityItem
        action="commerce"
        open={open}
        close={close}
        presentation="card"
        inert={false}
        onRequestWorkspace={onRequestWorkspace}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /电商助手/ }))
    expect(close).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(1)
    expect(onRequestWorkspace).not.toHaveBeenCalled()

    rerender(
      <SpecialistCapabilityItem
        action="ngo"
        open={open}
        close={close}
        presentation="card"
        inert
        onRequestWorkspace={onRequestWorkspace}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /公益项目助手/ }))
    expect(onRequestWorkspace).toHaveBeenCalledTimes(1)
  })

  it('opens and closes the fallback specialist menu and invokes both NGO and Commerce openers', () => {
    const openCommerce = vi.fn()
    const openNgo = vi.fn()
    const onRequestWorkspace = vi.fn()

    render(
      <SpecialistFallbackMenu
        inert
        onRequestWorkspace={onRequestWorkspace}
        openCommerce={openCommerce}
        openNgo={openNgo}
        t={t}
      />,
    )

    const trigger = screen.getByRole('button', { name: '专项助手' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')

    fireEvent.click(screen.getByRole('menuitem', { name: '电商助手' }))
    expect(openCommerce).toHaveBeenCalledTimes(1)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: '公益项目助手' }))
    expect(openNgo).toHaveBeenCalledTimes(1)
    expect(onRequestWorkspace).toHaveBeenCalledTimes(1)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })
})
