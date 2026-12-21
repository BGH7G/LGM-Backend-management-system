const express = require('express')
const wrap = require('express-async-handler')
const { createHash } = require('node:crypto')
const { pipeline } = require('node:stream/promises')
const { Op } = require('sequelize')
const { db, Version, File, Upload, DailyDownload } = require('../../model/lgmWeb/databaseModel')
const store = require('../../services/lgmWeb/fileStorage')
const disk = require('../../services/lgmWeb/localDisk')
const admin = express.Router()
require('./storageAdmin')(admin)
const MiB = 1024 ** 2
const maxSize = 512 * 1024 * MiB
const direct = 'fa fasta fna fastq tsv csv txt xls xlsx biom gtf gff gff3 bam fq zip gz pdf'.split(' ')
const extensions = direct.concat('bz2 tar xz zst cram sam vcf h5 h5ad rds bai sra'.split(' '))
const policy = { direct, extensions, directLimit: 100 * MiB, maxSize }
function accepts(name, allowed = extensions) {
    return typeof name === 'string' && name.includes('.') && allowed.includes(name.split('.').pop().toLowerCase())
}


function fail(message, statusCode = 400) {
    throw Object.assign(new Error(message), { statusCode })
}

function summary(job) {
    const { id, name, category, storage, chunkSize, versionId, updatedAt } = job
    const parts = JSON.parse(job.hashes).map(p => p.hash)
    return { id, name, category, storage, chunkSize, versionId, updatedAt, size: Number(job.size), parts }
}

async function draft(id, transaction) {
    if (!/^[1-9]\d*$/.test(id)) fail('版本编号错误')
    const version = await Version.findByPk(id, { transaction, lock: true })
    if (!version) fail('版本不存在', 404)
    if (version.publishedAt) fail('只能向草稿版本添加文件', 409)
    return version
}

admin.get('/versions/:id/uploads', wrap(async (req, res) => {
    const jobs = await Upload.findAll({ where: { versionId: req.params.id, owner: req.user.id } })
    res.json({ jobs: jobs.map(summary), s3: store.enabled, ...policy })
}))
admin.post('/versions/:id/uploads', wrap(async (req, res) => {
    const { name, size, category, storage } = req.body
    if (!accepts(name)
        || name.length > 200 || /[\x00-\x1f\\/]/.test(name)) fail('文件名或格式不支持')
    if (typeof category !== 'string' || !category.trim() || category.length > 60) fail('文件分类无效')
    if (!Number.isSafeInteger(size) || size < 1 || size > maxSize) fail('文件须大于 0 且不超过 512 GiB')
    if (!['s3', 'local'].includes(storage) || (storage === 's3' && !store.enabled)) fail('存储位置不可用')
    const chunkSize = Math.max(8, Math.ceil(size / MiB / 10000)) * MiB
    const release = storage === 'local' ? await disk.acquire(size) : null
    let started
    try {
        const job = await db.transaction(async transaction => {
            const version = await draft(req.params.id, transaction)
            const where = { versionId: version.id, name }
            if (await File.count({ where, transaction }) || await Upload.count({ where, transaction })) {
                fail('同名文件或任务已存在，请续传或更改文件名', 409)
            }
            const row = Upload.build({ ...where, owner: req.user.id, size, storage, category, chunkSize, hashes: '[]' })
            await store.start(row)
            started = row
            return row.save({ transaction })
        })
        res.status(201).json(summary(job))
    } catch (err) {
        if (started) await store.discard(started).catch(console.error)
        throw err
    } finally {
        release?.()
    }
}))

// All writes lock the parent before the upload, including cancellation and publication.
function change(action) {
    return wrap(async (req, res) => {
        const where = { id: req.params.job, owner: req.user.id }
        const info = await Upload.findOne({ where, attributes: ['versionId'] })
        if (!info) fail('上传任务不存在，请刷新列表', 404)
        const result = await db.transaction(async transaction => {
            await draft(info.versionId, transaction)
            const job = await Upload.findOne({ where, transaction, lock: true })
            if (!job) fail('任务已结束', 409)
            return action(req, job, transaction)
        })
        res.json(result)
    })
}

admin.post('/uploads/:job/resume', change(async (_, job, transaction) => {
    job.changed('hashes', true)
    await job.save({ transaction })
    return summary(job)
}))

