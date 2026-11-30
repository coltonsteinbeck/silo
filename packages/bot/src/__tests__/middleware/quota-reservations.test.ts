/**
 * Tests for Quota Middleware
 *
 * Tests role-based limits, estimate tuning, and atomic reservations.
 * Note: Full integration tests would require a database connection.
 */

import { describe, test, expect, mock, beforeEach, spyOn } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QuotaMiddleware } from '../../middleware/quota';
import { ProviderQuotaJournal } from '../../middleware/provider-quota-journal';
import { openLocalQuotaJournal } from '../../database/local-quota-journal';
import { createTimedAbortSignal } from '../../runtime/abort-signals';
import { ImageModelRejectedBeforeGenerationError } from '../../providers/image-rejection';

describe('QuotaMiddleware', () => {
  let mockAdminDb: any;
  let mockPermissions: any;

  beforeEach(() => {
    mockAdminDb = {
      getUserDailyUsage: mock(async () => ({
        textTokens: 0,
        images: 0,
        voiceMinutes: 0,
        visionTokens: 0,
        videoTokens: 0
      })),
      getRoleTierQuota: mock(async () => ({
        textTokens: 5000,
        images: 1,
        voiceMinutes: 0,
        visionTokens: 1000,
        videoTokens: 4
      })),
      reserveQuotaUsage: mock(async (request: any) => ({
        idempotencyKey: request.idempotencyKey,
        status: 'reserved',
        allowed: true,
        reason: null,
        requestedAmount: request.requestedAmount,
        reservedAmount: request.requestedAmount,
        actualAmount: null,
        remaining: 4000,
        userLimit: 5000,
        guildLimit: 50000,
        usageDate: '2026-08-14',
        quotaExempt: false,
        idempotent: false
      })),
      markQuotaUsageAttempted: mock(async (idempotencyKey: string) => ({
        idempotencyKey,
        status: 'attempted',
        reservedAmount: 1000,
        actualAmount: null,
        usageDate: '2026-08-14',
        idempotent: false
      })),
      cancelUndispatchedQuotaUsage: mock(async (_key: string) => {}),
      recoverUnstartedProviderQuota: mock(async (_key: string) => true),
      settleAuthorizedProviderQuota: mock(async () => 'settled' as const),
      recordQuotaUsageActual: mock(async (_idempotencyKey: string, _actualAmount: number) => {}),
      commitQuotaUsage: mock(async (idempotencyKey: string, actualAmount: number) => ({
        idempotencyKey,
        status: 'committed',
        reservedAmount: 1000,
        actualAmount,
        usageDate: '2026-08-14',
        idempotent: false
      })),
      releaseQuotaUsage: mock(async (idempotencyKey: string) => ({
        idempotencyKey,
        status: 'released',
        reservedAmount: 1000,
        actualAmount: null,
        usageDate: '2026-08-14',
        idempotent: false
      })),
      releaseRejectedImageQuotaUsage: mock(async (idempotencyKey: string) => ({
        idempotencyKey,
        status: 'released',
        reservedAmount: 1,
        actualAmount: null,
        usageDate: '2026-08-14',
        idempotent: false
      })),
      logQuotaAccuracy: mock(async () => {}),
      getQuotaAccuracyStats: mock(async () => ({ avgRatio: null, sampleCount: 0, stdDev: null })),
      markUserForResetNotification: mock(async () => {}),
      getGuildDailyUsage: mock(async () => null),
      getGuildQuota: mock(async () => null)
    };

    mockPermissions = {
      getUserRoleTier: mock(async () => 'member')
    };
  });

  test('recovers an unjournaled attempt when cancellation arrives before dispatch', async () => {
    const controller = new AbortController();
    const mark = mockAdminDb.markQuotaUsageAttempted;
    mockAdminDb.markQuotaUsageAttempted = async (key: string) => {
      controller.abort();
      return mark(key);
    };
    const execute = mock(async () => 'unused');
    const quota = new QuotaMiddleware(mockAdminDb, mockPermissions);
    await expect(
      quota.executeReserved({
        operationKey: 'pre-dispatch-cancel',
        guildId: 'guild',
        userId: 'member',
        member: { id: 'member' } as never,
        usageType: 'images',
        requestedAmount: 1,
        signal: controller.signal,
        execute,
        getActualAmount: () => 1
      })
    ).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    expect(mockAdminDb.cancelUndispatchedQuotaUsage).toHaveBeenCalledWith('pre-dispatch-cancel');
  });

  test.each(['images', 'text_tokens', 'vision_tokens', 'video_tokens'] as const)(
    'settles a marked %s attempt cancelled before journal authorization',
    async usageType => {
      const controller = new AbortController();
      const mark = mockAdminDb.markQuotaUsageAttempted;
      mockAdminDb.markQuotaUsageAttempted = async (key: string) => {
        controller.abort();
        return mark(key);
      };
      const journal = {
        prepare: mock(async () => {}),
        beginStart: mock(),
        authorizeStart: mock(),
        cancelStart: mock(),
        acknowledge: mock(),
        finish: mock()
      };
      const execute = mock(async () => 'unused');
      const quota = new QuotaMiddleware(mockAdminDb, mockPermissions, journal as never);
      await expect(
        quota.executeReserved({
          operationKey: 'marked-cancel',
          guildId: 'guild',
          userId: 'member',
          member: { id: 'member' } as never,
          usageType,
          requestedAmount: 1,
          signal: controller.signal,
          execute,
          getActualAmount: () => 1
        })
      ).rejects.toThrow();
      expect(journal.beginStart).toHaveBeenCalledWith('marked-cancel');
      expect(journal.authorizeStart).not.toHaveBeenCalled();
      expect(journal.cancelStart).toHaveBeenCalledWith('marked-cancel');
      expect(mockAdminDb.recoverUnstartedProviderQuota).toHaveBeenCalledWith('marked-cancel');
      expect(execute).not.toHaveBeenCalled();
    }
  );

  describe('construction', () => {
    test('instantiates with admin database and permission manager', () => {
      const mockAdminDb = {} as any;
      const mockPermissions = {} as any;

      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      expect(middleware).toBeDefined();
      expect(middleware).toBeInstanceOf(QuotaMiddleware);
    });
  });

  describe('estimateResponseTokensWithCap', () => {
    test('uses default multiplier when no accuracy data exists', async () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      const estimate = await middleware.estimateResponseTokensWithCap(500, 4000);

      // Default: input * 0.3 + 150 base = 500 * 0.3 + 150 = 300
      expect(estimate).toBe(300);
    });

    test('clamps estimate to minimum of 50 tokens', async () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      const estimate = await middleware.estimateResponseTokensWithCap(0, 4000);

      expect(estimate).toBeGreaterThanOrEqual(50);
    });

    test('clamps estimate to maximum of 4000 tokens', async () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      const estimate = await middleware.estimateResponseTokensWithCap(100000, 4000);

      expect(estimate).toBeLessThanOrEqual(4000);
    });

    test('caps estimate to the configured response token ceiling', async () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      const estimate = await middleware.estimateResponseTokensWithCap(5000, 400);

      expect(estimate).toBe(400);
    });

    test('respects a very small remaining token budget', async () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      const estimate = await middleware.estimateResponseTokensWithCap(5000, 17);

      expect(estimate).toBe(17);
    });

    test('uses accuracy stats when sample count >= 10', async () => {
      mockAdminDb.getQuotaAccuracyStats = mock(async () => ({
        avgRatio: 0.5,
        sampleCount: 15,
        stdDev: 0.1
      }));

      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      const estimate = await middleware.estimateResponseTokensWithCap(500, 4000);

      // With 0.5 ratio: 500 * 0.5 + 150 = 400
      expect(estimate).toBe(400);
    });
  });

  describe('atomic reservation lifecycle', () => {
    test('returns successful paid output when recording actual usage fails', async () => {
      mockAdminDb.recordQuotaUsageActual.mockRejectedValue(new Error('Database unavailable'));
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      const provider = mock(async () => ({ content: 'Paid answer' }));
      const result = await middleware.executeReserved({
        operationKey: 'message:recording-failure',
        guildId: 'guild1',
        userId: 'user1',
        member: { id: 'user1' } as any,
        usageType: 'text_tokens',
        requestedAmount: 500,
        minimumAmount: 1,
        execute: provider,
        getActualAmount: () => 73
      });
      expect(result).toMatchObject({
        allowed: true,
        value: { content: 'Paid answer' },
        commit: null,
        settlementPending: true
      });
      expect(provider).toHaveBeenCalledTimes(1);
      expect(mockAdminDb.commitQuotaUsage).not.toHaveBeenCalled();
      expect(mockAdminDb.releaseQuotaUsage).not.toHaveBeenCalled();
    });

    test('database insufficient_quota denial explains the daily limit', async () => {
      mockAdminDb.reserveQuotaUsage.mockResolvedValue({
        allowed: false,
        reason: 'insufficient_quota',
        status: 'released'
      });
      const result = await new QuotaMiddleware(mockAdminDb, mockPermissions).reserveQuota({
        operationKey: 'message:denied',
        guildId: 'guild1',
        userId: 'user1',
        member: { id: 'user1' } as any,
        usageType: 'text_tokens',
        requestedAmount: 500,
        minimumAmount: 1
      });
      expect(result).toMatchObject({
        allowed: false,
        reason: "You've reached your daily text token limit. Resets at midnight ET."
      });
    });
    test.each([
      [1, 0, 10, 0, 'unavailable for your role'],
      [2, 1, 10, 1, 'your full daily allowance is 1'],
      [2, 5, 1, 1, "server's full daily allowance is 1"],
      [2, 5, 10, 1, 'only 1 remain under the daily limits']
    ])(
      'explains unaffordable image request using existing quota metadata',
      async (requestedAmount, userLimit, guildLimit, remaining, expected) => {
        mockAdminDb.reserveQuotaUsage.mockResolvedValue({
          allowed: false,
          reason: 'insufficient_quota',
          status: 'released',
          remaining,
          userLimit,
          guildLimit
        });
        const result = await new QuotaMiddleware(mockAdminDb, mockPermissions).reserveQuota({
          operationKey: 'image:denied',
          guildId: 'guild1',
          userId: 'user1',
          member: { id: 'user1' } as any,
          usageType: 'images',
          requestedAmount,
          minimumAmount: requestedAmount
        });
        expect(result.allowed).toBe(false);
        if (!result.allowed) {
          expect(result.reason).toContain(expected);
          expect(result.reason).not.toContain('Resets at midnight');
        }
      }
    );
    test.each(['images', 'text_tokens'] as const)(
      'recovers %s without dispatch when durable authorization runs past its deadline',
      async usageType => {
        const directory = mkdtempSync(join(tmpdir(), 'silo-provider-deadline-'));
        const execute = mock(async () => ({ usage: 1 }));
        const key = 'quota:deadline-after-authorization';
        const journal = new ProviderQuotaJournal(
          mockAdminDb,
          'app',
          async () => 'fixture-database',
          directory
        );
        try {
          await journal.prepare();
          const authorize = journal.authorizeStart.bind(journal);
          const authorizeAndDelay = spyOn(journal, 'authorizeStart').mockImplementation(
            requestKey => {
              authorize(requestKey);
              Bun.sleepSync(180);
            }
          );
          const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions, journal);

          await expect(
            middleware.executeReserved({
              operationKey: key,
              guildId: 'guild1',
              userId: 'user1',
              member: { id: 'user1' } as never,
              usageType,
              requestedAmount: 1,
              signal: createTimedAbortSignal(120),
              execute,
              getActualAmount: value => value.usage
            })
          ).rejects.toThrow('Provider request deadline exceeded');
          await journal.flush();

          expect(authorizeAndDelay).toHaveBeenCalledWith(key);
          expect(execute).not.toHaveBeenCalled();
          expect(mockAdminDb.recoverUnstartedProviderQuota).toHaveBeenCalledWith(key);
          expect(mockAdminDb.settleAuthorizedProviderQuota).not.toHaveBeenCalled();
          const name = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
          const db = openLocalQuotaJournal(join(directory, name));
          try {
            expect(db.query('SELECT key FROM authorized_starts').all()).toEqual([]);
          } finally {
            db.close();
          }
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }
    );

    test('retries a known cancellation after both settlement stores recover', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'silo-provider-cancellation-'));
      const journal = new ProviderQuotaJournal(
        mockAdminDb,
        'app',
        async () => 'fixture-database',
        directory
      );
      const execute = mock(async () => ({ usage: 1 }));
      const key = 'quota:unsent';
      mockAdminDb.recoverUnstartedProviderQuota.mockResolvedValue(false);
      try {
        await journal.prepare();
        const name = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
        const db = openLocalQuotaJournal(join(directory, name));
        try {
          const authorize = journal.authorizeStart.bind(journal);
          spyOn(journal, 'authorizeStart').mockImplementation(requestKey => {
            authorize(requestKey);
            db.exec(`CREATE TRIGGER reject_cancellation BEFORE INSERT ON starts
              BEGIN SELECT RAISE(FAIL, 'fixture journal unavailable'); END`);
            Bun.sleepSync(180);
          });
          const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions, journal);
          await expect(
            middleware.executeReserved({
              operationKey: key,
              guildId: 'guild1',
              userId: 'user1',
              member: { id: 'user1' } as never,
              usageType: 'text_tokens',
              requestedAmount: 1200,
              signal: createTimedAbortSignal(120),
              execute,
              getActualAmount: value => value.usage
            })
          ).rejects.toThrow('Provider request deadline exceeded');
          const afterExpiry = Date.now() + 3 * 60 * 60 * 1000;
          await journal.flush(afterExpiry);
          expect(execute).not.toHaveBeenCalled();
          expect(db.query('SELECT key FROM authorized_starts').all()).toEqual([{ key }]);
          expect(mockAdminDb.settleAuthorizedProviderQuota).not.toHaveBeenCalled();

          db.exec('DROP TRIGGER reject_cancellation');
          mockAdminDb.recoverUnstartedProviderQuota.mockResolvedValue(true);
          await journal.flush(afterExpiry);
          expect(mockAdminDb.recoverUnstartedProviderQuota).toHaveBeenCalledWith(key);
          expect(db.query('SELECT key FROM authorized_starts').all()).toEqual([]);
          expect(db.query('SELECT key FROM starts').all()).toEqual([]);
          expect(mockAdminDb.settleAuthorizedProviderQuota).not.toHaveBeenCalled();
        } finally {
          db.close();
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    test('does not execute paid work for a duplicate still-reserved operation', async () => {
      mockAdminDb.reserveQuotaUsage = mock(async () => ({
        idempotencyKey: 'discord:duplicate:search',
        status: 'reserved',
        allowed: false,
        reason: 'idempotency_key_already_reserved',
        requestedAmount: 500,
        reservedAmount: 500,
        remaining: 4000,
        userLimit: 5000,
        guildLimit: 50000,
        usageDate: '2026-08-14',
        quotaExempt: false
      }));
      const provider = mock(async () => ({ content: 'must not run' }));
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);

      const result = await middleware.executeReserved({
        operationKey: 'discord:duplicate:search',
        guildId: 'guild1',
        userId: 'user1',
        member: { id: 'user1' } as any,
        usageType: 'text_tokens',
        requestedAmount: 500,
        minimumAmount: 1,
        execute: provider,
        getActualAmount: () => 1
      });

      expect(result).toMatchObject({
        allowed: false,
        reason: 'This request is already being processed or has already completed.'
      });
      expect(provider).not.toHaveBeenCalled();
      expect(mockAdminDb.markQuotaUsageAttempted).not.toHaveBeenCalled();
    });

    test('denies before provider execution when the database cannot reserve the minimum', async () => {
      mockAdminDb.reserveQuotaUsage = mock(async () => ({
        idempotencyKey: 'message:1:primary',
        status: 'released',
        allowed: false,
        reason: 'user_limit',
        requestedAmount: 500,
        reservedAmount: 0,
        actualAmount: null,
        remaining: 0,
        userLimit: 5000,
        guildLimit: 50000,
        usageDate: '2026-08-14',
        quotaExempt: false,
        idempotent: false
      }));
      const provider = mock(async () => ({ content: 'must not run' }));
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);

      const result = await middleware.executeReserved({
        operationKey: 'message:1:primary',
        guildId: 'guild1',
        userId: 'user1',
        member: { id: 'user1' } as any,
        usageType: 'text_tokens',
        requestedAmount: 500,
        minimumAmount: 1,
        execute: provider,
        getActualAmount: () => 1
      });

      expect(result.allowed).toBe(false);
      expect(provider).not.toHaveBeenCalled();
      expect(mockAdminDb.markQuotaUsageAttempted).not.toHaveBeenCalled();
      expect(mockAdminDb.commitQuotaUsage).not.toHaveBeenCalled();
    });

    test('marks attempted before provider I/O and commits actual usage immediately on success', async () => {
      const events: string[] = [];
      mockAdminDb.markQuotaUsageAttempted = mock(async (idempotencyKey: string) => {
        events.push('attempted');
        return {
          idempotencyKey,
          status: 'attempted',
          reservedAmount: 500,
          actualAmount: null,
          usageDate: '2026-08-14',
          idempotent: false
        };
      });
      mockAdminDb.commitQuotaUsage = mock(async (idempotencyKey: string, actualAmount: number) => {
        events.push(`committed:${actualAmount}`);
        return {
          idempotencyKey,
          status: 'committed',
          reservedAmount: 500,
          actualAmount,
          usageDate: '2026-08-14',
          idempotent: false
        };
      });
      mockAdminDb.recordQuotaUsageActual = mock(
        async (_idempotencyKey: string, actualAmount: number) => {
          events.push(`reported:${actualAmount}`);
        }
      );
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);

      const result = await middleware.executeReserved({
        operationKey: 'message:2:primary',
        guildId: 'guild1',
        userId: 'user1',
        member: { id: 'user1' } as any,
        usageType: 'text_tokens',
        requestedAmount: 500,
        minimumAmount: 1,
        execute: async reservedAmount => {
          events.push(`provider:${reservedAmount}`);
          return { usage: 73 };
        },
        getActualAmount: value => value.usage
      });

      expect(result.allowed).toBe(true);
      expect(events).toEqual(['attempted', 'provider:500', 'reported:73', 'committed:73']);
      if (result.allowed) expect(result.settlementPending).toBe(false);
    });

    test('charges exact provider usage when it exceeds the admission reservation', async () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);

      const result = await middleware.executeReserved({
        operationKey: 'message:2:overage',
        guildId: 'guild1',
        userId: 'user1',
        member: { id: 'user1' } as any,
        usageType: 'vision_tokens',
        requestedAmount: 10,
        minimumAmount: 1,
        execute: async reservedAmount => ({ reservedAmount, usage: 17 }),
        getActualAmount: value => value.usage
      });

      expect(result).toMatchObject({
        allowed: true,
        actualAmount: 17,
        reservation: { reservedAmount: 10 },
        commit: { actualAmount: 17 }
      });
      expect(mockAdminDb.commitQuotaUsage).toHaveBeenCalledWith('message:2:overage', 17);
    });

    test('returns paid provider output when exact usage is durable but counter settlement is pending', async () => {
      mockAdminDb.commitQuotaUsage = mock(async () => {
        throw new Error('counter database unavailable');
      });
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);

      const result = await middleware.executeReserved({
        operationKey: 'message:2:pending-settlement',
        guildId: 'guild1',
        userId: 'user1',
        member: { id: 'user1' } as any,
        usageType: 'text_tokens',
        requestedAmount: 500,
        minimumAmount: 1,
        execute: async () => ({ content: 'paid provider response', usage: 73 }),
        getActualAmount: value => value.usage
      });

      expect(result).toMatchObject({
        allowed: true,
        value: { content: 'paid provider response' },
        actualAmount: 73,
        commit: null,
        settlementPending: true
      });
      expect(mockAdminDb.recordQuotaUsageActual).toHaveBeenCalledWith(
        'message:2:pending-settlement',
        73
      );
      expect(mockAdminDb.commitQuotaUsage).toHaveBeenCalledTimes(3);
    });

    test('records actual usage durably and retries an interrupted counter commit', async () => {
      mockAdminDb.commitQuotaUsage = mock()
        .mockRejectedValueOnce(new Error('temporary database disconnect'))
        .mockResolvedValueOnce({
          idempotencyKey: 'message:2:retry',
          status: 'committed',
          reservedAmount: 10,
          actualAmount: 17,
          usageDate: '2026-08-14',
          idempotent: false
        });
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      const reservation = {
        idempotencyKey: 'message:2:retry',
        status: 'attempted' as const,
        allowed: true,
        reason: null,
        requestedAmount: 10,
        reservedAmount: 10,
        remaining: 0,
        userLimit: 10,
        guildLimit: 10,
        usageDate: '2026-08-14',
        quotaExempt: false
      };

      await expect(middleware.commitQuota(reservation, 17)).resolves.toMatchObject({
        status: 'committed',
        actualAmount: 17
      });
      expect(mockAdminDb.recordQuotaUsageActual).toHaveBeenCalledWith('message:2:retry', 17);
      expect(mockAdminDb.commitQuotaUsage).toHaveBeenCalledTimes(2);
    });

    test('rejects an actual amount outside the durable ledger integer bound', async () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);

      await expect(
        middleware.commitQuota(
          {
            idempotencyKey: 'message:2:overflow',
            status: 'reserved',
            allowed: true,
            reason: null,
            requestedAmount: 1,
            reservedAmount: 1,
            remaining: 0,
            userLimit: 1,
            guildLimit: 1,
            usageDate: '2026-08-14',
            quotaExempt: false
          },
          2_147_483_648
        )
      ).rejects.toThrow('Invalid actual quota amount');
      expect(mockAdminDb.commitQuotaUsage).not.toHaveBeenCalled();
    });

    test('commits the reserved amount when a provider reports zero usage', async () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);

      const result = await middleware.executeReserved({
        operationKey: 'message:2:zero-usage',
        guildId: 'guild1',
        userId: 'user1',
        member: { id: 'user1' } as any,
        usageType: 'text_tokens',
        requestedAmount: 500,
        minimumAmount: 1,
        execute: async () => ({ usage: 0 }),
        getActualAmount: value => value.usage
      });

      expect(result.allowed).toBe(true);
      expect(mockAdminDb.commitQuotaUsage).toHaveBeenCalledWith('message:2:zero-usage', 500);
    });

    test.each([
      ['images', 'timeout'],
      ['images', 'cancellation'],
      ['text_tokens', 'timeout'],
      ['video_tokens', 'timeout'],
      ['video_tokens', 'cancellation'],
      ['vision_tokens', 'timeout']
    ] as const)(
      'replays a %s attempt abandoned by %s without invoking the provider',
      async (usageType, outcome) => {
        const directory = mkdtempSync(join(tmpdir(), 'silo-image-start-'));
        const identity = async () => 'fixture-database';
        const key = 'draw:synthetic:unstarted-image';
        const marking = Promise.withResolvers<void>();
        const transition = Promise.withResolvers<{ status: 'attempted' }>();
        const controller = new AbortController();
        const execute = mock(async () => ({ usage: 1 }));
        mockAdminDb.markQuotaUsageAttempted.mockImplementation(() => {
          marking.resolve();
          return transition.promise;
        });
        mockAdminDb.recoverUnstartedProviderQuota.mockResolvedValue(false);
        try {
          const journal = new ProviderQuotaJournal(mockAdminDb, 'app', identity, directory);
          const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions, journal);
          const result = middleware.executeReserved({
            operationKey: key,
            guildId: 'guild1',
            userId: 'user1',
            member: { id: 'user1' } as never,
            usageType,
            requestedAmount: 1,
            signal: controller.signal,
            execute,
            getActualAmount: value => value.usage
          });
          await marking.promise;
          expect(mockAdminDb.markQuotaUsageAttempted.mock.calls).toEqual(
            usageType === 'images' ? [[key]] : [[key, true]]
          );
          await journal.flush();
          expect(mockAdminDb.recoverUnstartedProviderQuota).not.toHaveBeenCalled();
          const failure = new Error(outcome);
          if (outcome === 'timeout') {
            transition.reject(failure);
          } else {
            controller.abort(failure);
            transition.resolve({ status: 'attempted' });
          }
          await expect(result).rejects.toBe(failure);
          const failedAttempts = mockAdminDb.recoverUnstartedProviderQuota.mock.calls.length;
          expect(failedAttempts).toBeGreaterThan(0);
          mockAdminDb.recoverUnstartedProviderQuota.mockResolvedValue(true);
          const restarted = new ProviderQuotaJournal(mockAdminDb, 'app', identity, directory);
          await restarted.flush(Date.now() + 61_000);
          await restarted.flush(Date.now() + 61_000);
          expect(mockAdminDb.recoverUnstartedProviderQuota.mock.calls).toEqual(
            Array.from({ length: failedAttempts + 1 }, () => [key])
          );
          expect(mockAdminDb.releaseQuotaUsage).not.toHaveBeenCalled();
          expect(mockAdminDb.commitQuotaUsage).not.toHaveBeenCalled();
          expect(execute).not.toHaveBeenCalled();
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }
    );

    test('replays exact successful image usage after database loss and restart', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'silo-image-usage-'));
      let databaseDown = false;
      const identity = mock(async () => {
        if (databaseDown) throw new Error('database unavailable');
        return 'fixture-database';
      });
      mockAdminDb.recordQuotaUsageActual.mockImplementation(async () => {
        if (databaseDown) throw new Error('database unavailable');
      });
      const key = 'draw:synthetic:successful-image';
      try {
        const journal = new ProviderQuotaJournal(mockAdminDb, 'app', identity, directory);
        const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions, journal);
        const response = await middleware.executeReserved({
          operationKey: key,
          guildId: 'guild1',
          userId: 'user1',
          member: { id: 'user1' } as never,
          usageType: 'images',
          requestedAmount: 3,
          execute: async () => {
            databaseDown = true;
            return { usage: 2 };
          },
          getActualAmount: value => value.usage
        });
        expect(response).toMatchObject({ allowed: true, actualAmount: 2, settlementPending: true });
        expect(mockAdminDb.commitQuotaUsage).not.toHaveBeenCalled();

        databaseDown = false;
        const restarted = new ProviderQuotaJournal(mockAdminDb, 'app', identity, directory);
        await restarted.flush();
        await restarted.flush();
        expect(mockAdminDb.recordQuotaUsageActual).toHaveBeenLastCalledWith(key, 2);
        expect(mockAdminDb.commitQuotaUsage.mock.calls).toEqual([[key, 2]]);
        expect(mockAdminDb.releaseRejectedImageQuotaUsage).not.toHaveBeenCalled();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    test('prepares the journal before dispatch and retains rejections when the database drops', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'silo-image-admission-'));
      let databaseDown = true;
      const identity = mock(async () => {
        if (databaseDown) throw new Error('database identity unavailable');
        return 'fixture-database';
      });
      mockAdminDb.releaseRejectedImageQuotaUsage.mockImplementation(async (key: string) => {
        if (databaseDown) throw new Error('database unavailable');
        return { idempotencyKey: key, status: 'released' };
      });
      const rejection = new ImageModelRejectedBeforeGenerationError({
        provider: 'openai',
        status: 404,
        code: 'model_not_found',
        requestId: 'req_synthetic_outage'
      });
      const execute = mock(async () => {
        databaseDown = true;
        throw rejection;
      });
      try {
        const journal = new ProviderQuotaJournal(mockAdminDb, 'app', identity, directory);
        const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions, journal);
        const request = {
          operationKey: 'draw:synthetic:identity-unavailable',
          guildId: 'guild1',
          userId: 'user1',
          member: { id: 'user1' } as never,
          usageType: 'images' as const,
          requestedAmount: 1,
          execute,
          getActualAmount: () => 1
        };
        await expect(middleware.executeReserved(request)).rejects.toThrow(
          'database identity unavailable'
        );
        expect(execute).not.toHaveBeenCalled();
        expect(mockAdminDb.markQuotaUsageAttempted).not.toHaveBeenCalled();
        expect(mockAdminDb.releaseQuotaUsage).toHaveBeenCalledWith(
          request.operationKey,
          'pre_attempt_check_failed'
        );

        databaseDown = false;
        const retryKey = 'draw:synthetic:rejected-during-outage';
        await expect(
          middleware.executeReserved({ ...request, operationKey: retryKey })
        ).rejects.toThrow('Image credit settlement needs review');
        expect(identity).toHaveBeenCalledTimes(2);
        databaseDown = false;
        const restarted = new ProviderQuotaJournal(mockAdminDb, 'app', identity, directory);
        await restarted.flush();
        expect(mockAdminDb.releaseRejectedImageQuotaUsage).toHaveBeenCalledTimes(4);
        expect(mockAdminDb.releaseRejectedImageQuotaUsage).toHaveBeenLastCalledWith(
          retryKey,
          request.guildId,
          request.userId,
          { status: 404, code: 'model_not_found', requestId: 'req_synthetic_outage' }
        );
        expect(mockAdminDb.commitQuotaUsage).not.toHaveBeenCalled();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    test('settles a correlated model rejection without committing image credits', async () => {
      const journal = {
        prepare: mock(async () => {}),
        beginStart: mock(),
        authorizeStart: mock(),
        cancelStart: mock(),
        finish: mock(),
        recordRejected: mock(() => {}),
        recordActual: mock(() => {}),
        acknowledge: mock(() => {})
      };
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions, journal);
      const receiptState = mock((_pending: boolean) => {});
      const rejection = new ImageModelRejectedBeforeGenerationError({
        provider: 'openai',
        status: 400,
        code: 'model_not_found',
        requestId: 'req_synthetic_1'
      });
      await expect(
        middleware.executeReserved({
          operationKey: 'draw:synthetic:1',
          guildId: 'guild1',
          userId: 'user1',
          member: { id: 'user1' } as any,
          usageType: 'images',
          requestedAmount: 1,
          onImageRejectionSettlement: receiptState,
          execute: async () => {
            throw rejection;
          },
          getActualAmount: () => 1
        })
      ).rejects.toBe(rejection);
      expect(mockAdminDb.releaseRejectedImageQuotaUsage).toHaveBeenCalledWith(
        'draw:synthetic:1',
        'guild1',
        'user1',
        rejection.evidence
      );
      expect(receiptState.mock.calls).toEqual([[true], [false]]);
      expect(mockAdminDb.commitQuotaUsage).not.toHaveBeenCalled();
      expect(mockAdminDb.releaseQuotaUsage).not.toHaveBeenCalled();
      expect(journal.recordRejected).toHaveBeenCalledTimes(1);
      expect(journal.recordActual).not.toHaveBeenCalled();
      expect(journal.acknowledge).toHaveBeenCalledWith('draw:synthetic:1', 'rejected');
    });

    test('surfaces model rejection for credit remediation when the release cannot be written', async () => {
      mockAdminDb.releaseRejectedImageQuotaUsage = mock(async () => {
        throw new Error('database unavailable');
      });
      const journal = {
        prepare: mock(async () => {}),
        beginStart: mock(),
        authorizeStart: mock(),
        cancelStart: mock(),
        finish: mock(),
        recordRejected: mock(() => {}),
        recordActual: mock(() => {}),
        acknowledge: mock(() => {})
      };
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions, journal);
      const receiptState = mock((_pending: boolean) => {});
      const rejection = new ImageModelRejectedBeforeGenerationError({
        provider: 'openai',
        status: 404,
        code: 'model_not_found',
        requestId: 'req_synthetic_2'
      });
      await expect(
        middleware.executeReserved({
          operationKey: 'draw:synthetic:failed-settlement',
          guildId: 'guild1',
          userId: 'user1',
          member: { id: 'user1' } as never,
          usageType: 'images',
          requestedAmount: 1,
          onImageRejectionSettlement: receiptState,
          execute: async () => {
            throw rejection;
          },
          getActualAmount: () => 1
        })
      ).rejects.toThrow('Image credit settlement needs review');
      expect(receiptState.mock.calls).toEqual([[true]]);
      expect(mockAdminDb.commitQuotaUsage).not.toHaveBeenCalled();
      expect(mockAdminDb.releaseQuotaUsage).not.toHaveBeenCalled();
      expect(journal.recordRejected).toHaveBeenCalledTimes(1);
      expect(journal.recordActual).not.toHaveBeenCalled();
      expect(journal.acknowledge).not.toHaveBeenCalled();
    });

    test.each(['text_tokens', 'images'] as const)(
      'keeps a %s reservation pending when the provider outcome is ambiguous',
      async usageType => {
        const journal = {
          prepare: mock(async () => {}),
          beginStart: mock(),
          authorizeStart: mock(),
          cancelStart: mock(),
          finish: mock(),
          recordRejected: mock(() => {}),
          recordActual: mock(() => {}),
          acknowledge: mock(() => {})
        };
        const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions, journal);

        await expect(
          middleware.executeReserved({
            operationKey: 'message:3:primary',
            guildId: 'guild1',
            userId: 'user1',
            member: { id: 'user1' } as never,
            usageType,
            requestedAmount: 1,
            minimumAmount: 1,
            execute: async () => {
              throw new Error('provider timeout');
            },
            getActualAmount: () => 1
          })
        ).rejects.toThrow('provider timeout');

        expect(mockAdminDb.markQuotaUsageAttempted).toHaveBeenCalledTimes(1);
        expect(mockAdminDb.releaseQuotaUsage).not.toHaveBeenCalled();
        expect(mockAdminDb.commitQuotaUsage).not.toHaveBeenCalled();
        expect(journal.recordRejected).not.toHaveBeenCalled();
        expect(journal.recordActual).not.toHaveBeenCalled();
      }
    );

    test('cancels an undispatched reservation when the attempt reply fails', async () => {
      mockAdminDb.markQuotaUsageAttempted = mock(async () => {
        throw new Error('database unavailable');
      });
      const provider = mock(async () => ({ usage: 1 }));
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);

      await expect(
        middleware.executeReserved({
          operationKey: 'message:4:primary',
          guildId: 'guild1',
          userId: 'user1',
          member: { id: 'user1' } as any,
          usageType: 'text_tokens',
          requestedAmount: 500,
          execute: provider,
          getActualAmount: value => value.usage
        })
      ).rejects.toThrow('database unavailable');

      expect(provider).not.toHaveBeenCalled();
      expect(mockAdminDb.cancelUndispatchedQuotaUsage).toHaveBeenCalledWith('message:4:primary');
      expect(mockAdminDb.cancelUndispatchedQuotaUsage).toHaveBeenCalledTimes(1);
    });

    test('retries release when a pre-provider transition fails transiently', async () => {
      mockAdminDb.markQuotaUsageAttempted = mock(async () => {
        throw new Error('database unavailable');
      });
      mockAdminDb.cancelUndispatchedQuotaUsage = mock()
        .mockRejectedValueOnce(new Error('temporary release failure'))
        .mockResolvedValueOnce(undefined);
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);

      await expect(
        middleware.executeReserved({
          operationKey: 'message:4:release-retry',
          guildId: 'guild1',
          userId: 'user1',
          member: { id: 'user1' } as any,
          usageType: 'text_tokens',
          requestedAmount: 500,
          execute: async () => ({ usage: 1 }),
          getActualAmount: value => value.usage
        })
      ).rejects.toThrow('database unavailable');

      expect(mockAdminDb.cancelUndispatchedQuotaUsage).toHaveBeenCalledTimes(2);
    });
  });

  describe('logAccuracy', () => {
    test('logs accuracy to database', async () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      await middleware.logAccuracy('guild1', 'user1', 500, 300, 287);

      expect(mockAdminDb.logQuotaAccuracy).toHaveBeenCalledWith('guild1', 'user1', 500, 300, 287);
    });
  });

  describe('getChargeableTextTokens', () => {
    test('prefers completion tokens for response-only billing', () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      const billedTokens = middleware.getChargeableTextTokens(
        {
          promptTokens: 900,
          completionTokens: 120,
          totalTokens: 1020
        },
        'Short reply'
      );

      expect(billedTokens).toBe(120);
    });

    test('falls back to response length estimate when provider omits usage', () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      const billedTokens = middleware.getChargeableTextTokens(
        undefined,
        'This is a fallback reply.'
      );

      expect(billedTokens).toBeGreaterThan(0);
      expect(billedTokens).toBe(Math.ceil('This is a fallback reply.'.length / 4));
    });
  });

  describe('markForResetNotification', () => {
    test('calls database method to mark user', async () => {
      const middleware = new QuotaMiddleware(mockAdminDb, mockPermissions);
      await middleware.markForResetNotification('guild1', 'user1', 'channel1');

      expect(mockAdminDb.markUserForResetNotification).toHaveBeenCalledWith(
        'guild1',
        'user1',
        'channel1'
      );
    });
  });
});
