const KANDD_SUPABASE_URL='https://hfqallzmxsmkiqmolzui.supabase.co';
const KANDD_SUPABASE_KEY='sb_publishable_O7ZvBkAu8JH939O0ylNOkA_Y7aYEnQr';
const kanddDb=window.kanddDb || (window.kanddDb=window.supabase.createClient(KANDD_SUPABASE_URL,KANDD_SUPABASE_KEY));
async function kanddUser(){const {data}=await kanddDb.auth.getUser();return data.user||null}
async function kanddProfile(){const u=await kanddUser();if(!u)return null;const {data}=await kanddDb.from('profiles').select('*').eq('user_id',u.id).maybeSingle();return data}
async function kanddSignOut(){await kanddDb.auth.signOut();location.href='index.html'}
async function kanddSaveProgress(itemType,itemKey,completed=false,score=null,metadata={}){const u=await kanddUser();if(!u)return false;const row={user_id:u.id,item_type:itemType,item_key:itemKey,completed,score,metadata,updated_at:new Date().toISOString()};const {error}=await kanddDb.from('progress').upsert(row,{onConflict:'user_id,item_type,item_key'});if(error){console.error(error);return false}return true}
async function kanddLoadProgress(){const u=await kanddUser();if(!u)return [];const {data,error}=await kanddDb.from('progress').select('*').eq('user_id',u.id);if(error){console.error(error);return []}return data||[]}
// Legacy records have no verified account owner. Never import them automatically.
async function kanddImportLocalProgress(){return {ok:false,count:0,reason:'legacy-import-disabled'}}

// B3 foundation: explicit account ownership; no implicit legacy fallback.
window.kanddProgressStore = (() => {
 const prefix='kandd-progress-v2:';
 const validKey=/^(lesson(?:[1-9]|1[0-2])(?:Score|Complete|Parts)|review14Complete|review58Complete|review58Knowledge|finalAssessment(?:Complete|Score|Rubric|Date)|certificate(?:Student|Teacher)Name|kandd-lesson[56]-.+)$/;
 async function open(){
  const user=await kanddUser();
  if(!user)throw new Error('Sign in required for account progress');
  const owner=user.id;
  const keyFor=key=>{if(!validKey.test(key))throw new Error('Unsupported progress key');return prefix+owner+':'+key};
  let active=true;
  const {data:{subscription}}=kanddDb.auth.onAuthStateChange((event,session)=>{
   if(!session || session.user.id!==owner)active=false;
  });
  const assertActive=()=>{if(!active)throw new Error('Account changed; reopen progress storage')};
  try{
   const current=await kanddUser();
   if(!current || current.id!==owner)throw new Error('Account changed');
   assertActive();
  }catch(error){subscription.unsubscribe();throw error}
  return Object.freeze({
   owner,
   get(key){assertActive();return localStorage.getItem(keyFor(key))},
   set(key,value){assertActive();localStorage.setItem(keyFor(key),String(value))},
   remove(key){assertActive();localStorage.removeItem(keyFor(key))},
   close(){active=false;subscription.unsubscribe()}
  });
 }
 return Object.freeze({open});
})();

