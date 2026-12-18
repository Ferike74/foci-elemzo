import pathlib,json,base64,re,time
from playwright.sync_api import sync_playwright
B=pathlib.Path(__file__).parents[2]
html=re.sub(r'<script[^>]*\bsrc="[^"]+"[^>]*></script>','',(B/'index.html').read_text())
html=html.replace('</head>','<style>.hidden{display:none!important}</style><script>'+(B/'single-session.js').read_text()+'</script></head>')
uid='00000000-0000-4000-8000-000000000001'; sessions={};high=None;serial=0;results=[];calls=[]
def sid(s):return None if not s else json.loads(base64.urlsafe_b64decode(s['access_token'].split('.')[1]+'=='))['session_id']
def new_session():
 global serial
 serial+=1;k='00000000-0000-4000-8000-'+f'{serial:012d}';claims={'sub':uid,'session_id':k,'iat':int(time.time())}
 s={'user':{'id':uid,'email':'fixture@example.invalid'},'access_token':'h.'+base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=')+'.s','expires_at':int(time.time())+3600};sessions[k]=s;return s
def valid(s):return bool(s and sessions and sid(s)==high and sid(s)==list(sessions)[-1])
def rpc(_source,arg):
 global high
 s=arg['session'];k=sid(s);name=arg['method'];calls.append(name)
 if name=='claim_current_web_session' and sessions and k==list(sessions)[-1] and (high is None or k>=high):high=k
 return {'data':valid(s)}
MOCK='''() => {
 window.fx={session:null,owner:false,networkError:false,delay:0,outs:[],claims:0,invokes:0};
 const client={auth:{getSession:async()=>({data:{session:fx.session}}),onAuthStateChange:cb=>{window.authCallback=cb},
 signInWithPassword:async()=>{fx.session=await serverLogin();authCallback('SIGNED_IN',fx.session);return{data:{session:fx.session}}},
 signUp:async()=>{fx.session=await serverLogin();authCallback('SIGNED_IN',fx.session);return{data:{session:fx.session}}},
 signOut:async opt=>{fx.outs.push(opt);await serverLogout(fx.session);fx.session=null;authCallback('SIGNED_OUT',null);return{}},
 updateUser:async()=>({}),resetPasswordForEmail:async()=>({})},
 rpc:async method=>fx.networkError?{error:{message:'offline'}}:serverRpc({method,session:fx.session}),
 channel:()=>{const ch={on:(_t,_f,cb)=>{fx.notify=cb;return ch},subscribe:()=>ch};return ch},removeChannel:async()=>{fx.notify=null},
 functions:{invoke:async()=>{fx.invokes++;return{error:{message:'no real checkout permitted'}}}},
 from:table=>{const q={select:()=>q,eq:()=>q,order:async()=>({data:[]}),maybeSingle:async()=>{
 const allowed=await serverValid(fx.session);if(table==='site_owners')return{data:allowed&&fx.owner?{user_id:fx.session.user.id}:null};
 if(table==='subscriptions')return{data:allowed?{status:'active',stripe_subscription_id:'fixture-sub',stripe_customer_id:'fixture-customer',current_period_end:new Date(Date.now()+3600000).toISOString()}:null};
 if(table==='match_analyses'){const data=allowed?{id:1,full_html:'<h2>Védett tesztelemzés</h2><p>Csak az aktív munkamenetnek.</p>'}:null;await new Promise(r=>setTimeout(r,fx.delay));return{data}}return{data:null}}};return q;}
 };window.supabase={createClient:()=>client};
}'''
with sync_playwright() as pw:
 browser=pw.chromium.launch(executable_path='/usr/bin/chromium',headless=True,args=['--no-sandbox'])
 def page(initial=None):
  ctx=browser.new_context();p=ctx.new_page();p.expose_binding('serverLogin',lambda _s:new_session());p.expose_binding('serverRpc',rpc);p.expose_binding('serverValid',lambda _s,s:valid(s));p.expose_binding('serverLogout',lambda _s,s:sessions.pop(sid(s),None))
  p.add_init_script('('+MOCK+')()')
  if initial:p.add_init_script('window.addEventListener("DOMContentLoaded",()=>{}, {once:true});')
  p.route('**/*',lambda route:route.fulfill(content_type='text/html',body=html) if route.request.is_navigation_request() else route.abort());p.goto('https://www.focielemzesek.com/');return p
 def login(p):
  p.evaluate('openLoginModal()');p.fill('#login-email','fixture@example.invalid');p.fill('#login-password','fixture-password');p.evaluate('handleLogin({preventDefault(){}})');p.wait_for_timeout(30)
  assert p.evaluate('!!fx.session') and 'Bejelentkezve:' in p.locator('#user-status').inner_text()
 def analysis(p):
  p.evaluate("openAnalysisForMatch({id:1,fixture_id:1,match_title:'Teszt – Mérkőzés',league_name:'Premier League'})")
  assert 'Védett tesztelemzés' in p.locator('#modal-html-container').inner_text()
 def ok(name):results.append({'check':name,'passed':True})
 a=page();login(a);analysis(a);old=a.evaluate('fx.session');ok('First isolated browser login can view entitled protected analysis')
 b=page();login(b);a.evaluate('fx.notify?.({})');a.wait_for_timeout(50)
 assert a.evaluate('fx.session') is None and a.locator('#modal-html-container').inner_text()=='' and a.evaluate('currentActiveMatch===null&&analysisGrant===null')
 assert a.evaluate('JSON.stringify(fx.outs)')=='[{"scope":"local"}]' and 'Másik eszközön' in a.locator('#session-replaced-notice').inner_text();analysis(b)
 ok('Second independent browser login clears old rendered HTML, logs out only old device and leaves new browser working')
 a.evaluate('(s)=>{fx.session=s}',old);a.evaluate('currentSession().catch(()=>null)');assert a.evaluate('fx.session') is None and b.evaluate('!!fx.session');ok('Displaced old JWT cannot reactivate or log out new device')
 b.evaluate('fx.networkError=true');b.evaluate('webSessionGuard.checkNow().catch(()=>null)');assert b.evaluate('!!fx.session') and b.locator('#modal-html-container').inner_text()=='';b.evaluate('fx.networkError=false');analysis(b);ok('Transient verification failure clears protected view, preserves credentials and recovers')
 refreshed=b.evaluate('fx.session');claims=json.loads(base64.urlsafe_b64decode(refreshed['access_token'].split('.')[1]+'=='));claims['iat']+=30;refreshed['access_token']='h.'+base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=')+'.s'
 b.evaluate('(s)=>{fx.session=s;authCallback("TOKEN_REFRESHED",s)}',refreshed);b.wait_for_timeout(30);assert b.evaluate('!!fx.session') and b.evaluate('fx.outs.length')==0;ok('Token refresh keeps same native session active')
 tab=page();tab.evaluate('(s)=>{fx.session=s;authCallback("INITIAL_SESSION",s)}',refreshed);tab.wait_for_timeout(30);tab.evaluate('currentSession()');assert b.evaluate('!!fx.session') and tab.evaluate('!!fx.session');ok('Two tabs sharing the same native session remain active')
 b.evaluate('fx.delay=150;window.pendingAnalysis=openAnalysisForMatch({id:1,fixture_id:1,match_title:"Teszt – Mérkőzés",league_name:"Premier League"})');b.wait_for_timeout(20);login(a);b.evaluate('fx.notify?.({})');b.wait_for_timeout(210)
 assert b.evaluate('fx.session') is None and b.locator('#modal-html-container').inner_text()=='';analysis(a);ok('Late content response cannot reopen protected analysis after replacement')
 current=a.evaluate('fx.session');a.evaluate('fx.notify?.({})');a.wait_for_timeout(30);assert a.evaluate('fx.session')==current;ok('Delayed replacement notification verifies authority before signing out current session')
 a.evaluate('handleLogout()');assert a.evaluate('fx.outs.at(-1).scope')=='local';ok('Manual logout is local and does not globally revoke other sessions')
 browser.close()
(B/'browser-test-results.json').write_text(json.dumps({'checks':results,'passed':len(results),'scope':'Two isolated Chromium contexts, shared simulated session authority; no real user account, email, subscription or payment calls. Database RLS authority tested separately in rollback-only SQL.'},ensure_ascii=False,indent=2))
print(json.dumps({'browser_checks_passed':len(results)},ensure_ascii=False))
