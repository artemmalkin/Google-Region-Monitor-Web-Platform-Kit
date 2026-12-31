const prefix = "grm:operations:";
export const workerHeartbeatKey = prefix + "worker";
export const schedulerTickKey = prefix + "scheduler";
export const workerJobKey = prefix + "job";
export const workerMemoryKey = prefix + "worker-memory";
export const maintenanceTickKey = prefix + "maintenance";

export function processMemory() {
  const { rss, heapUsed, heapTotal } = process.memoryUsage();
  return { rss, heapUsed, heapTotal };
}

export function workerErrorCode(error: unknown) {
  if (!(error instanceof Error)) return "UNKNOWN";
  const code = "code" in error ? error.code : null;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(code))
    return code;
  const { message } = error;
  if (message.includes("stalled more than")) return "JOB_STALLED";
  if (/missing lock|could not renew lock/i.test(message))
    return "JOB_LOCK_LOST";
  if (/connection is closed|connection lost/i.test(message))
    return "CONNECTION_LOST";
  if (/timed? out|timeout/i.test(message)) return "TIMEOUT";
  return "UNCLASSIFIED";
}
