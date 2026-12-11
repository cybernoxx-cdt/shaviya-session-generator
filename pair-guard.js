'use strict';
const DEFAULT_COOLDOWN_MS=15*60*1000;
const DEFAULT_WINDOW_MS=24*60*60*1000;
const DEFAULT_MAX_ATTEMPTS=5;
class PairingGuard{
 constructor(options={}){this.cooldownMs=options.cooldownMs??DEFAULT_COOLDOWN_MS;this.windowMs=options.windowMs??DEFAULT_WINDOW_MS;this.maxAttempts=options.maxAttempts??DEFAULT_MAX_ATTEMPTS;this.active=new Set();this.cooldowns=new Map();this.attempts=new Map();}
 reserve(number,now=Date.now()){
  if(this.active.has(number))return{allowed:false,reason:'active',retryAfterSeconds:0};
  const cooldownUntil=this.cooldowns.get(number)||0;
  if(cooldownUntil>now)return{allowed:false,reason:'cooldown',retryAfterSeconds:Math.ceil((cooldownUntil-now)/1000)};
  const recent=(this.attempts.get(number)||[]).filter(timestamp=>now-timestamp<this.windowMs);
  if(recent.length>=this.maxAttempts){const retryAt=recent[0]+this.windowMs;this.attempts.set(number,recent);return{allowed:false,reason:'daily_limit',retryAfterSeconds:Math.max(1,Math.ceil((retryAt-now)/1000))};}
  recent.push(now);this.attempts.set(number,recent);this.cooldowns.set(number,now+this.cooldownMs);this.active.add(number);this.prune(now);
  return{allowed:true,reason:null,retryAfterSeconds:0};
 }
 release(number){this.active.delete(number);}
 prune(now=Date.now()){
  for(const [number,until] of this.cooldowns)if(until<=now&&!this.active.has(number))this.cooldowns.delete(number);
  for(const [number,timestamps] of this.attempts){const recent=timestamps.filter(timestamp=>now-timestamp<this.windowMs);if(recent.length)this.attempts.set(number,recent);else this.attempts.delete(number);}
 }
}
module.exports={PairingGuard,DEFAULT_COOLDOWN_MS,DEFAULT_WINDOW_MS,DEFAULT_MAX_ATTEMPTS};
