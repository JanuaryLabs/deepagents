/** What reads the time: `globalThis` in a host, a fake clock in a test. */
export type Clock = { Date: { now(): number } };
