import { rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

// On Windows a reader can briefly deny FILE_SHARE_DELETE on the previous
// progress file. Retry only the atomic replacement. Never rerun a scenario,
// rewrite a live report in place or retry a failed send.
export async function publishSnapshot(temp, target, move = rename, pause = delay) {
  const waits = [20, 40, 80, 160, 320, 640];
  for (let attempt = 0; ; attempt++) {
    try {
      await move(temp, target);
      return;
    } catch (error) {
      if (attempt === waits.length || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
      await pause(waits[attempt]);
    }
  }
}
