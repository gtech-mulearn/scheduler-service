import { Logger } from '@nestjs/common';
import axios from 'axios';
import {
  GritMeterService,
  istDay,
  istDayStartUtc,
  LAST_RUN_KEY,
} from './grit-meter.service';

jest.mock('axios');

// A fake database: it answers the grit meter's queries from a small in-memory state and records
// every query, transaction step, email and webhook in one ordered event list.

type Candidate = { id: string; user_id: string; level_order: number };

interface FakeOptions {
  switchRows?: Array<{ value: string }> | Error;
  candidates?: Candidate[];
  failLogInsert?: boolean;
  failRollback?: boolean;
  sendResult?: { success: boolean; error?: string };
  webhook?: string;
  milestoneCandidates?: Array<Record<string, unknown>>;
  /** The run day the bulk update last committed ('YYYY-MM-DD'); undefined when the row is missing. */
  lastRunDay?: string;
  /** What the database answers for CURDATE() ('YYYY-MM-DD' unless a test breaks it). */
  runDay?: unknown;
  failBulkUpdate?: boolean;
}

// The guarded level-down, as the service must write it: the four placeholders are, in order, the
// lower level, the new last_level_down_at, the link id and the start of the IST day.
const GUARDED_UPDATE =
  /^UPDATE user_lvl_link SET level_id = \?, grit = 100, last_level_down_at = \?, updated_at = NOW\(\) WHERE id = \? AND \(last_level_down_at IS NULL OR last_level_down_at < \?\)$/;

