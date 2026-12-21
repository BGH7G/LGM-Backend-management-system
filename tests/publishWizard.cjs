const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const base = 'http://127.0.0.1:5173/api/v1'
// Local integration only. Creates and briefly publishes a synthetic dataset before cleanup.
// Requires the admin Vite proxy, public site, API and local S3 fixture.
async function test() {
 if (process.env.LGM_WIZARD_TEST !== 'local') throw Error('Set LGM_WIZARD_TEST=local only on a disposable development instance')
 const {ADMIN_EMAIL:email,ADMIN_PASSWORD:password}=process.env
 const login=await fetch(base+'/user/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password})})
 const token=(await login.json()).data.tokens
 async function call(path,method='GET',data,status=200,extra={}) {
   const headers={Authorization:'Bearer '+token,...extra}
   if(data && !(data instanceof FormData) && !Buffer.isBuffer(data)){headers['Content-Type']='application/json';data=JSON.stringify(data)}
   const r=await fetch(base+'/databases'+path,{method,headers,body:data})
   const txt=await r.text()
   if(r.status!==status)throw Error(path+' '+r.status+' '+txt.slice(0,170))
   if(r.ok && txt)return JSON.parse(txt)
 }
 const save=(data,status)=>call('/admin/drafts','POST',data,status)
 const d={dataset:{title:'向导联调临时数据 '+Date.now()},step:2,label:'1.0',links:[]}
 const p=await save(d)
 const path='/admin/versions/'+p.id
 const preview=()=>call(path+'/preview')
 const publish=(p,status)=>call(path+'/publish','POST',{token:p.token},status)
 let job
 try {
  assert.equal((await preview()).step,2)
  await publish(p,409)
  await call('/datasets/'+p.databaseId,'GET',null,404)
  const q={...d,id:p.id,revision:p.revision,step:3}
  const saved=await save(q)
  await save(q,409)
  const samples=new FormData()
  samples.append('file',new Blob(['样本编号,物种\nW-1,示例\nW-2,示例']),'samples.csv')
  samples.set('mode','preview')
  const rows=await call(path+'/samples','POST',samples)
  samples.set('mode','replace');samples.set('revision',rows.revision)
  await call(path+'/samples','POST',samples)
  const snap=await preview()
  assert.equal(snap.sampleCount,2)
  const f=new FormData()
  f.set('files',new Blob(['one']),'one.txt');f.set('category','其他')
  await call(path+'/files','POST',f,204)
  await call(path+'/files','POST',f,409)
  await publish(snap,409)
  for(const storage of ['local','s3']){
    const size=8*1024**2+1
    job=await call(path+'/uploads','POST',{name:storage+'.h5',category:'其他',size,storage},201)
    await publish(await preview(),409)
    const url='/admin/uploads/'+job.id
    for(const [i,part] of [Buffer.alloc(size-1,42),Buffer.from('a')].entries()){
      const hash=createHash('sha256').update(part).digest('hex')
      await call(url+'/parts/'+i,'PUT',part,200,{'Content-Type':'application/octet-stream','X-Part-Sha256':hash})
      const state=(await call(path+'/uploads')).jobs.find(j=>j.id===job.id)
      assert.equal(state.parts[i],hash)
    }
    await call(url+'/complete','POST');job=null
    console.log(storage,'resume OK')
  }
  const first=(await preview()).files[0]
  await call(path+'/files/'+first.id,'PATCH',{category:'分析结果'},204)
  assert.equal((await preview()).files[0].category,'分析结果')
  const final=await save({...q,revision:saved.revision,step:5})
  assert.equal(final.files.length,3)
  assert.equal(final.token,(await preview()).token)
  await publish(final)
  const site=await (await fetch('http://127.0.0.1:3001/api/databases/datasets/'+p.databaseId)).json()
  assert.equal(site.versions[0].files.length,3)
  assert.equal(site.versions[0].sampleCount,2)
  assert(!('wizard' in site.versions[0]))
  const other=await save({...d, databaseId:p.databaseId, label:'2.0',dataset:{title:'修改未发布'}})
  assert.equal((await call('/datasets/'+p.databaseId)).title,d.dataset.title)
  console.log('draft, samples, append, conflict, publish, isolation OK')
 } finally {
  if(job)await call('/admin/uploads/'+job.id,'DELETE',null,204)
  await call('/'+p.databaseId,'DELETE',null,204)
  console.log('removed test dataset',p.databaseId)
 }
}
test().catch(e=>{console.error(e);process.exitCode=1})
