import { expect, spyOn, test } from 'bun:test';
import { deploymentDetector } from '../../security/deployment';
import { inactivityScheduler } from '../../security/inactivity-scheduler';

test('only hosted deployments start scheduled work and repeated starts are idempotent', () => {
  const scheduler = new (inactivityScheduler.constructor as new () => typeof inactivityScheduler)();
  const config = deploymentDetector.getConfig();
  const deployment = spyOn(deploymentDetector, 'getConfig');
  const run = spyOn(scheduler, 'runScheduledTasks').mockResolvedValue(undefined);
  try {
    deployment.mockReturnValue({
      ...config,
      mode: 'self-hosted',
      isHosted: false,
      isSelfHosted: true
    });
    scheduler.start();
    expect(run).not.toHaveBeenCalled();

    deployment.mockReturnValue({ ...config, mode: 'hosted', isHosted: true, isSelfHosted: false });
    scheduler.start();
    scheduler.start();
    expect(run).toHaveBeenCalledTimes(1);
    scheduler.stop();
    scheduler.start();
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    scheduler.stop();
    run.mockRestore();
    deployment.mockRestore();
  }
});
