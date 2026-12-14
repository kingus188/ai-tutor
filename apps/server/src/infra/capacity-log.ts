const MICROSECONDS_PER_MILLISECOND = 1000;
const MILLISECONDS_PER_SECOND = 1000;
const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB = 1024 * 1024;
// One decimal place is kept for percentages and MiB values.
const ONE_DECIMAL_SCALE = 10;
const PERCENT_DECIMAL_SCALE = 1000;

/** Sample in the serving process so both listeners and detached tutoring turns are included. */
export function startCapacityLog(
  seconds: number,
  snapshot: () => {
    tutoringActive: number;
    worksheetActive: number;
    worksheetReservedBytes: number;
    providerActive: number;
  },
) {
  if (!seconds) return;
  let previousCpu: NodeJS.CpuUsage | undefined;
  let previousTimeMs = 0;
  const sample = () => {
    const nowMs = performance.now();
    const cpu = process.cpuUsage();
    // CPU time is in microseconds. One fully used core is 100%.
    const elapsedMs = nowMs - previousTimeMs;
    let cpuPercent: number | null = null;
    if (previousCpu && elapsedMs > 0) {
      const usedMs =
        (cpu.user - previousCpu.user + cpu.system - previousCpu.system) /
        MICROSECONDS_PER_MILLISECOND;
      cpuPercent =
        Math.round((usedMs / elapsedMs) * PERCENT_DECIMAL_SCALE) /
        ONE_DECIMAL_SCALE;
    }
    previousTimeMs = nowMs;
    previousCpu = cpu;
    const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
    console.log(
      JSON.stringify({
        event: "capacity_sample",
        at: new Date().toISOString(),
        pid: process.pid,
        ...snapshot(),
        cpuPercent,
        rssMiB:
          Math.round((rss / BYTES_PER_MIB) * ONE_DECIMAL_SCALE) /
          ONE_DECIMAL_SCALE,
        rssBytes: rss,
        processPeakRssBytes: process.resourceUsage().maxRSS * BYTES_PER_KIB,
        heapUsedBytes: heapUsed,
        externalBytes: external,
        arrayBufferBytes: arrayBuffers,
      }),
    );
  };
  sample();
  const timer = setInterval(sample, MILLISECONDS_PER_SECOND).unref();
  const stop = () => {
    clearInterval(timer);
    clearTimeout(deadline);
  };
  const deadline = setTimeout(stop, seconds * MILLISECONDS_PER_SECOND).unref();
  return stop;
}
