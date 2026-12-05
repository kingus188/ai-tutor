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
        (cpu.user - previousCpu.user + cpu.system - previousCpu.system) / 1000;
      cpuPercent = Math.round((usedMs / elapsedMs) * 1000) / 10;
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
        rssMiB: Math.round((rss / 1048576) * 10) / 10,
        rssBytes: rss,
        processPeakRssBytes: process.resourceUsage().maxRSS * 1024,
        heapUsedBytes: heapUsed,
        externalBytes: external,
        arrayBufferBytes: arrayBuffers,
      }),
    );
  };
  sample();
  const timer = setInterval(sample, 1000).unref();
  const stop = () => {
    clearInterval(timer);
    clearTimeout(deadline);
  };
  const deadline = setTimeout(stop, seconds * 1000).unref();
  return stop;
}