// B3B: opt-in lesson API. Legacy callers are unchanged until B3C.
window.kanddLessonProgress = (() => {
 const pendingPrefix='kandd-lesson-pending-v1:';
 const validateLesson=n=>{if(!Number.isInteger(n)||n<1||n>12)throw new Error('Invalid lesson');return String(n)};
 const validateScore=s=>{if(!Number.isInteger(s)||s<0||s>5)throw new Error('Invalid quiz score');return s};
 const merge=(a,b)=>({score:Math.max(a?.score??-1,b?.score??-1),completed:Boolean(a?.completed||b?.completed)});
 async function open(){
  const store=await window.kanddProgressStore.open();
  const owner=store.owner;
  let closed=false, queue=Promise.resolve();
  const assertOwner=async()=>{if(closed)throw new Error('Progress session closed');store.get('lesson1Score');const u=await kanddUser();if(u?.id!==owner)throw new Error('Account changed');store.get('lesson1Score')};
  const key=n=>pendingPrefix+owner+':'+n;
  const readPending=n=>{const raw=localStorage.getItem(key(n));if(!raw)return null;const s=JSON.parse(raw);validateScore(s.score);return {score:s.score,completed:s.score>=4||s.completed===true}};
  const query=n=>kanddDb.from('progress').select('score,completed,updated_at').eq('user_id',owner).eq('item_type','lesson').eq('item_key',n);
  async function readCloud(n){await assertOwner();const {data,error}=await query(n).maybeSingle();if(error)throw error;await assertOwner();return data}
  async function flush(n){
   await assertOwner();const pending=readPending(n);if(!pending)return {synced:true,progress:await readCloud(n)};
   for(let attempt=0;attempt<5;attempt++){
    const old=await readCloud(n), next=merge(old,pending);
    if(old&&old.score===next.score&&old.completed===next.completed){await assertOwner();if(JSON.stringify(readPending(n))===JSON.stringify(pending))localStorage.removeItem(key(n));return {synced:true,progress:next}}
    const row={user_id:owner,item_type:'lesson',item_key:n,score:next.score,completed:next.completed,metadata:{source:'lesson-quiz'},updated_at:new Date().toISOString()};
    await assertOwner();
    let response;
    if(old){
     // Compare both score and completion, not just timestamp, to avoid lost updates.
     let q=kanddDb.from('progress').update({score:row.score,completed:row.completed,updated_at:row.updated_at}).eq('user_id',owner).eq('item_type','lesson').eq('item_key',n).eq('completed',old.completed);
     q=old.score===null?q.is('score',null):q.eq('score',old.score);
     response=await q.select('score,completed');
    }else response=await kanddDb.from('progress').insert(row).select('score,completed');
    if(response.error){if(!old&&response.error.code==='23505')continue;throw response.error}
    await assertOwner();
    if(response.data?.length){if(JSON.stringify(readPending(n))===JSON.stringify(pending))localStorage.removeItem(key(n));return {synced:true,progress:next}}
   }
   throw new Error('Concurrent progress changes; retry synchronization');
  }
  function serialize(fn){const result=queue.then(fn);queue=result.catch(()=>{});return result}
  return Object.freeze({owner,
   load(n){return serialize(async()=>{n=validateLesson(n);const cloud=await readCloud(n),pending=readPending(n);return {progress:cloud||pending?merge(cloud,pending):null,pending:Boolean(pending)}})},
   save(n,score){return serialize(async()=>{n=validateLesson(n);validateScore(score);await assertOwner();const pending=merge(readPending(n),{score,completed:score>=4});localStorage.setItem(key(n),JSON.stringify(pending));try{return await flush(n)}catch(error){return {synced:false,progress:pending,error:error.message||String(error)}}})},
   retry(n){return serialize(async()=>{n=validateLesson(n);try{return await flush(n)}catch(error){return {synced:false,error:error.message||String(error)}}})},
   close(){closed=true;store.close()}
  });
 }
 return Object.freeze({open});
})();

