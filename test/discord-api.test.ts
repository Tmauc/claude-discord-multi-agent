import { describe, expect, test } from 'bun:test'
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  GatewayIntentBits,
  Partials,
  PermissionFlagsBits,
} from 'discord.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

describe('dependency API surface used by server.ts, orchestrator.ts, and scripts/', () => {
  test('discord.js exports, enums, builders, and Client methods exist', () => {
    expect(typeof Client).toBe('function')
    expect(GatewayIntentBits.DirectMessages).toBeDefined()
    expect(GatewayIntentBits.Guilds).toBeDefined()
    expect(GatewayIntentBits.GuildMessages).toBeDefined()
    expect(GatewayIntentBits.GuildMembers).toBeDefined()
    expect(GatewayIntentBits.MessageContent).toBeDefined()
    expect(Partials.Channel).toBeDefined()
    expect(ChannelType.DM).toBe(1)
    expect(ChannelType.GuildText).toBe(0)
    expect(ChannelType.GuildCategory).toBe(4)

    for (const bit of [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.SendMessagesInThreads,
      PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.AttachFiles,
      PermissionFlagsBits.AddReactions,
      PermissionFlagsBits.UseExternalEmojis,
      PermissionFlagsBits.ManageMessages,
      PermissionFlagsBits.ManageChannels,
    ]) {
      expect(typeof bit).toBe('bigint')
    }

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId('perm:more:abcde').setLabel('See more').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('perm:allow:abcde').setLabel('Allow').setEmoji('✅').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('perm:deny:abcde').setLabel('Deny').setEmoji('❌').setStyle(ButtonStyle.Danger),
    )
    const json = row.toJSON()
    expect(json.components).toHaveLength(3)

    const c = new Client({
      intents: [GatewayIntentBits.Guilds],
      partials: [Partials.Channel],
    })
    expect(typeof c.login).toBe('function')
    expect(typeof c.destroy).toBe('function')
    expect(typeof c.channels.fetch).toBe('function')
    expect(typeof c.users.fetch).toBe('function')
    expect(c.rest).toBeDefined()
    c.destroy()
  })

  test('@modelcontextprotocol/sdk and zod surface used by server.ts exist', () => {
    expect(typeof Server).toBe('function')
    expect(typeof StdioServerTransport).toBe('function')
    expect(ListToolsRequestSchema).toBeDefined()
    expect(CallToolRequestSchema).toBeDefined()
    const schema = z.object({
      method: z.literal('notifications/claude/channel/permission_request'),
      params: z.object({ request_id: z.string() }),
    })
    expect(schema.parse({
      method: 'notifications/claude/channel/permission_request',
      params: { request_id: 'abcde' },
    }).params.request_id).toBe('abcde')
  })
})
