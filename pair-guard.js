'use strict';
/**
 * Prevents duplicate simultaneous pairing attempts for one phone number.
 * No cooldown, daily quota, or time-based restriction is applied.
 */
class PairingGuard{
 constructor(){this.active=new Set();}
 reserve(number){
  if(this.active.has(number))return{allowed:false,reason:'active'};
  this.active.add(number);
  return{allowed:true,reason:null};
 }
 release(number){this.active.delete(number);}
}
module.exports={PairingGuard};