// B3D.2: checkpoint API, separate from the tested lesson API.
window.kanddCheckpointProgress = (() => {
 const pendingPrefix='kandd-checkpoint-pending-v1:';
 const validateLesson=n=>{if(n!==1&&n!==2)throw new Error('Invalid checkpoint');return 'checkpoint-'+n};
 const validateScore=(s,n)=>{if(!Number.isInteger(s)||s<0||s>(n==='checkpoint-1'?3:7))throw new Error('Invalid checkpoint score');return s};
 const merge=(a,b)=>({score:Math.max(a?.score??-1,b?.score??-1),completed:Boolean(a?.completed||b?.completed),firstPass:a?.completed?(a.firstPass??a.metadata?.firstPass??null):(b?.firstPass??b?.metadata?.firstPass??null)});
 async function open(){
  const store=await window.kanddProgressStore.open();
  const owner=store.owner;
  let closed=false, queue=Promise.resolve();
  const assertOwner=async()=>{if(closed)throw new Error('Progress session closed');store.get('lesson1Score');const u=await kanddUser();if(u?.id!==owner)throw new Error('Account changed');store.get('lesson1Score')};
  const key=n=>pendingPrefix+owner+':'+n;
  const readPending=n=>{const raw=localStorage.getItem(key(n));if(!raw)return null;const s=JSON.parse(raw);validateScore(s.score,n);return {score:s.score,completed:s.completed===true,firstPass:s.firstPass??null}};
  const query=n=>kanddDb.from('progress').select('score,completed,updated_at,metadata').eq('user_id',owner).eq('item_type','checkpoint').eq('item_key',n);
  async function readCloud(n){await assertOwner();const {data,error}=await query(n).maybeSingle();if(error)throw error;await assertOwner();return data}
  async function flush(n){
   await assertOwner();const pending=readPending(n);if(!pending)return {synced:true,progress:await readCloud(n)};
   for(let attempt=0;attempt<5;attempt++){
    const old=await readCloud(n), next=merge(old,pending);
    if(old&&old.score===next.score&&old.completed===next.completed){await assertOwner();if(JSON.stringify(readPending(n))===JSON.stringify(pending))localStorage.removeItem(key(n));return {synced:true,progress:next}}
    const row={user_id:owner,item_type:'checkpoint',item_key:n,score:next.score,completed:next.completed,metadata:{...(old?.metadata||{}),source:'checkpoint-review',...(next.firstPass?{firstPass:next.firstPass}:{})},updated_at:new Date().toISOString()};
    await assertOwner();
    let response;
    if(old){
     // Compare both score and completion, not just timestamp, to avoid lost updates.
     let q=kanddDb.from('progress').update({score:row.score,completed:row.completed,metadata:row.metadata,updated_at:row.updated_at}).eq('user_id',owner).eq('item_type','checkpoint').eq('item_key',n).eq('completed',old.completed).eq('updated_at',old.updated_at);
     q=old.score===null?q.is('score',null):q.eq('score',old.score);
     response=await q.select('score,completed');
    }else response=await kanddDb.from('progress').insert(row).select('score,completed');
    if(response.error){if(!old&&response.error.code==='23505')continue;throw response.error}
    await assertOwner();
    if(response.data?.length){if(JSON.stringify(readPending(n))===JSON.stringify(pending))localStorage.removeItem(key(n));return {synced:true,progress:next}}
   }
   throw new Error('Concurrent progress changes; retry synchronization');
  }
  function serialize(fn){const result=queue.then(fn);queue=result.catch(()=>{});return result}
  return Object.freeze({owner,
   load(n){return serialize(async()=>{n=validateLesson(n);const cloud=await readCloud(n),pending=readPending(n);return {progress:cloud||pending?merge(cloud,pending):null,pending:Boolean(pending)}})},
   save(n,score,speaking){return serialize(async()=>{n=validateLesson(n);validateScore(score,n);if(!Number.isInteger(speaking)||speaking<0||speaking>5)throw new Error('Invalid speaking count');if(closed)throw new Error('Progress session closed');store.get('lesson1Score');const {data:{session}}=await kanddDb.auth.getSession();if(session?.user.id!==owner)throw new Error('Account changed');store.get('lesson1Score');const passed=score>=(n==='checkpoint-1'?3:6)&&speaking>=4;const pending=merge(readPending(n),{score,completed:passed,firstPass:passed?{score,speaking}:null});localStorage.setItem(key(n),JSON.stringify(pending));try{return await flush(n)}catch(error){return {synced:false,progress:pending,error:error.message||String(error)}}})},
   retry(n){return serialize(async()=>{n=validateLesson(n);try{return await flush(n)}catch(error){return {synced:false,error:error.message||String(error)}}})},
   close(){closed=true;store.close()}
  });
 }
 return Object.freeze({open});
})();

