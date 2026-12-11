'use strict';
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const express=require('express');
const pino=require('pino');
const {default:makeWASocket,useMultiFileAuthState,jidNormalizedUser}=require('@dnuzi/baileys');
const {encodeAuthFolder}=require('./session-codec');
const {PairingGuard}=require('./pair-guard');
const router=express.Router();
const TEMP_ROOT=path.join(__dirname,'temp');
const CODE_ALPHABET='0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const pairingGuard=new PairingGuard({
 cooldownMs:Number(process.env.PAIR_NUMBER_COOLDOWN_MS)||15*60*1000,
 windowMs:24*60*60*1000,
 maxAttempts:Number(process.env.PAIR_NUMBER_MAX_DAILY)||5
});
const recentRequests=new Map();
const IP_COOLDOWN_MS=60*1000;
const logger=pino({level:process.env.LOG_LEVEL||'warn'});
function makePairCode(){let value='';for(let i=0;i<8;i++)value+=CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];return value;}
function removeDirectory(directory){try{fs.rmSync(directory,{recursive:true,force:true});}catch(error){logger.warn({error:error.message},'Temporary session cleanup failed');}}
function normalizeNumber(value){return String(value||'').replace(/\D/g,'');}
function retryResponse(res,result){
 if(result.retryAfterSeconds>0)res.setHeader('Retry-After',String(result.retryAfterSeconds));
 if(result.reason==='active')return res.status(409).json({error:'A pairing request for this number is already running. Wait for it to finish.',code:'PAIRING_ALREADY_ACTIVE'});
 if(result.reason==='daily_limit'){const hours=Math.ceil(result.retryAfterSeconds/3600);return res.status(429).json({error:'Daily pairing limit reached for this number. Try again in approximately '+hours+' hour(s).',code:'PAIRING_DAILY_LIMIT',retryAfterSeconds:result.retryAfterSeconds});}
 const minutes=Math.max(1,Math.ceil(result.retryAfterSeconds/60));
 return res.status(429).json({error:'A pairing code was recently requested for this number. Please wait '+minutes+' minute(s) before requesting another.',code:'PAIRING_COOLDOWN',retryAfterSeconds:result.retryAfterSeconds});
}
router.get('/',async(req,res)=>{
 const number=normalizeNumber(req.query.number);
 const ip=req.ip||req.socket.remoteAddress||'unknown';
 if(!/^[1-9]\d{7,14}$/.test(number))return res.status(400).json({error:'Enter a valid WhatsApp number with its country code.'});
 const now=Date.now();
 const previous=recentRequests.get(ip)||0;
 const ipWait=IP_COOLDOWN_MS-(now-previous);
 if(ipWait>0){res.setHeader('Retry-After',String(Math.ceil(ipWait/1000)));return res.status(429).json({error:'Too many pairing requests from this connection. Please wait before trying again.',code:'IP_RATE_LIMIT',retryAfterSeconds:Math.ceil(ipWait/1000)});}
 const reservation=pairingGuard.reserve(number,now);
 if(!reservation.allowed)return retryResponse(res,reservation);
 recentRequests.set(ip,now);
 if(recentRequests.size>5000){for(const [key,timestamp] of recentRequests){if(now-timestamp>IP_COOLDOWN_MS*2)recentRequests.delete(key);}}
 const requestId=crypto.randomBytes(12).toString('hex');
 const tempDir=path.join(TEMP_ROOT,requestId);
 const silentLogger=pino({level:'silent'});
 let currentSocket=null,pairingRequested=false,completed=false,cleaned=false,reconnecting=false,reconnectAttempts=0;
 let saveQueue=Promise.resolve(),lifecycleTimer=null,startupTimer=null;
 function cleanup(){
  if(cleaned)return;
  cleaned=true;
  if(lifecycleTimer)clearTimeout(lifecycleTimer);
  if(startupTimer)clearTimeout(startupTimer);
  pairingGuard.release(number);
  removeDirectory(tempDir);
  try{currentSocket?.ws?.close();}catch(_){}
 }
 function failBeforeCode(status,message){if(!res.headersSent&&!res.writableEnded)res.status(status).json({error:message});cleanup();}
 async function startSocket(){
  if(cleaned||completed)return;
  try{
   fs.mkdirSync(tempDir,{recursive:true});
   const {state,saveCreds}=await useMultiFileAuthState(tempDir);
   const sock=makeWASocket({auth:state,logger:silentLogger,printQRInTerminal:false,syncFullHistory:false,markOnlineOnConnect:false,connectTimeoutMs:30000,defaultQueryTimeoutMs:30000,keepAliveIntervalMs:20000});
   currentSocket=sock;
   sock.ev.on('creds.update',()=>{saveQueue=saveQueue.then(()=>saveCreds()).catch(error=>{logger.error({error:error.message},'Could not persist auth update');});});
   sock.ev.on('connection.update',async(update)=>{
    const {connection,lastDisconnect,qr}=update;
    if(qr&&!pairingRequested&&!completed&&!cleaned){
     pairingRequested=true;
     try{
      const code=await sock.requestPairingCode(number,makePairCode());
      if(!res.headersSent&&!res.writableEnded)res.status(200).json({code});
      lifecycleTimer=setTimeout(()=>{if(!completed){logger.warn({requestId},'Pairing request expired');cleanup();}},180000);
     }catch(error){logger.error({error:error.message,requestId},'Pairing code request failed');failBeforeCode(502,'Could not create a pairing code. Please try again later.');}
    }
    if(connection==='open'&&!completed&&!cleaned){
     completed=true;
     try{
      await new Promise(resolve=>setTimeout(resolve,1200));
      await saveQueue;await saveCreds();
      const sessionId=encodeAuthFolder(tempDir);
      if(sessionId.length>60000)throw new Error('The generated session is too large to deliver safely.');
      const ownJid=jidNormalizedUser(sock.user?.id||'');
      if(!ownJid)throw new Error('Could not identify the linked WhatsApp account.');
      const sessionMessage=await sock.sendMessage(ownJid,{text:sessionId});
      await sock.sendMessage(ownJid,{text:['SHAVIYA session generated successfully.','','Copy the complete SHAVIYA~ session ID above into your bot SESSION_ID setting.','Keep it private. Anyone with this ID may be able to access the linked session.','','All authentication key files are included in this compact session.'].join('\n')},{quoted:sessionMessage});
      logger.info({requestId},'Session generated and delivered to the linked account');
      setTimeout(cleanup,1500);
     }catch(error){
      logger.error({error:error.message,requestId},'Session generation failed');
      try{const ownJid=jidNormalizedUser(sock.user?.id||'');if(ownJid)await sock.sendMessage(ownJid,{text:'Session generation failed. Please try pairing again. Error: '+error.message});}catch(_){}
      cleanup();
     }
     return;
    }
    if(connection==='close'&&!completed&&!cleaned&&!reconnecting){
     const statusCode=lastDisconnect?.error?.output?.statusCode;
     if(statusCode===401||statusCode===440||reconnectAttempts>=4){
      logger.warn({statusCode,requestId},'Pairing socket closed permanently');
      if(!res.headersSent)failBeforeCode(502,'The WhatsApp connection closed. Please request a new pairing code.');else cleanup();
      return;
     }
     reconnecting=true;reconnectAttempts++;
     setTimeout(async()=>{reconnecting=false;if(!cleaned&&!completed)await startSocket();},statusCode===515?700:1200);
    }
   });
  }catch(error){logger.error({error:error.message,requestId},'Pairing socket initialization failed');failBeforeCode(500,'The pairing service could not start. Please try again later.');}
 }
 startupTimer=setTimeout(()=>{if(!pairingRequested&&!completed&&!cleaned)failBeforeCode(504,'WhatsApp did not respond in time. Please try again later.');},45000);
 await startSocket();
});
module.exports=router;
