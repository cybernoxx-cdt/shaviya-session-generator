'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {PairingGuard}=require('../pair-guard');
test('blocks a second simultaneous pairing for the same number',()=>{
 const guard=new PairingGuard();
 assert.equal(guard.reserve('94770000000').allowed,true);
 assert.equal(guard.reserve('94770000000').reason,'active');
});
test('allows immediate retry after the previous pairing is released (no cooldown)',()=>{
 const guard=new PairingGuard();
 assert.equal(guard.reserve('94770000000').allowed,true);
 guard.release('94770000000');
 assert.equal(guard.reserve('94770000000').allowed,true);
});
test('caps the total number of simultaneous pairings',()=>{
 const guard=new PairingGuard(2);
 assert.equal(guard.reserve('94770000000').allowed,true);
 assert.equal(guard.reserve('94771111111').allowed,true);
 const third=guard.reserve('94772222222');
 assert.equal(third.allowed,false);
 assert.equal(third.reason,'busy');
 // Releasing one slot lets the next pairing in; the cap is about
 // concurrent sockets, not a per-number limit.
 guard.release('94770000000');
 assert.equal(guard.reserve('94772222222').allowed,true);
});
test('the default cap is 10 simultaneous pairings',()=>{
 const guard=new PairingGuard();
 for(let i=0;i<10;i++) assert.equal(guard.reserve('9477000000'+i).allowed,true);
 assert.equal(guard.reserve('94779999999').reason,'busy');
});
test('pairing locks are isolated by phone number',()=>{
 const guard=new PairingGuard();
 assert.equal(guard.reserve('94770000000').allowed,true);
 assert.equal(guard.reserve('94771111111').allowed,true);
});
test('releasing one number does not release another number lock',()=>{
 const guard=new PairingGuard();
 guard.reserve('94770000000');
 guard.reserve('94771111111');
 guard.release('94770000000');
 assert.equal(guard.reserve('94770000000').allowed,true);
 assert.equal(guard.reserve('94771111111').reason,'active');
});
