/** Creates and restores backups off the main thread; see `src/db/backup.ts`. */
import { handleBackupRequest } from '../db/backup';
import type { BackupRequest, BackupResponse } from '../db/backup';

const scope = globalThis as unknown as {
  postMessage: (response: BackupResponse) => void;
  addEventListener: (type: 'message', listener: (event: MessageEvent<BackupRequest>) => void) => void;
};

scope.addEventListener('message', (event) => {
  void handleBackupRequest(event.data).then((response) => scope.postMessage(response));
});