// B3E.2: account-scoped assessment API; no legacy imports or page changes.
window.kanddAssessmentProgress = (() => {
 const item='final-assessment', prefix='kandd-assessment-pending-v1:';
 function grade(rubric,selfChecks){
  if(!Array.isArray(rubric)||rubric.length!==5||rubric.some(v=>!Number.isInteger(v)||v<0||v>4)||!Number.isInteger(selfChecks)||selfChecks<0||selfChecks>5)throw new Error('Invalid assessment ratings');
  const score=rubric.reduce((a,b)=>a+b,0), completed=score>=14&&rubric.every(v=>v>0)&&selfChecks>=4;
  return {score,completed,firstPass:completed?{score,rubric:[...rubric],selfChecks,date:new Date().toISOString()}:null};
 }
 function merge(a,b){
  if(!a&&!b)return null;
  const first=a?.completed?(a.firstPass??a.metadata?.firstPass??null):(b?.firstPass??b?.metadata?.firstPass??null);
  const scores=[a?.score,b?.score].filter(v=>typeof v==='number'&&Number.isFinite(v));
  return {score:scores.length?Math.max(...scores):null,completed:Boolean(a?.completed||b?.completed),firstPass:first};
 }
 async function open(){
  const store=await window.kanddProgressStore.open(),owner=store.owner,key=prefix+owner;
  let closed=false,queue=Promise.resolve();
  function active(){if(closed)throw new Error('Progress session closed');store.get('finalAssessmentScore')}
  async function assertOwner(online){active();const u=online?await kanddUser():(await kanddDb.auth.getSession()).data.session?.user;if(u?.id!==owner)throw new Error('Account changed');active()}
  function pending(){active();const raw=localStorage.getItem(key);return raw?JSON.parse(raw):null}
  const query=()=>kanddDb.from('progress').select('score,completed,metadata,updated_at').eq('user_id',owner).eq('item_type','assessment').eq('item_key',item);
  async function readCloud(){await assertOwner(true);const {data,error}=await query().maybeSingle();if(error)throw error;await assertOwner(true);return data}
  async function flush(){
   await assertOwner(true);const raw=localStorage.getItem(key),p=pending();
   if(!p)return {synced:true,progress:merge(await readCloud(),null),pending:false};
   for(let i=0;i<5;i++){
    const old=await readCloud(),next=merge(old,p);
    const metadata={...(old?.metadata||{}),source:'final-conversation-assessment'};
    if(next.firstPass)metadata.firstPass=next.firstPass;
    const same=old&&old.score===next.score&&old.completed===next.completed&&JSON.stringify(old.metadata?.firstPass??null)===JSON.stringify(next.firstPass);
    if(!same){
     await assertOwner(true);
     const row={score:next.score,completed:next.completed,metadata,updated_at:new Date().toISOString()};
     let response;
     if(old){let q=kanddDb.from('progress').update(row).eq('user_id',owner).eq('item_type','assessment').eq('item_key',item).eq('completed',old.completed).eq('updated_at',old.updated_at);q=old.score===null?q.is('score',null):q.eq('score',old.score);response=await q.select('score,completed');}
     else response=await kanddDb.from('progress').insert({...row,user_id:owner,item_type:'assessment',item_key:item}).select('score,completed');
     if(response.error){if(!old&&response.error.code==='23505')continue;throw response.error}
     if(!response.data?.length)continue;
    }
    await assertOwner(true);if(localStorage.getItem(key)===raw)localStorage.removeItem(key);
    const remaining=pending();return {synced:!remaining,progress:merge(next,remaining),pending:Boolean(remaining)};
   }
   throw new Error('Concurrent progress changes; retry synchronization');
  }
  function serial(fn){const result=queue.then(fn);queue=result.catch(()=>{});return result}
  return Object.freeze({owner,
   load(){return serial(async()=>{const cloud=await readCloud(),p=pending();return {progress:merge(cloud,p),pending:Boolean(p)}})},
   save(rubric,selfChecks){const attempt=grade(rubric,selfChecks);return serial(async()=>{await assertOwner(false);const p=merge(pending(),attempt);localStorage.setItem(key,JSON.stringify(p));try{return {...await flush(),attempt}}catch(error){return {synced:false,pending:true,progress:p,attempt,error:error.message||String(error)}}})},
   retry(){return serial(async()=>{try{return await flush()}catch(error){return {synced:false,error:error.message||String(error)}}})},
   close(){closed=true;store.close()}
  });
 }
 return Object.freeze({open,grade});
})();