admin.put('/uploads/:job/parts/:index', express.raw({ type: 'application/octet-stream', limit: '53mb' }),
    change(async (req, job, transaction) => {
        const index = Number(req.params.index)
        const parts = JSON.parse(job.hashes)
        const length = Math.min(job.chunkSize, Number(job.size) - index * job.chunkSize)
        if (!Number.isInteger(index) || index < 0 || index > parts.length || length < 1 ||
            !Buffer.isBuffer(req.body) || req.body.length !== length) fail('分片序号或长度不匹配', 409)
        const hash = createHash('sha256').update(req.body).digest('hex')
        if (hash !== req.get('X-Part-Sha256')) fail('分片校验未通过', 422)
        if (index < parts.length) {
            if (parts[index].hash !== hash) fail('分片与已上传内容不同', 409)
        } else {
            const etag = await store.write(job, index, req.body)
            parts.push({ hash, etag })
            await job.update({ hashes: JSON.stringify(parts) }, { transaction })
        }
        return { received: parts.length }
    }))
admin.post('/uploads/:job/complete', change(async (_, job, transaction) => {
    const parts = JSON.parse(job.hashes)
    if (parts.length !== Math.ceil(Number(job.size) / job.chunkSize)) fail('仍有分片未上传', 409)
    await store.complete(job, parts)
    const { versionId, category, name, storage, size } = job
    const file = await File.create({ versionId, category, name, storage, size, localRoot: job.localRoot, key: job.id }, { transaction })
    await job.destroy({ transaction })
    return { id: file.id }
}))
admin.delete('/uploads/:job', change(async (_, job, transaction) => {
    await store.discard(job)
    await job.destroy({ transaction })
    return { cancelled: true }
}))
admin.patch('/versions/:id/files/:file', wrap(async (req, res) => {
    const category = req.body.category
    if (typeof category !== 'string' || !category.trim() || category.length > 60) fail('文件分类无效')
    await db.transaction(async transaction => {
        const version = await draft(req.params.id, transaction)
        const file = await File.findOne({ where: { id: req.params.file, versionId: version.id }, transaction })
        if (!file) fail('文件不存在', 404)
        await file.update({ category: category.trim() }, { transaction })
    })
    res.sendStatus(204)
}))
admin.delete('/versions/:id/files/:file', wrap(async (req, res) => {
    const file = await db.transaction(async transaction => {
        const version = await draft(req.params.id, transaction)
        const row = await File.findOne({ where: { id: req.params.file, versionId: version.id }, transaction })
        if (!row) fail('文件不存在', 404)
        await row.destroy({ transaction })
        return row
    })
    await store.remove(file)
    res.sendStatus(204)
}))

const dayAt = time => new Date(time + 8 * 3600000).toISOString().slice(0, 10)
async function record(file) {
    await db.transaction(async transaction => {
        const now = new Date()
        const row = await File.findByPk(file.id, { transaction, lock: true })
        if (!row) return
        await row.update({ downloads: row.downloads + 1, lastDownload: now }, { transaction })
        const where = { fileId: row.id, day: dayAt(now.getTime()) }
        const daily = await DailyDownload.findOne({ where, transaction })
        if (daily) await daily.increment('count', { transaction })
        else await DailyDownload.create({ ...where, count: 1 }, { transaction })
    })
}

admin.get('/download-stats', wrap(async (_, res) => {
    const days = Array.from({ length: 7 }, (_, i) => dayAt(Date.now() - (6 - i) * 86400000))
    const rows = await DailyDownload.findAll({ where: { day: days }, raw: true })
    res.json(days.map(day => ({ day, count: rows.filter(r => r.day === day).reduce((sum, r) => sum + r.count, 0) })))
}))

const download = wrap(async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) fail('文件不存在', 404)
    const file = await File.findByPk(req.params.id, {
        include: [{ model: Version, where: { publishedAt: { [Op.ne]: null } } }]
    })
    if (!file) fail('文件不存在或版本已撤回', 404)
    const size = Number(file.size)
    const ranges = req.range(size)
    if (ranges && (ranges.type !== 'bytes' || ranges.length !== 1)) {
        return res.set('Content-Range', 'bytes */' + size).sendStatus(416)
    }
    const range = ranges?.[0]
    const body = await store.stream(file, range).catch(() => fail('文件暂时不可用', 503))
    res.attachment(file.name).type('application/octet-stream').set({
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'bytes', 'Content-Length': String(range ? range.end - range.start + 1 : size)
    })
    if (range) res.status(206).set('Content-Range', 'bytes ' + range.start + '-' + range.end + '/' + size)
    if (req.method === 'HEAD') {
        body.destroy()
        return res.end()
    }
    try {
        await pipeline(body, res)
        if (!range && res.writableFinished) await record(file)
    } catch (err) {
        if (err.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('文件传输或计数失败', err)
    }
})
admin.use((err, req, res, next) => {
    if (err.statusCode || err.status) return next(err)
    console.error('文件操作失败', err.name, err.code)
    res.status(503).json({ msg: '文件操作失败，请检查存储服务及剩余空间，刷新任务后重试。' })
})
module.exports = { admin, download, policy, accepts }
