// Pacing for Savant requests. SubQ allows 5M input tokens per minute
// (docs.subq.ai rate limits, read 2026-12-19); a 2.3M-token request answered
// in 10 s followed at once by two retries would pass it and get HTTP 429. The
// estimate runs about 8% under the measured count, so the pacer keeps every
// 60-second window at or under 4.0M estimated input tokens (about 4.3M
// measured)
// by waiting before a request when needed. The clock and sleep are injected,
// so tests never wait.

export const PACE_LIMIT_TOKENS = 4_000_000;
export const PACE_WINDOW_MS = 60_000;

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {{ limit?: number, windowMs?: number, now?: () => number,
 *   sleep?: (ms: number) => Promise<void> }} [options]
 */
export function createPacer({ limit = PACE_LIMIT_TOKENS, windowMs = PACE_WINDOW_MS, now = Date.now, sleep = realSleep } = {}) {
  const sent = [];
  const prune = (at) => {
    while (sent.length && sent[0].at + windowMs <= at) sent.shift();
  };
  /** Milliseconds to wait before `tokens` more can be sent; 0 when it fits now. */
  function delayFor(tokens) {
    const at = now();
    prune(at);
    let used = sent.reduce((sum, entry) => sum + entry.tokens, 0);
    if (used + tokens <= limit) return 0;
    // Wait until enough earlier requests leave the window. A request larger
    // than the limit on its own waits for an empty window.
    for (const entry of sent) {
      used -= entry.tokens;
      if (used + tokens <= limit || used === 0) return Math.max(0, entry.at + windowMs - at);
    }
    return 0;
  }
  /**
   * Waits as long as needed, then records the request as sent.
   * `onWait(ms)` is called before a wait. Returns the milliseconds waited.
   */
  async function wait(tokens, onWait) {
    let waited = 0;
    for (let delay = delayFor(tokens); delay > 0; delay = delayFor(tokens)) {
      onWait?.(delay);
      await sleep(delay);
      waited += delay;
    }
    sent.push({ at: now(), tokens });
    return waited;
  }
  return { delayFor, wait };
}
