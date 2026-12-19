import os from 'node:os';
import path from 'node:path';

/** Where the session keys and the message database live. Override with WA_DATA_DIR. */
export const dataDir = () => process.env.WA_DATA_DIR || path.join(os.homedir(), '.whatsapp-claude');
