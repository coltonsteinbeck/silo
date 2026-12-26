/**
 * Tests for Command Index
 *
 * Tests that all commands are properly registered and exported.
 */

import { describe, test, expect, mock } from 'bun:test';
import { createCommands } from '../../commands';

describe('createCommands', () => {
  test('registers all expected commands', () => {
    const mockDb = {
      getUserMemories: mock(async () => []),
      storeUserMemory: mock(async () => ({})),
      deleteUserMemory: mock(async () => {})
    };

    const mockRegistry = {
      getTextProvider: mock(() => ({ name: 'test', isConfigured: () => true })),
      getImageProvider: mock(() => ({ name: 'test', isConfigured: () => true }))
    };

    const mockConfig = { providers: {}, features: {} };

    const mockAdminDb = {
      getServerConfig: mock(async () => null),
      setServerConfig: mock(async () => ({})),
      logAudit: mock(async () => {})
    };

    const mockPermissions = {
      checkPermission: mock(async () => ({ allowed: true }))
    };

    const commands = createCommands(
      mockDb as any,
      mockRegistry as any,
      mockConfig as any,
      mockAdminDb as any,
      mockPermissions as any
    );

    // Check for expected command names
    const expectedCommands = [
      'memory-view',
      'user-memory-set',
      'server-memory-set',
      'memory-clear',
      'draw',
      'video',
      'thread',
      'digest',
      'admin',
      'config',
      'mod',
      'analytics',
      'speak',
      'stopspeaking',
      'radio',
      'feedback',
      'help'
    ];

    expect([...commands.keys()].sort()).toEqual(expectedCommands.sort());
    for (const [name, cmd] of commands) {
      const json = cmd.data.toJSON();
      expect(json.name).toBe(name);
      expect(json.description.trim().length).toBeGreaterThan(0);
      if (['admin', 'analytics', 'config', 'mod'].includes(name))
        expect(json.dm_permission).toBe(false);
      if (name === 'admin') {
        const options = json.options?.map(option => option.name) ?? [];
        expect(options).not.toContain('safety-toggle');
        expect(options).not.toContain('safety-status');
      }
      if (name === 'stopspeaking') expect(json.options ?? []).toEqual([]);
      expect(typeof cmd.execute).toBe('function');
    }
  });
});
