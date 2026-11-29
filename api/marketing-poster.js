const path=require('node:path');
const crypto=require('node:crypto');
process.env.FONTCONFIG_PATH=path.join(__dirname,'../fonts');
const sharp=require('sharp');
const DB='https://gyozibfurwsbdutwmgrl.supabase.co';
const BUCKET='reklam-manager-media';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEADLINES=['Nézz a meccsek mögé!','Túl sok a meccs, és kevés az időd?','Csapathírek. Forma. Statisztikák.','Minden meccsnek van háttere.','Kezdd az elemzéssel!'];
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function wrap(s,max){const lines=[];let line='';for(const w of s.split(/\s+/)){if((line+' '+w).trim().length>max&&line){lines.push(line);line=w;}else line=(line+' '+w).trim();}if(line)lines.push(line);return lines;}
function posterSvg(plan){
 if(!plan||plan.version!=='rhm_poster_v1'||!HEADLINES.includes(plan.headline)||plan.subline!=='Csapathírek. Forma. Statisztikák.'||plan.cta!=='Ismerd meg az elemzéseket!'||plan.website!=='focielemzesek.com'||plan.width!==864||plan.height!==1080||plan.format!=='jpeg'||!Number.isInteger(plan.theme_index)||plan.theme_index<0||plan.theme_index>2)throw Error('UNAPPROVED_POSTER_PLAN');
 const colors=[['#32e3ca','#baecff'],['#3ed9f1','#ff72c3'],['#a9f46a','#53d7ff']][plan.theme_index],lines=wrap(plan.headline,23);if(lines.length>3)throw Error('POSTER_COPY_TOO_LONG');
 return `<svg xmlns="http://www.w3.org/2000/svg" width="864" height="1080"><defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="#031b2a"/><stop offset="1" stop-color="#071428"/></linearGradient></defs><rect width="864" height="1080" fill="url(#bg)"/><circle cx="770" cy="100" r="280" fill="${colors[0]}" opacity=".07"/><circle cx="80" cy="780" r="300" fill="${colors[1]}" opacity=".05"/><rect x="25" y="25" width="814" height="1030" rx="28" fill="none" stroke="${colors[0]}" stroke-width="3"/><text x="62" y="110" fill="${colors[0]}" font-family="DejaVu Sans" font-size="34" font-weight="bold">FOCIELEMZÉSEK.COM</text><text x="62" y="156" fill="#c1d8e3" font-family="DejaVu Sans" font-size="18">REKLÁM · SAJÁT VÁLLALKOZÁS</text><path d="M62 200H800" stroke="${colors[0]}" opacity=".4"/><text x="62" y="320" fill="#f4fcff" font-family="DejaVu Sans" font-size="51" font-weight="bold">${lines.map((s,i)=>`<tspan x="62" dy="${i?72:0}">${esc(s)}</tspan>`).join('')}</text><text x="62" y="${360+lines.length*72}" fill="${colors[0]}" font-family="DejaVu Sans" font-size="27">${esc(plan.subline)}</text><g stroke="${colors[0]}" stroke-width="2" fill="none" opacity=".4"><rect x="86" y="690" width="692" height="170" rx="8"/><path d="M432 690V860"/><circle cx="432" cy="775" r="49"/><path d="M86 725H160V825H86M778 725H704V825H778"/></g><g fill="${colors[1]}"><circle cx="235" cy="770" r="12"/><circle cx="350" cy="720" r="12"/><circle cx="535" cy="815" r="12"/><circle cx="660" cy="750" r="12"/></g><path d="M235 770L350 720L535 815L660 750" fill="none" stroke="${colors[1]}" stroke-width="3"/><text x="62" y="944" fill="#f4fcff" font-family="DejaVu Sans" font-size="31" font-weight="bold">${esc(plan.cta)}</text><text x="62" y="1008" fill="#b8d4e2" font-family="DejaVu Sans" font-size="18">MI-vel támogatott grafika · focielemzesek.com</text></svg>`;
}
async function renderPoster(plan){const bytes=await sharp(Buffer.from(posterSvg(plan))).jpeg({quality:90,chromaSubsampling:'4:4:4'}).toBuffer();const meta=await sharp(bytes).metadata();if(meta.width!==864||meta.height!==1080||meta.format!=='jpeg'||bytes.length<1000||bytes.length>2000000)throw Error('POSTER_OUTPUT_CHECK_FAILED');return {bytes,sha256:crypto.createHash('sha256').update(bytes).digest('hex'),width:864,height:1080,mime_type:'image/jpeg',size_bytes:bytes.length};}
async function POST(request){
 const reply=(status,value)=>Response.json(value,{status,headers:{'Cache-Control':'private, no-store'}});let headers,job,authorized=false;
 try{
  const apikey=request.headers.get('apikey')||'',authorization=request.headers.get('authorization')||'';
  if(!apikey||(authorization&&!authorization.startsWith('Bearer ')))return reply(401,{error:'authentication_required'});
  headers={apikey,...(authorization?{authorization}:{}),'content-type':'application/json'};
  const rpc=async(action,payload)=>{const response=await fetch(DB+'/rest/v1/rpc/reklam_autonomy_run',{method:'POST',headers,body:JSON.stringify({p_action:action,p_payload:payload}),signal:AbortSignal.timeout(10000)});if(!response.ok){const e=Error('AUTONOMY_AUTH_OR_STATE_REJECTED');e.status=[401,403].includes(response.status)?401:422;throw e;}return response.json();};
  const raw=await request.text();if(raw.length>4000)return reply(413,{error:'payload_too_large'});let p;try{p=JSON.parse(raw);}catch{return reply(400,{error:'invalid_json'});}
  if(!['render','access'].includes(p.mode)||!UUID.test(p.claim_token||'')||!UUID.test((p.mode==='render'?p.asset_id:p.publication_id)||''))return reply(400,{error:'invalid_claim'});
  const bound=await rpc(p.mode==='render'?'media_claim':'asset_access',p.mode==='render'?{asset_id:p.asset_id,claim_token:p.claim_token}:{publication_id:p.publication_id,claim_token:p.claim_token});
  authorized=true;if(p.mode==='render')job={asset_id:p.asset_id,claim_token:p.claim_token};
  const bucket=await fetch(DB+'/storage/v1/bucket/'+BUCKET,{headers,signal:AbortSignal.timeout(10000)});if(!bucket.ok||(await bucket.json()).public!==false)throw Error('PRIVATE_BUCKET_REQUIRED');
  const sign=async storagePath=>{if(!/^autonomy\/[a-f0-9-]{36}\.jpg$/.test(storagePath||''))throw Error('REGISTERED_POSTER_PATH_REQUIRED');const r=await fetch(DB+'/storage/v1/object/sign/'+BUCKET+'/'+storagePath,{method:'POST',headers,body:JSON.stringify({expiresIn:3600}),signal:AbortSignal.timeout(10000)});if(!r.ok)throw Error('POSTER_SIGN_FAILED');const d=await r.json();if(typeof d.signedURL!=='string'||!d.signedURL.startsWith('/object/sign/'+BUCKET+'/'+storagePath+'?'))throw Error('INVALID_SIGNED_POSTER_URL');return DB+'/storage/v1'+d.signedURL;};
  if(p.mode==='access'){
   if(!/^[a-f0-9]{64}$/.test(bound.sha256||''))throw Error('ASSET_HASH_REQUIRED');let url;
   if(bound.external_url){const u=new URL(bound.external_url);if(u.protocol!=='https:'||u.hostname!=='static.metricool.com')throw Error('UNAPPROVED_EXTERNAL_ASSET');url=u.href;}else url=await sign(bound.storage_path);
   return reply(200,{status:'verified_access',asset_id:bound.asset_id,sha256:bound.sha256,media_url:url,expires_at:new Date(Date.now()+3600000).toISOString()});
  }
  if(bound.asset_id!==p.asset_id||bound.storage_path!=='autonomy/'+p.asset_id+'.jpg')throw Error('POSTER_BINDING_MISMATCH');
  const rendered=await renderPoster(bound.plan),storagePath=bound.storage_path;
  const upload=await fetch(DB+'/storage/v1/object/'+BUCKET+'/'+storagePath,{method:'POST',headers:{...headers,'content-type':'image/jpeg','x-upsert':'false'},body:rendered.bytes,signal:AbortSignal.timeout(20000)});if(!upload.ok)throw Error('PRIVATE_POSTER_UPLOAD_FAILED');
  const downloaded=await fetch(DB+'/storage/v1/object/authenticated/'+BUCKET+'/'+storagePath,{headers,signal:AbortSignal.timeout(15000)});if(!downloaded.ok)throw Error('PRIVATE_POSTER_READBACK_FAILED');const bytes=Buffer.from(await downloaded.arrayBuffer());if(crypto.createHash('sha256').update(bytes).digest('hex')!==rendered.sha256)throw Error('POSTER_READBACK_HASH_MISMATCH');
  const receipt={...rendered,bytes:undefined,storage_path:storagePath,storage_private:true,readback_verified:true,publication_executed:false};
  await rpc('media_complete',{...job,receipt});const url=await sign(storagePath);
  return reply(200,{status:'complete',asset_id:p.asset_id,receipt,media_url:url,expires_at:new Date(Date.now()+3600000).toISOString()});
 }catch(error){
  if(authorized&&job&&headers)try{await fetch(DB+'/rest/v1/rpc/reklam_autonomy_run',{method:'POST',headers,body:JSON.stringify({p_action:'media_failed',p_payload:{...job,error:String(error.message||'poster_failed').slice(0,160)}}),signal:AbortSignal.timeout(5000)});}catch{}
  return reply(error.status||422,{error:authorized?'poster_requires_review':'authentication_or_claim_rejected',automatic_retry:false});
 }
}
module.exports={POST,renderPoster,posterSvg};
