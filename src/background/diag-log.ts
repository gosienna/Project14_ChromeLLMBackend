// The service worker's request diagnostics (see shared/diag.ts). A new log per worker start.

import { DiagLog } from "../shared/diag";

export const diag = new DiagLog("worker");
diag.add("worker started");
