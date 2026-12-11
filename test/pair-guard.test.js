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
