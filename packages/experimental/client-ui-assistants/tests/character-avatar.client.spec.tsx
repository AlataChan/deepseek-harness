// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { AvatarPicker, EntityAvatar } from '../src/client/EntityAvatar.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)
const t = makeTranslate(zh)

it('keeps automatic people portraits stable across profile renaming and preserves initials', () => {
  const view = render(<EntityAvatar name="社区助理" identity="assistant-1" />)
  const character = view.container.querySelector('img')?.getAttribute('data-character')
  expect(character).toBeTruthy()
  view.rerender(<EntityAvatar name="新名字" identity="assistant-1" />)
  expect(view.container.querySelector('img')?.getAttribute('data-character')).toBe(character)
  view.rerender(<EntityAvatar name="社区助理" avatar="" />)
  expect(view.container.textContent).toBe('社区')
  view.rerender(<EntityAvatar name="👩‍💻" avatar="initials" />)
  expect(view.container.textContent).toBe('👩‍💻')
  view.rerender(<EntityAvatar name="Jane Smith" avatar="https://example.invalid/avatar.png" />)
  expect(view.container.textContent).toBe('JS')
})

it('offers six people and maps earlier robots to the matching saved portrait', () => {
  const change = vi.fn()
  const view = render(<AvatarPicker name="Jane" value="character:auto" onChange={change} t={t} />)
  const people = screen.getByRole('group', { name: zh.avatarPeople })
  expect(within(people).getAllByRole('radio')).toHaveLength(6)
  expect((screen.getByRole('radio', { name: zh.avatarAutomatic }) as HTMLInputElement).checked).toBe(true)
  fireEvent.click(within(people).getByRole('radio', { name: zh.avatarPortraitGlasses }))
  expect(change).toHaveBeenCalledWith('character:glasses')
  view.rerender(<AvatarPicker name="New name" value="character:bot-wink" onChange={change} t={t} />)
  expect((screen.getByRole('radio', { name: zh.avatarPortraitGlasses }) as HTMLInputElement).checked).toBe(true)
  expect(view.container.querySelector('[data-character="glasses"]')).not.toBeNull()
})

it('keeps the same portrait group across a team rename and varies the group by identity', () => {
  const view = render(<EntityAvatar name="Community Team" identity="team-1" avatar="character:sea-whale" team />)
  const faces = () => [...view.container.querySelectorAll('[data-team-badge="orbit"] img')]
    .map(image => image.getAttribute('data-badge-face'))
  const first = faces()
  expect(new Set(first).size).toBe(5)
  expect(view.container.querySelectorAll('[data-avatar="icon:team"] [data-badge-position="center"]')).toHaveLength(1)
  view.rerender(<EntityAvatar name="Renamed Team" identity="team-1" avatar="icon:team" team small />)
  expect(faces()).toEqual(first)
  view.rerender(<EntityAvatar name="Renamed Team" identity="team-2" avatar="icon:team" team />)
  expect(faces()).not.toEqual(first)
})

it('retains a saved legacy icon as a selected option until another avatar is chosen', () => {
  render(<AvatarPicker name="Jane" value="icon:document" onChange={vi.fn()} t={t} />)
  expect((screen.getByRole('radio', { name: '已保存的图标' }) as HTMLInputElement).checked).toBe(true)
  expect(document.querySelector('[data-avatar="icon:document"] svg')).not.toBeNull()
  expect(screen.getAllByRole('radio')).toHaveLength(9)
})

it('disables all character choices and keeps separate pickers in independent radio groups', () => {
  render(
    <>
      <AvatarPicker name="A" value="character:auto" onChange={vi.fn()} t={t} disabled />
      <AvatarPicker name="B" value="character:bot-wink" onChange={vi.fn()} t={t} />
    </>,
  )
  const groups = screen.getAllByRole('group', { name: '头像' })
  const [firstGroup, secondGroup] = groups
  if (!firstGroup || !secondGroup) throw new Error('Expected two avatar pickers')
  const first = within(firstGroup).getAllByRole('radio') as HTMLInputElement[]
  const second = within(secondGroup).getAllByRole('radio') as HTMLInputElement[]
  expect(first.every(input => input.matches(':disabled'))).toBe(true)
  expect(second.every(input => !input.matches(':disabled'))).toBe(true)
  expect(first[0]?.name).not.toBe(second[0]?.name)
})

it.each([
  ['sea-jelly', 'bob', zh.avatarPortraitBob],
  ['sea-crab', 'curl', zh.avatarPortraitCurl],
  ['bot-bunny', 'suit', zh.avatarPortraitSuit],
  ['bot-wink', 'glasses', zh.avatarPortraitGlasses],
  ['bot-reader', 'glasses', zh.avatarPortraitGlasses],
])('renders saved %s selections with the replacement portrait and a selected picker option', (previous, current, label) => {
  const view = render(<AvatarPicker name="Existing assistant" value={`character:${previous}`} onChange={vi.fn()} t={t} />)
  expect((screen.getByRole('radio', { name: label }) as HTMLInputElement).checked).toBe(true)
  expect(view.container.querySelector(`[data-character="${current}"]`)?.getAttribute('src')).toMatch(/(?:^data:image\/webp;base64,|team-room-portrait-.*\.webp)/)
})

it('offers six distinct local portraits and an automatic preview', () => {
  const view = render(<AvatarPicker name="Assistant" value="character:auto" onChange={vi.fn()} t={t} />)
  const images = Array.from(view.container.querySelectorAll('img'))
  expect(images).toHaveLength(7)
  expect(new Set(images.map(image => image.src)).size).toBe(6)
  expect(images.every(image => /data:image\/webp;|team-room-portrait-/.test(image.src) && image.alt === '')).toBe(true)
})
