import { RateLimiter } from '@silo/core';

const aiCommands = new Set([
  'digest',
  'draw',
  'search',
  'speak',
  'thread',
  'video',
  'user-memory-set',
  'server-memory-set'
]);

export class AssistantAdmission {
  private users: RateLimiter;
  private guilds: RateLimiter;

  constructor(perUser: number, perGuild: number) {
    this.users = new RateLimiter(perUser);
    this.guilds = new RateLimiter(perGuild);
  }

  hasCapacity(userId: string, guildId: string): boolean {
    return this.users.hasCapacity(userId) && this.guilds.hasCapacity(guildId);
  }

  allowMessage(userId: string, guildId: string): boolean {
    return (
      this.guilds.hasCapacity(guildId) &&
      this.users.check(userId).allowed &&
      this.guilds.check(guildId).allowed
    );
  }

  allowCommand(command: string, guildId: string): boolean {
    return !aiCommands.has(command) || this.guilds.check(guildId).allowed;
  }
}
