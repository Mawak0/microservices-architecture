// Read the server's wall-clock value once, then measure elapsed time with a
// monotonic browser clock. Changing the device's date cannot expire a lease.
export class ServerClock {
  private sample?: { epoch: number; receivedAt: number };

  now(): number {
    if (!this.sample) return Date.now();
    return this.sample.epoch + (performance.now() - this.sample.receivedAt);
  }

  observe(header: string | null) {
    const epoch = header ? Date.parse(header) : NaN;
    if (!Number.isFinite(epoch)) return;
    const receivedAt = performance.now();
    // The HTTP Date header has second precision. Round up conservatively and
    // do not let a response from an older parallel request move time backward.
    const candidate = epoch + 999;
    if (!this.sample || candidate > this.now())
      this.sample = { epoch: candidate, receivedAt };
  }
}
