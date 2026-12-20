'use strict';
/**
 * Prevents duplicate simultaneous pairing attempts for one phone number.
 * Also caps the total number of simultaneous pairings: each pairing
 * holds a live Baileys socket and a temp directory, so an unbounded
 * flood could exhaust memory and kill every pairing in progress.
 * No cooldown, daily quota, or time-based restriction is applied.
 */
const MAX_CONCURRENT_PAIRINGS = 10;

class PairingGuard {
  constructor(maxConcurrent = MAX_CONCURRENT_PAIRINGS) {
    this.active = new Set();
    this.maxConcurrent = maxConcurrent;
  }
  reserve(number) {
    if (this.active.has(number)) return { allowed: false, reason: 'active' };
    if (this.active.size >= this.maxConcurrent) return { allowed: false, reason: 'busy' };
    this.active.add(number);
    return { allowed: true, reason: null };
  }
  release(number) { this.active.delete(number); }
}
module.exports = { PairingGuard, MAX_CONCURRENT_PAIRINGS };
