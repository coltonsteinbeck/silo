import { afterEach, beforeEach, spyOn } from 'bun:test';
import { localMediaSafety } from '../../services/local-media-safety';

/** The adapter tests isolate the provider protocol; socket admission has its own integration fixture. */
export function fixtureMediaSafety() {
  let restore: () => void;
  beforeEach(() => {
    const ready = spyOn(localMediaSafety, 'ready').mockResolvedValue(undefined);
    const approve = spyOn(localMediaSafety, 'approve').mockResolvedValue(undefined);
    restore = () => {
      ready.mockRestore();
      approve.mockRestore();
    };
  });
  afterEach(() => restore());
}
