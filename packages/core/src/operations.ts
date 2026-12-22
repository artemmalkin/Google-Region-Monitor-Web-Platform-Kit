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