function setUp(options: FakeOptions = {}) {
  const events: string[] = [];
  const levelDownAt = new Map<string, string>(); // link id -> UTC 'YYYY-MM-DD HH:MM:SS'
  const notificationLog: Array<{
    dedupe: string;
    status: string;
    error: unknown;
  }> = [];
  // The day-claim row, with transaction semantics: a claim made in an open transaction is undone
  // by its rollback.
  const claim = { day: options.lastRunDay, before: undefined as string | undefined, open: false };
  // The parameters of every query that reads karma_activity_log, in order.
  const activityParams: unknown[][] = [];

  const respond = (sql: string, params: unknown[] = []): unknown => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/FROM karma_activity_log/.test(s)) activityParams.push(params);
    if (/^SELECT DATE_FORMAT\(CURDATE\(\), '%Y-%m-%d'\) AS day$/.test(s)) {
      return [{ day: 'runDay' in options ? options.runDay : '2026-11-23' }];
    }
    if (/FROM system_setting/.test(s)) {
      if (options.switchRows instanceof Error) throw options.switchRows;
      return options.switchRows ?? [{ value: 'true' }];
    }
    if (/^INSERT IGNORE INTO system_setting/.test(s)) {
      if (params[0] !== LAST_RUN_KEY) throw new Error(`unexpected key ${String(params[0])}`);
      if (claim.day !== undefined) return { affectedRows: 0 };
      claim.day = '';
      return { affectedRows: 1 };
    }
    if (/^UPDATE system_setting SET value = \?/.test(s)) {
      const [day, key, guard] = params as [string, string, string];
      if (key !== LAST_RUN_KEY || day !== guard) throw new Error(`unexpected claim: ${s}`);
      if (claim.day === undefined || claim.day >= day) return { affectedRows: 0 };
      claim.before = claim.day;
      claim.open = true;
      claim.day = day;
      return { affectedRows: 1 };
    }
    if (/^SELECT ull\.id, ull\.user_id, l\.level_order/.test(s))
      return options.candidates ?? [];
    if (/^UPDATE user_lvl_link ull JOIN level l/.test(s)) {
      if (options.failBulkUpdate) throw new Error('bulk update failed');
      return { affectedRows: 0 };
    }
    if (/^SELECT id, level_order, name FROM level/.test(s)) {
      return [5, 6, 7].map((order) => ({
        id: `lvl-${order}`,
        level_order: order,
        name: `Level ${order}`,
      }));
    }
    if (/^UPDATE user_lvl_link SET level_id/.test(s)) {
      // Emulates the guard, after checking the SQL has the shape the parameters assume.
      if (!GUARDED_UPDATE.test(s))
        throw new Error(`unexpected level-down SQL: ${s}`);
      const [, , linkId, dayStart] = params as [string, string, string, string];
      const last = levelDownAt.get(linkId);
      if (last && last >= dayStart) return { affectedRows: 0 };
      levelDownAt.set(linkId, String(params[1]));
      return { affectedRows: 1 };
    }
    if (/^SELECT email, full_name FROM user/.test(s)) {
      return [
        { email: `${params[0]}@example.test`, full_name: 'Test Learner' },
      ];
    }
    if (/^INSERT INTO notification_log/.test(s)) {
      if (options.failLogInsert) throw new Error('insert failed');
      notificationLog.push({
        dedupe: String(params[2]),
        status: 'pending',
        error: null,
      });
      return { affectedRows: 1 };
    }
    if (/FROM user_lvl_link ull JOIN user u/.test(s)) {
      return params[2] === 'GRIT_1' ? (options.milestoneCandidates ?? []) : [];
    }
    if (
      /^INSERT INTO notification_log/.test(s) === false &&
      /^UPDATE notification_log SET status/.test(s)
    ) {
      const row = notificationLog.find((r) => r.dedupe === params[3]);
      if (row) {
        row.status = String(params[0]);
        row.error = params[1];
      }
      return { affectedRows: row ? 1 : 0 };
    }
    return [];
  };

  const queryRunner = {
    connect: jest.fn(async () => undefined),
    release: jest.fn(async () => undefined),
    startTransaction: jest.fn(async () => void events.push('START')),
    commitTransaction: jest.fn(async () => {
      events.push('COMMIT');
      claim.open = false;
    }),
    rollbackTransaction: jest.fn(async () => {
      events.push('ROLLBACK');
      if (claim.open) {
        claim.day = claim.before;
        claim.open = false;
      }
      if (options.failRollback) throw new Error('rollback failed');
    }),
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      events.push(`Q ${s.slice(0, 40)}`);
      return respond(sql, params);
    }),
  };
  const dataSource = {
    query: jest.fn(async (sql: string, params?: unknown[]) =>
      respond(sql, params),
    ),
    createQueryRunner: jest.fn(() => queryRunner),
  };
  const configService = {
    get: jest.fn((key: string) =>
      key === 'DISCORD_WEBHOOK_LINK' ? options.webhook : undefined,
    ),
  };
  const mailerService = {
    sendMail: jest.fn(async (mail: { to: string }) => {
      events.push(`MAIL ${mail.to}`);
      return options.sendResult ?? { success: true };
    }),
  };
  (axios.post as jest.Mock).mockImplementation(
    async () => void events.push('WEBHOOK'),
  );

  const service = new GritMeterService(
    dataSource as never,
    configService as never,
    mailerService as never,
  );
  return {
    service,
    events,
    dataSource,
    queryRunner,
    mailerService,
    notificationLog,
    levelDownAt,
    claim,
    activityParams,
  };
}

/**
 * Where the transaction that lowers a learner starts. The run's first transaction claims the day
 * and runs the bulk updates; each learner is lowered in a transaction of its own after it.
 */
function learnerStart(events: string[], from = 0): number {
  return events.findIndex(
    (event, i) =>
      i >= from &&
      event === 'START' &&
      /^Q UPDATE user_lvl_link SET level_id/.test(events[i + 1] ?? ''),
  );
}

const NOW = new Date('2026-11-23T00:00:00Z'); // 05:30 IST on 23 Nov, when the job runs
const learner: Candidate = { id: 'link-1', user_id: 'user-1', level_order: 6 };

let errorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'setTimeout'],
  });
  errorSpy = jest
    .spyOn(Logger.prototype, 'error')
    .mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  (axios.post as jest.Mock).mockReset();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('the IST day', () => {
  it('starts at 18:30 UTC the day before', () => {
    expect(istDayStartUtc(new Date('2026-11-23T00:00:00Z'))).toBe(
      '2026-11-22 18:30:00',
    );
    expect(istDayStartUtc(new Date('2026-11-22T18:30:00Z'))).toBe(
      '2026-11-22 18:30:00',
    );
    expect(istDayStartUtc(new Date('2026-11-22T18:29:59Z'))).toBe(
      '2026-11-21 18:30:00',
    );
  });

  it('names the IST date', () => {
    expect(istDay(new Date('2026-11-22T18:29:59Z'))).toBe('2026-11-22');
    expect(istDay(new Date('2026-11-22T18:30:00Z'))).toBe('2026-11-23');
  });
});

describe('the kill switch fails closed', () => {
  it('makes no changes when reading the switch fails', async () => {
    const { service, dataSource } = setUp({
      switchRows: new Error('connection lost'),
      candidates: [learner],
    });

    await expect(service.processDailyGritMeter()).resolves.toEqual({
      processed: 0,
      levelDowns: 0,
    });

    expect(dataSource.createQueryRunner).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });

  it('makes no changes when the switch row is missing', async () => {
    const { service, dataSource } = setUp({
      switchRows: [],
      candidates: [learner],
    });

    await expect(service.processDailyGritMeter()).resolves.toEqual({
      processed: 0,
      levelDowns: 0,
    });

    expect(dataSource.createQueryRunner).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });

  it('makes no changes when the switch is off', async () => {
    const { service, dataSource } = setUp({
      switchRows: [{ value: 'false' }],
      candidates: [learner],
    });

    await service.processDailyGritMeter();

    expect(dataSource.createQueryRunner).not.toHaveBeenCalled();
  });
});

