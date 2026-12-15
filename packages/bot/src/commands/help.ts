import {
  ApplicationCommandOptionType,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction
} from 'discord.js';
import {
  communityMemoryCommand,
  saveCommunitySourceCommand
} from '../services/community-memory-discord';
import type { Command } from './types';

export function registeredCommandData(commands: Iterable<Command>) {
  return [
    ...Array.from(commands, command => command.data.toJSON()),
    communityMemoryCommand.toJSON(),
    saveCommunitySourceCommand.toJSON()
  ];
}

export class HelpCommand implements Command {
  constructor(private readonly commands: () => Iterable<Command>) {}

  public readonly data = new SlashCommandBuilder()
    .setName('help')
    .setDescription('Show available commands and what they do');

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const fields = registeredCommandData(this.commands()).map(command => {
      if (!('description' in command)) {
        return {
          name: command.name,
          value: 'Open a message’s Apps menu to save it to community memory.'
        };
      }
      const subcommands = (command.options ?? []).flatMap(option => {
        if (option.type === ApplicationCommandOptionType.Subcommand) return [option.name];
        if (option.type === ApplicationCommandOptionType.SubcommandGroup)
          return (option.options ?? []).map(child => `${option.name} ${child.name}`);
        return [];
      });
      return {
        name: `/${command.name}`,
        value: [command.description, subcommands.map(name => `\`${name}\``).join(' · ')]
          .filter(Boolean)
          .join('\n')
      };
    });
    await interaction.reply({
      embeds: [
        {
          title: 'Silo help',
          description:
            'Mention Silo to chat. Mention it with `recall: <words>` to find saved sources in this channel.\nWith Manage Server, use `/community-memory enroll-all` to enable eligible public channels. Members can opt out with `/community-memory consent enabled:false`.',
          fields
        }
      ],
      flags: MessageFlags.Ephemeral
    });
  }
}
