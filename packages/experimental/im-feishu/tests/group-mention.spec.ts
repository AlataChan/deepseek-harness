/** Group admission is one registered chat and the exact bound bot mention. */
import { describe, expect, it } from 'vitest'
import { classifyGroupMention, groupIntakeDecision, stripBoundBotMention, type RegisteredGroupRoute } from '../src/group-mention.ts'
import type { IncomingImMessage } from '../src/types.ts'

const route: RegisteredGroupRoute = {
  appId: 'app', tenantId: 'tenant-a', chatId: 'oc_group', botOpenId: 'ou_bot',
  operatorId: 'op', targetTenantId: 'tenant-a',
}

function message(overrides: Partial<IncomingImMessage> = {}): IncomingImMessage {
  return {
    provider: 'feishu', appId: 'app', tenantId: 'tenant-a', chatId: 'oc_group', senderId: 'ou_owner',
    eventId: 'evt', messageId: 'om', createTime: 1, chatType: 'group', text: '帮我看看',
    ...overrides,
  }
}

describe('group mention intake', () => {
  it('admits only the bound bot mention in the registered group', () => {
    expect(classifyGroupMention([{ key: '@_user_1', openId: 'ou_bot' }], 'ou_bot')).toBe('bound-bot')
    expect(groupIntakeDecision(message({ mentions: [{ key: '@_user_1', openId: 'ou_bot' }] }), route)).toBe('admit')
    expect(groupIntakeDecision(message({ chatType: 'p2p', chatId: 'oc_dm' }), route)).toBe('private')
  })

  it('ignores broadcast, another bot, chatter, and a different group', () => {
    expect(classifyGroupMention([{ key: '@_all', name: '所有人' }, { key: '@_user_1', openId: 'ou_bot' }], 'ou_bot')).toBe('all')
    expect(classifyGroupMention([{ key: '@_user_2', openId: 'ou_other' }], 'ou_bot')).toBe('other')
    const chatter = message({ text: '@文书组 帮我看看' })
    expect(chatter.mentions).toBeUndefined()
    expect(classifyGroupMention(chatter.mentions ?? [], 'ou_bot')).toBe('chatter')
    expect(groupIntakeDecision(chatter, route)).toBe('ignore')
    expect(groupIntakeDecision(message({ mentions: [{ key: '@_all', name: '所有人' }] }), route)).toBe('ignore')
    expect(groupIntakeDecision(message({ chatId: 'oc_other', mentions: [{ key: '@_user_1', openId: 'ou_bot' }] }), route)).toBe('ignore')
    expect(groupIntakeDecision(message({ mentions: [{ key: '@_user_1', openId: 'ou_bot' }] }), undefined)).toBe('ignore')
  })

  it('strips verified bound-bot placeholders and leading separators while keeping non-bot mentions and unverified text intact', () => {
    const bot = [{ key: '@_user_1', name: '文书组', openId: 'ou_bot' }]
    expect(stripBoundBotMention('@_user_1 状态', bot, 'ou_bot')).toBe('状态')
    expect(stripBoundBotMention('@_user_1，帮我看看青禾申报还缺什么', bot, 'ou_bot')).toBe('帮我看看青禾申报还缺什么')
    expect(stripBoundBotMention('@_user_1: 新建 月报整理', bot, 'ou_bot')).toBe('新建 月报整理')
    expect(stripBoundBotMention('@_user_1 继续 task-1', bot, 'ou_bot')).toBe('继续 task-1')
    expect(stripBoundBotMention('@_user_1 答复 task-1 补充说明', bot, 'ou_bot')).toBe('答复 task-1 补充说明')
    expect(stripBoundBotMention('@_user_1 im-op:status', bot, 'ou_bot')).toBe('im-op:status')
    expect(stripBoundBotMention('@_user_1 你好', bot, 'ou_bot')).toBe('你好')
    expect(stripBoundBotMention('@_user_1 第1个', bot, 'ou_bot')).toBe('第1个')
    expect(stripBoundBotMention('@_user_1 1', bot, 'ou_bot')).toBe('1')
    expect(stripBoundBotMention('请帮我看看 @_user_1 申报材料', bot, 'ou_bot')).toBe('请帮我看看 申报材料')
    expect(stripBoundBotMention('@_user_1 - 帮我看看', bot, 'ou_bot')).toBe('帮我看看')
    expect(stripBoundBotMention('@_user_1 -100', bot, 'ou_bot')).toBe('-100')
    // Idempotent across transport + ingress passes.
    const once = stripBoundBotMention('@_user_1，新建 月报整理', bot, 'ou_bot')
    expect(stripBoundBotMention(once, bot, 'ou_bot')).toBe('新建 月报整理')
    // Non-bot colleague mention stays intact.
    expect(stripBoundBotMention('@_user_1 @_user_2 帮我看看', [
      { key: '@_user_1', openId: 'ou_bot' },
      { key: '@_user_2', openId: 'ou_colleague' },
    ], 'ou_bot')).toBe('@_user_2 帮我看看')
    // Broadcast, other-bot, and plain-text chatter are never modified.
    expect(stripBoundBotMention('@_all @_user_1 状态', [
      { key: '@_all', name: '所有人' },
      { key: '@_user_1', openId: 'ou_bot' },
    ], 'ou_bot')).toBe('@_all @_user_1 状态')
    expect(stripBoundBotMention('@_user_1 状态', [{ key: '@_user_1', openId: 'ou_other' }], 'ou_bot')).toBe('@_user_1 状态')
    expect(stripBoundBotMention('@文书组 状态', undefined, 'ou_bot')).toBe('@文书组 状态')
  })
})