describe('once per run day', () => {
  const bulkUpdates = (events: string[]) =>
    events.filter((e) => e.startsWith('Q UPDATE user_lvl_link ull JOIN level')).length;

  it('claims the day and runs the bulk updates in one transaction', async () => {
    const { service, events, claim } = setUp();

    await service.processDailyGritMeter();

    expect(events.slice(0, 8)).toEqual([
      expect.stringMatching(/^Q SELECT DATE_FORMAT\(CURDATE/),
      // The claim row is made before the transaction, so concurrent runs wait on its lock.
      expect.stringMatching(/^Q INSERT IGNORE INTO system_setting/),
      'START',
      expect.stringMatching(/^Q UPDATE system_setting SET value/),
      expect.stringMatching(/^Q UPDATE user_lvl_link ull JOIN level/),
      expect.stringMatching(/^Q SELECT ull\.id, ull\.user_id/),
      expect.stringMatching(/^Q UPDATE user_lvl_link ull JOIN level/),
      'COMMIT',
    ]);
    expect(claim.day).toBe('2026-11-23');
  });

  it('changes nothing on a second run the same IST day', async () => {
    const { service, events, queryRunner } = setUp({ candidates: [learner] });

    const first = await service.processDailyGritMeter();
    const second = await service.processDailyGritMeter();

    expect(first.levelDowns).toBe(1);
    expect(second).toEqual({ processed: 0, levelDowns: 0 });
    expect(bulkUpdates(events)).toBe(2); // the first run's +1 and -1 only
    expect(queryRunner.release).toHaveBeenCalledTimes(2);
  });

  it('runs on the next IST day', async () => {
    const { service, events, claim } = setUp({ lastRunDay: '2026-11-22' });

    await service.processDailyGritMeter();

    expect(bulkUpdates(events)).toBe(2);
    expect(claim.day).toBe('2026-11-23');
  });

  it('skips a day that a run already claimed', async () => {
    const { service, events } = setUp({ lastRunDay: '2026-11-23' });

    expect(await service.processDailyGritMeter()).toEqual({ processed: 0, levelDowns: 0 });
    expect(bulkUpdates(events)).toBe(0);
    expect(events).toContain('ROLLBACK');
  });

  it('counts the day before the run day in every query that reads activity', async () => {
    const { service, activityParams } = setUp({ runDay: '2026-11-23', milestoneCandidates: [] });

    await service.processDailyGritMeter();

    // The +1, the level-down candidates, the -1 and the four milestone warnings.
    expect(activityParams).toHaveLength(7);
    for (const params of activityParams) expect(params.slice(0, 2)).toEqual(['2026-11-23', '2026-11-23']);
  });

  it('takes the day from the database, so a manual run late in the UTC evening counts nothing twice', async () => {
    // 20:00 UTC is already 24 Nov in IST, but the database's day is still the 23rd: the morning's
    // run counted that day's activity, and this run must not count it again.
    jest.setSystemTime(new Date('2026-11-23T20:00:00Z'));
    const { service, events } = setUp({ lastRunDay: '2026-11-23', runDay: '2026-11-23' });

    expect(await service.processDailyGritMeter()).toEqual({ processed: 0, levelDowns: 0 });
    expect(bulkUpdates(events)).toBe(0);
  });

  it.each([[undefined], [null], ['23/11/2026']])('changes nothing when the database day is %p', async (runDay) => {
    const { service, events } = setUp({ runDay });

    await expect(service.processDailyGritMeter()).rejects.toThrow('Unreadable run day');
    expect(events).not.toContain('START');
    expect(bulkUpdates(events)).toBe(0);
  });

  it('gives the day back when the bulk update fails, so the run can be retried', async () => {
    const { service, events, claim } = setUp({ lastRunDay: '2026-11-22', failBulkUpdate: true });

    await expect(service.processDailyGritMeter()).rejects.toThrow('bulk update failed');

    expect(events).toContain('ROLLBACK');
    expect(events).not.toContain('COMMIT');
    expect(claim.day).toBe('2026-11-22');
  });
});

describe('lowering a learner', () => {
  it('updates the level and reserves the email log row in one transaction, and emails after the commit', async () => {
    const { service, events, notificationLog } = setUp({
      candidates: [learner],
    });

    const result = await service.processDailyGritMeter();

    expect(result.levelDowns).toBe(1);
    const learnerEvents = events.slice(learnerStart(events));
    expect(learnerEvents.slice(0, 5)).toEqual([
      'START',
      expect.stringMatching(/^Q UPDATE user_lvl_link SET level_id/),
      expect.stringMatching(/^Q SELECT email, full_name FROM user/),
      expect.stringMatching(/^Q INSERT INTO notification_log/),
      'COMMIT',
    ]);
    expect(events.indexOf('MAIL user-1@example.test')).toBeGreaterThan(
      events.indexOf('COMMIT', learnerStart(events)),
    );
    expect(notificationLog).toEqual([
      { dedupe: 'LEVEL_DOWN:user-1:2026-11-23', status: 'sent', error: null },
    ]);
  });

  it('guards the update with the start of the IST day', async () => {
    const { service, queryRunner } = setUp({ candidates: [learner] });

    await service.processDailyGritMeter();

    const update = queryRunner.query.mock.calls.find(([sql]) =>
      /SET level_id/.test(sql as string),
    );
    expect(update?.[0]).toMatch(
      /last_level_down_at IS NULL OR last_level_down_at < \?/,
    );
    expect(update?.[1]).toEqual([
      'lvl-5',
      '2026-11-23 00:00:00',
      'link-1',
      '2026-11-22 18:30:00',
    ]);
  });

  it('lowers each learner at most once when the job runs twice on one IST day', async () => {
    const { service, mailerService } = setUp({ candidates: [learner] });

    const first = await service.processDailyGritMeter();
    const second = await service.processDailyGritMeter();

    expect(first.levelDowns + second.levelDowns).toBe(1);
    expect(mailerService.sendMail).toHaveBeenCalledTimes(1);
  });

  it('sends no email or webhook when the transaction rolls back', async () => {
    const { service, events, mailerService } = setUp({
      candidates: [learner],
      failLogInsert: true,
      webhook: 'https://discord.example.test/hook',
    });

    const result = await service.processDailyGritMeter();

    expect(result.levelDowns).toBe(0);
    const learnerEvents = events.slice(learnerStart(events));
    expect(learnerEvents).toContain('ROLLBACK');
    expect(learnerEvents).not.toContain('COMMIT');
    expect(mailerService.sendMail).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });

  it('sends the Discord webhook only after the commit', async () => {
    const { service, events } = setUp({
      candidates: [learner],
      webhook: 'https://discord.example.test/hook',
    });

    await service.processDailyGritMeter();

    const learnerCommit = events.indexOf('COMMIT', learnerStart(events));
    expect(learnerCommit).toBeGreaterThan(-1);
    expect(events).toContain('WEBHOOK');
    expect(events.indexOf('WEBHOOK')).toBeGreaterThan(learnerCommit);
  });

  it('records and logs a failed send', async () => {
    const { service, notificationLog } = setUp({
      candidates: [learner],
      sendResult: { success: false, error: 'smtp down' },
    });

    await service.processDailyGritMeter();

    expect(notificationLog).toEqual([
      {
        dedupe: 'LEVEL_DOWN:user-1:2026-11-23',
        status: 'failed',
        error: 'smtp down',
      },
    ]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('user-1'));
  });
});

describe('robustness', () => {
  const second: Candidate = { id: 'link-2', user_id: 'user-2', level_order: 6 };

  it('emails each lowered learner right after its own commit', async () => {
    const { service, events } = setUp({ candidates: [learner, second] });

    await service.processDailyGritMeter();

    const firstStart = learnerStart(events);
    const secondStart = learnerStart(events, firstStart + 1);
    expect(events.indexOf('MAIL user-1@example.test')).toBeGreaterThan(
      events.indexOf('COMMIT', firstStart),
    );
    expect(events.indexOf('MAIL user-1@example.test')).toBeLessThan(
      secondStart,
    );
  });

  it('aborts the run when a rollback fails, instead of carrying on inside a broken transaction', async () => {
    const { service, queryRunner, mailerService } = setUp({
      candidates: [learner, second],
      failLogInsert: true,
      failRollback: true,
    });

    await expect(service.processDailyGritMeter()).rejects.toThrow(
      'rollback failed',
    );

    // The day's transaction, then the first learner's; the second learner's never starts.
    expect(queryRunner.startTransaction).toHaveBeenCalledTimes(2);
    expect(mailerService.sendMail).not.toHaveBeenCalled();
    expect(queryRunner.release).toHaveBeenCalled();
  });

  it('names the dedupe key by the IST date, which can differ from the UTC one', async () => {
    jest.setSystemTime(new Date('2026-11-22T20:00:00Z')); // 01:30 IST on 23 Nov
    const { service, notificationLog } = setUp({ candidates: [learner] });

    await service.processDailyGritMeter();

    expect(notificationLog.map((row) => row.dedupe)).toEqual([
      'LEVEL_DOWN:user-1:2026-11-23',
    ]);
  });

  it('logs a failed milestone warning', async () => {
    const { service } = setUp({
      sendResult: { success: false, error: 'smtp down' },
      milestoneCandidates: [
        {
          user_id: 'user-9',
          email: 'nine@example.test',
          full_name: 'Nine',
          level_order: 6,
          level_name: 'Level 6',
          grit: 1,
          cycle_id: 'initial',
        },
      ],
    });

    await service.processDailyGritMeter();

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('GRIT_1 email to user user-9 failed'),
    );
  });
});
