const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const code=fs.readFileSync(__dirname+'/../../single-session.js','utf8');
const UID='00000000-0000-4000-8000-000000000001';
function token(id,revision=1){return 'header.'+Buffer.from(JSON.stringify({sub:UID,session_id:id,iat:revision})).toString('base64url')+'.signature';}
function session(n,revision=1){const id='00000000-0000-4000-8000-'+String(n).padStart(12,'0');return {user:{id:UID,email:'fixture@example.invalid'},access_token:token(id,revision)};}
const key=s=>s&&JSON.parse(Buffer.from(s.access_token.split('.')[1],'base64url')).session_id;
function setup(){
 const w={atob,clearInterval(){},setInterval(){return 1}};vm.runInNewContext(code,w);
 const server={native:[],high:null,clients:[],add(s){this.native.push(key(s));},valid(s){return !!s&&key(s)===this.high&&key(s)===this.native.at(-1)},emit(){for(const c of this.clients)queueMicrotask(()=>c.notice?.())}};
 function client(s){const c={session:s,outs:[],notices:0,clears:0,identities:0,rpcCalls:[],error:null,reply:undefined,pending:null,
  auth:{getSession:async()=>({data:{session:c.session}}),signOut:async opts=>{c.outs.push(opts);server.native=server.native.filter(x=>x!==key(c.session));c.session=null;c.guard.observe(null);return{}}},
  rpc:async name=>{c.rpcCalls.push(name);if(c.pending)return c.pending;if(c.error)return{error:c.error};if(c.reply!==undefined)return{data:c.reply};
   if(name==='claim_current_web_session'&&key(c.session)===server.native.at(-1)&&(!server.high||key(c.session)>=server.high)){server.high=key(c.session);server.emit()}
   return{data:server.valid(c.session)};},
  channel:()=>{const ch={on:(_t,_f,fn)=>{c.notice=fn;return ch},subscribe:()=>ch};return ch},removeChannel:async()=>{c.notice=null}};
 c.guard=w.FociSessionGuard.create(c,{onReplaced:()=>c.notices++,onUnverified:()=>c.clears++,onIdentityChange:()=>c.identities++});server.clients.push(c);return c;}
 return{server,client,w};
}
const wait=()=>new Promise(r=>setTimeout(r,5));let passed=0;
(async()=>{
 let t=setup(),a=t.client(session(1));t.server.add(a.session);await a.guard.ensure(a.session);assert(t.server.valid(a.session));passed++;
 const b=t.client(session(2));t.server.add(b.session);await b.guard.ensure(b.session);await wait();assert.equal(a.session,null);assert.equal(a.notices,1);assert.equal(JSON.stringify(a.outs),JSON.stringify([{scope:'local'}]));assert(t.server.valid(b.session));passed++;
 a.session=session(1);await assert.rejects(a.guard.ensure(a.session),/session_replaced/);assert(t.server.valid(b.session));passed++;
 await b.auth.signOut({scope:'local'});a.session=session(1);t.server.native.push(key(a.session));await assert.rejects(a.guard.ensure(a.session),/session_replaced/);assert.equal(t.server.high,key(session(2)));passed++;
 t=setup();a=t.client(session(1));t.server.add(a.session);await a.guard.ensure(a.session);const tab=t.client(a.session);await tab.guard.ensure(tab.session);await wait();assert(a.session&&tab.session);passed++;
 a.session=session(1,99);await a.guard.ensure(a.session);assert.equal(a.outs.length,0);assert.equal(t.server.high,key(a.session));passed++;
 a.error={message:'offline'};await assert.rejects(a.guard.ensure(a.session),/session_check_unavailable/);assert(a.session&&a.clears>0);assert.equal(a.outs.length,0);a.error=null;await a.guard.ensure(a.session);passed++;
 a.reply=null;await assert.rejects(a.guard.ensure(a.session),/session_check_unavailable/);assert(a.session);a.reply=undefined;passed++;
 let release;a.pending=new Promise(r=>release=r);const old=a.session;const running=a.guard.ensure(old);await wait();a.session=session(2);t.server.add(a.session);a.guard.observe(a.session);release({data:false});await assert.rejects(running,/session_changed/);assert.equal(a.outs.length,0);assert.equal(key(a.session),key(session(2)));passed++;
 a.pending=null;await a.guard.ensure(a.session);await assert.rejects(a.guard.ensure(old),/session_changed/);assert.equal(a.outs.length,0);passed++;
 await assert.rejects(a.guard.ensure({user:{id:UID},access_token:'bad'}),/session_invalid/);passed++;
 console.log(JSON.stringify({checks_passed:passed,scope:'module: takeover, persistence, token refresh, tabs, offline, malformed data and stale responses'}));
})().catch(e=>{console.error(e);process.exit(1)});
