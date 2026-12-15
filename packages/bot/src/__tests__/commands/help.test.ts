import { expect, mock, test } from 'bun:test';
import { ApplicationCommandOptionType, ApplicationCommandType, MessageFlags } from 'discord.js';
import { createCommands } from '../../commands';
import { registeredCommandData } from '../../commands/help';

test('private help covers the registered commands, nested subcommands and message actions', async () => {
  const commands = createCommands({} as never, {} as never, {} as never, {} as never, {} as never);
  const reply = mock(
    async (_options: {
      embeds: { title: string; description: string; fields: { name: string; value: string }[] }[];
      flags: number;
    }) => {}
  );
  await commands.get('help')!.execute({ reply } as never);
  const { embeds, flags } = reply.mock.calls[0]![0];
  const embed = embeds[0]!;
  expect(flags).toBe(MessageFlags.Ephemeral);
  expect(embed.description).toContain('/community-memory enroll-all');
  expect(embed.description).toContain('consent enabled:false');
  const catalog = registeredCommandData(commands.values());
  expect(embed.fields).toHaveLength(catalog.length);
  expect(embed.fields.length).toBeLessThanOrEqual(25);
  expect(embed.fields.some(f => f.name === '/search')).toBe(false);
  expect(
    embed.title.length +
      embed.description.length +
      embed.fields.reduce((size, f) => size + f.name.length + f.value.length, 0)
  ).toBeLessThanOrEqual(6000);
  for (const command of catalog) {
    const field = embed.fields.find(
      f =>
        f.name ===
        (command.type === ApplicationCommandType.Message ? command.name : '/' + command.name)
    );
    expect(field).toBeDefined();
    expect(field!.value.length).toBeLessThanOrEqual(1024);
    for (const option of 'options' in command ? (command.options ?? []) : []) {
      if (option.type === ApplicationCommandOptionType.Subcommand)
        expect(field!.value).toContain(`\`${option.name}\``);
      if (option.type === ApplicationCommandOptionType.SubcommandGroup)
        for (const child of option.options ?? [])
          expect(field!.value).toContain(`\`${option.name} ${child.name}\``);
    }
  }
});
