'use strict';
(() => {
const cfg=window.HEALTH_CONFIG;
const base=cfg.url.replace(/\/$/,'');
const sessionKey='health-archive-session-v1';
let session=null, membership=null, refreshInFlight=null, logoutHook=()=>{};
function configured(){return /^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(base)&&!!cfg.publishableKey}
function persist(s){session=s; if(s){sessionStorage.setItem(sessionKey,JSON.stringify(s))}else{sessionStorage.removeItem(sessionKey);membership=null}}
try{session=JSON.parse(sessionStorage.getItem(sessionKey)||'null')}catch{sessionStorage.removeItem(sessionKey)}
const fragment=new URLSearchParams(location.hash.slice(1));
if(fragment.has('access_token')||fragment.has('error')){history.replaceState(null,'',location.pathname);if(fragment.has('access_token')&&fragment.has('refresh_token')){persist({access_token:fragment.get('access_token'),refresh_token:fragment.get('refresh_token'),expires_at:Date.now()/1000+Math.max(0,Number(fragment.get('expires_in')||0))})}}
function hasSession(){return !!session}
async function magic(email){await request('/auth/v1/otp',{method:'POST',auth:false,body:{email,create_user:false}})}
async function changePassword(password){if(password.length<12)throw Error('Не менее 12 символов');await request('/auth/v1/user',{method:'PUT',body:{password}})}

async function request(path,{method='GET',body,auth=true,headers={},raw=false}={}){
 if(!configured())throw Error('Хранилище ещё не подключено.');
 if(auth)await token();
 const h={apikey:cfg.publishableKey,...headers};
 if(auth)h.Authorization='Bearer '+session.access_token;
 if(body!==undefined && !(body instanceof Blob)){h['Content-Type']='application/json';body=JSON.stringify(body)}
 const r=await fetch(base+path,{method,headers:h,body,cache:'no-store',redirect:'error',referrerPolicy:'no-referrer'});
 if(!r.ok){let j={};try{j=await r.json()}catch{};throw Error(j.msg||j.message||j.error_description||j.error||'Ошибка '+r.status)}
 if(raw)return r.blob();
 if(r.status===204)return null;
 const txt=await r.text();return txt?JSON.parse(txt):null;
}
async function token(){
 if(!session)throw Error('Войдите в аккаунт');
 if(session.expires_at>Date.now()/1000+45)return session.access_token;
 if(!refreshInFlight)refreshInFlight=(async()=>{try{let latest=JSON.parse(sessionStorage.getItem(sessionKey)||'null');if(latest&&latest.access_token!==session.access_token&&latest.expires_at>Date.now()/1000+45){session=latest;return session.access_token}const r=await request('/auth/v1/token?grant_type=refresh_token',{method:'POST',body:{refresh_token:session.refresh_token},auth:false});persist({...r,expires_at:Date.now()/1000+r.expires_in});return session.access_token}catch(e){if(navigator.onLine&&/invalid|expired|refresh token|Ошибка 40[01]/i.test(e.message)){persist(null);logoutHook()}throw e}finally{refreshInFlight=null}})();
 return refreshInFlight;
}
async function login(email,password){const r=await request('/auth/v1/token?grant_type=password',{method:'POST',body:{email,password},auth:false});persist({...r,expires_at:Date.now()/1000+r.expires_in});try{await getMembership()}catch(e){persist(null);throw e}}
async function getMembership(){if(membership)return membership;let rows=await request('/rest/v1/health_access?select=archive_id,role&limit=2');if(rows.length!==1)throw Error('У аккаунта нет доступа к архиву');membership=rows[0];return membership}
async function logout(){try{if(session)await request('/auth/v1/logout',{method:'POST'})}finally{persist(null);logoutHook()}}
async function getRecords(){const {archive_id}=await getMembership();let result=[],n=0;while(true){let chunk=await request('/rest/v1/health_records?archive_id=eq.'+encodeURIComponent(archive_id)+'&select=kind,id,title,date,status,data,created,updated&order=kind.asc,id.asc&limit=500&offset='+n);result.push(...chunk);if(chunk.length<500)return result;n+=500}}
const validKinds=new Set(['goals','roadmap','conditions','factors','events','visits','reminders','medications','med_intakes','biomarkers','biomarker_results','organs','activity','metrics','doctors','clinics','checkups','notes','documents','profile','settings']);
function normalize(r,archive_id){if(!r||!validKinds.has(r.kind)||typeof r.title!=='string'||!r.title.trim()||r.title.length>300)throw Error('Некорректная запись');return {archive_id,kind:r.kind,id:r.id||crypto.randomUUID(),title:r.title,date:String(r.date||''),status:String(r.status||''),data:r.data&&typeof r.data==='object'&&!Array.isArray(r.data)?r.data:{}}}
async function save(r){const {archive_id}=await getMembership();return request('/rest/v1/health_records?on_conflict=archive_id,kind,id',{method:'POST',body:normalize(r,archive_id),headers:{Prefer:'resolution=merge-duplicates,return=minimal'}})}
const objectPath=p=>p.split('/').map(encodeURIComponent).join('/');
async function remove(r,document=false){const {archive_id}=await getMembership();if(document){const rows=await request('/rest/v1/health_records?archive_id=eq.'+archive_id+'&kind=eq.documents&id=eq.'+encodeURIComponent(r.id)+'&select=data');const path=rows[0]?.data?.path;if(path)await request('/storage/v1/object/medical-files/'+objectPath(path),{method:'DELETE'})}await request('/rest/v1/health_records?archive_id=eq.'+archive_id+'&kind=eq.'+encodeURIComponent(r.kind)+'&id=eq.'+encodeURIComponent(r.id),{method:'DELETE'})}
async function extractPdf(file){try{const pdfjs=await import('./vendor/pdf.min.mjs');pdfjs.GlobalWorkerOptions.workerSrc=new URL('./vendor/pdf.worker.min.mjs',location.href).href;const doc=await pdfjs.getDocument({data:new Uint8Array(await file.arrayBuffer()),isEvalSupported:false,useSystemFonts:false,disableFontFace:true,useWasm:false}).promise;let parts=[];try{for(let i=1;i<=Math.min(doc.numPages,100);i++){let pg=await doc.getPage(i),tc=await pg.getTextContent();parts.push(tc.items.map(x=>x.str||'').join(' '));if(parts.join(' ').length>=100000)break}return parts.join('\n').slice(0,100000)}finally{await doc.destroy()}}catch{return ''}}
async function upload(file){if(!file||file.size>10485760)throw Error('Размер файла до 10 МБ');const {archive_id}=await getMembership();const id=crypto.randomUUID(),path=archive_id+'/'+id;let extracted_text='';if(/^text\//.test(file.type)||/\.(txt|csv|md)$/i.test(file.name))extracted_text=(await file.text()).slice(0,100000);else if(file.type==='application/pdf'||/\.pdf$/i.test(file.name))extracted_text=await extractPdf(file);
 await request('/storage/v1/object/medical-files/'+objectPath(path),{method:'POST',body:file,headers:{'Content-Type':file.type||'application/octet-stream','x-upsert':'false'}});
 try{await save({kind:'documents',id,title:file.name,date:new Date().toISOString().slice(0,10),data:{path,filename:file.name,uploaded:true,size:file.size,content_type:file.type,extracted_text}})}catch(e){try{await request('/storage/v1/object/medical-files/'+objectPath(path),{method:'DELETE'})}catch{}throw e}}
async function download(r){if(!r?.data?.path)throw Error('Файл не прикреплён');const blob=await request('/storage/v1/object/authenticated/medical-files/'+objectPath(r.data.path),{raw:true});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=r.data.filename||r.title;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1500)}
async function importRecords(source,preview){const {archive_id}=await getMembership();const arr=Array.isArray(source)?source:source.records;if(!Array.isArray(arr)||arr.length>10000)throw Error('Некорректный архив');const rows=arr.map(r=>normalize(r,archive_id));if(preview)return {count:rows.length};let old=await getRecords(),keys=new Set(old.map(r=>r.kind+':'+r.id)),fresh=rows.filter(r=>!keys.has(r.kind+':'+r.id));for(let i=0;i<fresh.length;i+=100)await request('/rest/v1/health_records?on_conflict=archive_id,kind,id',{method:'POST',body:fresh.slice(i,i+100),headers:{Prefer:'resolution=ignore-duplicates,return=minimal'}});return {imported:fresh.length,skipped:rows.length-fresh.length}}
window.HealthBackend={configured,hasSession,login,magic,changePassword,logout,getRecords,save,remove,upload,download,importRecords, onLogout:f=>logoutHook=f};
})();
