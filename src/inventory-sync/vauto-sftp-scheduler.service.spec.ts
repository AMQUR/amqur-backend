import { ConfigService } from '@nestjs/config';
import { setTimeout as wait } from 'node:timers/promises';
import { VAutoSftpIngestionService } from '../integrations/vauto/vauto-sftp-ingestion.service';
import { OpsAlertService } from '../observability/ops-alert.service';
import { VAutoSftpSchedulerService } from './vauto-sftp-scheduler.service';

jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn() }));

describe('VAutoSftpSchedulerService', () => {
  const pollMs = 60_000;
  const enabled = jest.fn();
  const runAllSources = jest.fn();
  const notify = jest.fn();
  const timer = jest.mocked(wait);

  const create = () =>
    new VAutoSftpSchedulerService(
      {
        isEnabled: enabled,
        runAllSources,
      } as unknown as VAutoSftpIngestionService,
      { notify } as unknown as OpsAlertService,
      new ConfigService({ AMQUR_VAUTO_SFTP_POLL_MS: pollMs }),
    );

  beforeEach(() => {
    jest.resetAllMocks();
    enabled.mockReturnValue(true);
    timer.mockImplementation(async (ms, _value, options) => {
      if (ms === pollMs && !options?.signal?.aborted) {
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      }
    });
  });

  it('does not schedule while vAuto is disabled', async () => {
    enabled.mockReturnValue(false);
    await create().start()();
    expect(runAllSources).not.toHaveBeenCalled();
    expect(timer).not.toHaveBeenCalled();
  });

  it('only retries transient failures, with exponential backoff and a cap', async () => {
    const retryable = {
      feedSourceKey: 'chevy/new',
      status: 'FAILED',
      retryable: true,
    };
    runAllSources
      .mockResolvedValueOnce([
        retryable,
        { feedSourceKey: 'nissan/new', status: 'SUCCEEDED' },
        { feedSourceKey: 'infiniti/used', status: 'REJECTED_ANOMALY' },
        { feedSourceKey: 'jeep_north/new', status: 'SKIPPED_LOCKED' },
      ])
      .mockResolvedValue([retryable]);
    let delayed!: () => void;
    const cycleDone = new Promise<void>((resolve) => {
      delayed = resolve;
    });
    const waitImpl = timer.getMockImplementation()!;
    timer.mockImplementation((ms, value, options) => {
      if (ms === pollMs) delayed();
      return waitImpl(ms, value, options);
    });
    const stop = create().start();
    await cycleDone;
    await stop();
    expect(runAllSources.mock.calls).toEqual([
      [{ onlyKeys: undefined }],
      [{ onlyKeys: ['chevy/new'] }],
      [{ onlyKeys: ['chevy/new'] }],
      [{ onlyKeys: ['chevy/new'] }],
    ]);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'inventory.sftp.retry_exhausted',
        context: {
          feedSourceKey: 'chevy/new',
          errorClass: 'transient_failure',
        },
      }),
    );
    expect(timer.mock.calls.map(([ms]) => ms)).toEqual([
      5_000,
      10_000,
      20_000,
      pollMs,
    ]);
  });

  it('drains an in-flight pass and suppresses a second start', async () => {
    let complete!: (value: []) => void;
    const work = new Promise<[]>((resolve) => {
      complete = resolve;
    });
    runAllSources.mockReturnValue(work);
    const scheduler = create();
    const stop = scheduler.start();
    const stopDuplicate = scheduler.start();
    await stopDuplicate();
    const stopped = stop();
    expect(runAllSources).toHaveBeenCalledTimes(1);
    complete([]);
    await stopped;
    expect(runAllSources).toHaveBeenCalledTimes(1);
  });

  it('emits a sanitized worker-level alert when the pass crashes', async () => {
    runAllSources.mockRejectedValue(new Error('sensitive upstream detail'));
    let alerted!: () => void;
    const alert = new Promise<void>((resolve) => {
      alerted = resolve;
    });
    notify.mockImplementation(async () => alerted());
    const stop = create().start();
    await alert;
    await stop();
    expect(notify).toHaveBeenCalledWith({
      code: 'inventory.sftp.scheduler_failed',
      severity: 'critical',
      summary: 'The vAuto SFTP worker could not finish its scheduled poll.',
    });
  });
});
