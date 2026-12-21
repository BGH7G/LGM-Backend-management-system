// Run only with a disposable local database and the development API on port 3000.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { createHash } = require('node:crypto')
const express = require('express')
const base = 'http://127.0.0.1:3000/api/v1'
async function test() {
    if (process.env.LGM_STORAGE_TEST !== 'local') throw Error('Local integration only')
    const dir = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'lgm-disk-'))
    process.env.LGM_STORAGE_DIR = dir
    process.env.LGM_STALE_DAYS = '7'
    process.env.LGM_STORAGE_WARN_PERCENT = '1'
    const { db, Upload, File } = require('../model/lgmWeb/databaseModel')
    db.options.logging = false
    const app = express()
    app.use(express.json(), require('../router/lgmWeb/databaseRouter'))
    app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ msg: err.message }))
    const server = app.listen(0, '127.0.0.1')
    await require('node:events').once(server, 'listening')
    const host = 'http://127.0.0.1:' + server.address().port
    const login = await fetch(base + '/user/login', {method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD})})
    const token = (await login.json()).data.tokens
    async function call(path, method='GET', data, expected=200, extra={}) {
        const headers = { Authorization:'Bearer ' + token, ...extra }
        if (data && !(data instanceof FormData) && !Buffer.isBuffer(data)) {
            headers['Content-Type'] = 'application/json'
            data = JSON.stringify(data)
        }
        const response = await fetch(host + path, { method, headers, body:data })
        const text = await response.text()
        assert.equal(response.status, expected, path + ' ' + text.slice(0,120))
        if (text) return JSON.parse(text)
    }
    let draft
    try {
        const info = await call('/admin/storage')
        assert.equal(info.directory,dir)
        assert.equal(info.warning, info.used/info.total >= 0.01 || !info.available)
        const existing = (await call('/')).flatMap(d=>d.versions.flatMap(v=>v.files))
        for (const f of existing) {
            const r = await fetch(host+'/files/'+f.id,{headers:{Range:'bytes=0-'}})
            assert.equal(r.status,206)
            assert.equal((await r.arrayBuffer()).byteLength,f.size)
        }
        console.log('custom directory, previous files:',existing.length)
        draft = await call('/admin/drafts','POST',{dataset:{title:'Storage integration test'},step:3,label:'1.0',links:[]})
        const path = '/admin/versions/' + draft.id
        const job = (name,size,status=201) => call(path+'/uploads','POST',{name,size,category:'test',storage:'local'},status)
        const form = new FormData()
        form.append('category','test')
        form.append('files',new Blob(['abc']),'demo.txt')
        const disk = require('../services/lgmWeb/localDisk')
        const original = fs.statfs
        try {
            fs.statfs = async () => ({ blocks:100,bfree:0,bavail:0,bsize:4096 })
            assert.equal((await call('/admin/storage')).warning,true)
            await job('blocked.h5',10,507)
            await call(path+'/files','POST',form,507)
        } finally { fs.statfs = original }
        await call(path+'/files','POST',form,204)
        const saved = await File.findOne({where:{versionId:draft.id}})
        assert.equal(saved.localRoot,dir)
        assert.equal(await fs.readFile(disk.location(saved),'utf8'),'abc')
        const a = await job('stale.h5',6)
        const b = await job('resume.h5',8)
        const content = Buffer.from('abcdef')
        await call('/admin/uploads/'+a.id+'/parts/0','PUT',content,200,{
            'Content-Type':'application/octet-stream','X-Part-Sha256':createHash('sha256').update(content).digest('hex')
        })
        assert((await call('/admin/storage')).committed >= 8)
        await db.getQueryInterface().bulkUpdate(Upload.getTableName(), {updatedAt:new Date(Date.now()-9*86400000)}, {versionId:draft.id})
        const selected = (await call('/admin/storage/stale')).filter(j=>[a.id,b.id].includes(j.id))
        assert.equal(selected.length,2)
        await call('/admin/uploads/'+b.id+'/resume','POST')
        const outcome = await call('/admin/storage/cleanup','POST',{items:selected})
        assert.deepEqual(outcome,{removed:1,failed:0,skipped:1})
        assert.deepEqual((await fs.readdir(dir)).sort(),[saved.key,b.id].sort())
        // The default server must be able to read a new path and cancel its job.
        const cancel = await fetch(base+'/databases/admin/uploads/'+b.id,{method:'DELETE',headers:{Authorization:'Bearer '+token}})
        assert.equal(cancel.status,200)
        console.log('space checks, warning, local paths, stale cleanup and resume protection OK')
    } finally {
        if (draft) {
            for (const j of await Upload.findAll({where:{versionId:draft.id}})) await call('/admin/uploads/'+j.id,'DELETE')
            await call('/'+draft.databaseId,'DELETE',null,204)
        }
        server.close()
        await db.close()
        await fs.rmdir(dir)
    }
}
test().catch(err=>{console.error(err);process.exitCode=1})
