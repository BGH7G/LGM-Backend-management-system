const router = require('express').Router()
const wrap = require('express-async-handler')
const multer = require('multer')
const transfers = require('./researchTransfers')
const store = require('../../services/lgmWeb/fileStorage')
const { randomUUID } = require('node:crypto')
const { Op } = require('sequelize')
const { verifyToken } = require('../../util/JWT')
const authorize = require('../../util/authorize')
const { db, Database, Version, File, Upload } = require('../../model/lgmWeb/databaseModel')

const samples = require('./researchSamples')
const disk = require('../../services/lgmWeb/localDisk')
const storage = multer.diskStorage({
    destination(req, file, done) {
        if (req.releaseDisk) return done(null, disk.directory)
        // Reserve the whole multipart body once, including any legacy multi-file batch.
        const bytes = Number(req.headers['content-length'] || transfers.policy.directLimit * (req.params.versionId || !req.path.endsWith('/files') ? 10 : 1))
        disk.acquire(bytes).then(release => {
            req.releaseDisk = release
            if (req.destroyed && !req.complete) {
                release()
                return done(problem('上传已中断'))
            }
            req.once('aborted', release)
            done(null, disk.directory)
        }, done)
    },
    filename: (_, file, done) => done(null, randomUUID())
})
const upload = multer({
    storage,
    limits: { files: 10, fileSize: transfers.policy.directLimit + 1, fields: 8, fieldSize: 32768 },
    fileFilter: (_, file, done) => {
        const name = Buffer.from(file.originalname, 'latin1').toString('utf8')
        if (!transfers.accepts(name, transfers.policy.direct)
            || name.length > 200 || /[\x00-\x1f\\/]/.test(name)) {
            return done(problem('文件格式不支持或文件名过长'))
        }
        file.originalname = name
        done(null, true)
    }
}).array('files', 10)

function problem(message, statusCode = 400) {
    return Object.assign(new Error(message), { statusCode })
}
function field(value = '', max = 4000, required = false) {
    if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
        throw problem('请检查必填项和文本长度')
    }
    return value.trim()
}
function webUrl(value, required = false) {
    const url = field(value, 1500, required)
    if (!url) return ''
    try {
        const parsed = new URL(url)
        if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) return url
    } catch {}
    throw problem('请输入有效的 HTTPS 链接')
}

function arrayField(text, max) {
    let value
    try { value = JSON.parse(text) } catch { throw problem('文件信息格式错误') }
    if (!Array.isArray(value) || value.length > max) throw problem('文件信息数量不正确')
    return value
}

function metadata(body) {
    const extra = {}
    for (const key of ['species', 'tissue', 'platform', 'source']) {
        if (key in body) extra[key] = field(body[key] ?? '', 255)
    }
    if ('category' in body) extra.category = field(body.category ?? '', 60) || '其他'
    for (const key of ['projectUrl', 'paperUrl']) {
        if (key in body) extra[key] = webUrl(body[key] ?? '')
    }
    if ('samples' in body) {
        const count = body.samples
        extra.samples = count == null || count === '' ? null : Number(count)
        if (extra.samples !== null && (!/^\d+$/.test(count) || extra.samples > 4294967295)) throw problem('样本数无效')
    }
    return {
        ...extra,
        title: field(body.title, 150, true),
        description: field(body.description ?? ""),
        citation: field(body.citation ?? "")
    }
}
async function find(model, id, transaction) {
    if (!/^[1-9]\d*$/.test(id)) throw problem('编号无效')
    const row = await model.findByPk(id, { transaction, lock: true })
    if (!row) throw problem('记录不存在', 404)
    return row
}
async function cleanup(files) {
    await Promise.all(files.map(file => store.remove(file).catch(error => console.error('文件清理失败', file.key, error))))
}
async function ensureIdle(versionId, transaction) {
    if (await Upload.count({ where: { versionId }, transaction })) throw problem('请先完成或取消正在上传的任务', 409)
}
const published = { publishedAt: { [Op.ne]: null } }
const list = admin => wrap(async (req, res) => {
    const id = req.params.id
    if (id && !/^[1-9]\d*$/.test(id)) throw problem('数据集不存在', 404)
    const rows = await Database.findAll({
        where: id ? { id } : {},
        include: [{
            association: 'versions', required: !admin,
            attributes: { exclude: ['wizard'] },
            where: admin ? undefined : published,
            include: [{ association: 'files', attributes: ['id', 'name', 'size', 'category', 'downloads', ...(admin ? ['storage', 'lastDownload'] : [])] }]
        }],
        order: [['id', 'DESC'], ['versions', 'publishedAt', 'DESC'], ['versions', 'id', 'DESC'], ['versions', 'files', 'id', 'ASC']]
    })
    if (id && !rows.length) throw problem('数据集不存在', 404)
    const pending = admin ? await Upload.count({ group: ['versionId'], where: { owner: req.user.id } }) : []
    const pendingByVersion = new Map(pending.map(item => [item.versionId, Number(item.count)]))
    for (const row of rows) {
        for (const version of row.versions) {
            if (admin) version.setDataValue('pendingUploads', pendingByVersion.get(version.id) || 0)
            for (const file of version.files) file.setDataValue('size', Number(file.size))
        }
    }
    if (admin) {
        for (const row of rows) row.setDataValue('declaredSamples', row.samples)
    }
    await samples.attachCounts(rows)
    for (const row of rows) row.setDataValue('code', 'LGM-' + String(row.id).padStart(4, '0'))
    res.set('Cache-Control', 'no-store').json(id ? rows[0] : rows)
})

router.get('/versions/:id/samples', samples.read(false))
router.get('/', list(false))
router.get('/files/:id', transfers.download)
router.get('/datasets/:id', list(false))
router.use(verifyToken(true), authorize('admin'))
router.use('/admin', transfers.admin)
router.get('/admin/versions/:id/samples', samples.read(true))
router.get('/admin/samples/template', samples.template)
router.post('/admin/versions/:id/samples', samples.upload, samples.importRows)
router.get('/admin', list(true))
router.post('/', wrap(async (req, res) => {
    res.status(201).json(await Database.create(metadata(req.body)))
}))
router.put('/:id', wrap(async (req, res) => {
    await db.transaction(async transaction => {
        const row = await find(Database, req.params.id, transaction)
        await row.update(metadata(req.body), { transaction })
    })
    res.sendStatus(204)
}))

function receive(req, res, next) {
    upload(req, res, err => {
        req.releaseDisk?.()
        if (!err) return next()
        if (err.statusCode) return next(err)
        if (err.code === 'ENOSPC') return next(problem('磁盘空间不足', 507))
        next(problem('上传失败，每次最多 10 个文件，每个不超过 100 MiB'))
    })
}

const saveVersion = wrap(async (req, res) => {
    const oldFiles = []
    try {
        const { label, notes, records } = req.body
        if (records && (!/^\d+$/.test(records) || Number(records) > 4294967295)) throw problem('记录数无效')
        const data = { label: field(label, 64, true), notes: field(notes), records: records ? Number(records) : null }
        const categories = arrayField(req.body.categories ?? '[]', 500).map(c => field(c, 60, true))
        if (req.body.links !== undefined) {
            data.links = arrayField(req.body.links, 12).map(link => ({
                name: field(link?.name, 150, true),
                url: webUrl(link?.url, true),
                category: field(link?.category, 60, true)
            }))
        }
        if (req.files.some(file => !file.size || file.size > transfers.policy.directLimit)) throw problem('文件为空或超过 100 MiB')
        await db.transaction(async transaction => {
            let version
            if (req.params.versionId) {
                version = await find(Version, req.params.versionId, transaction)
                if (version.wizard) throw problem('请通过发布向导编辑此草稿', 409)
                if (version.publishedAt) throw problem('请先撤回已发布版本', 409)
                await version.update(data, { transaction })
                if (!req.files.length && categories.length) {
                    const files = await version.getFiles({ transaction, order: [['id', 'ASC']] })
                    if (files.length !== categories.length) throw problem('文件数量不匹配')
                    for (const [i, file] of files.entries()) await file.update({ category: categories[i] }, { transaction })
                }
                if (req.files.length) {
                    await ensureIdle(version.id, transaction)
                    const files = await version.getFiles({ transaction })
                    oldFiles.push(...files)
                    await File.destroy({ where: { versionId: version.id }, transaction })
                }
            } else {
                const parent = await find(Database, req.params.id, transaction)
                version = await parent.createVersion(data, { transaction })
            }
            await File.bulkCreate(req.files.map((file, i) => ({
                category: categories[i] || '其他', versionId: version.id, localRoot: disk.directory, key: file.filename, name: file.originalname, size: file.size
            })), { transaction })
        })
    } catch (err) {
        await cleanup(req.files.map(file => ({ localRoot: disk.directory, key: file.filename })))
        if (err.name === 'SequelizeUniqueConstraintError') throw problem('版本号已存在', 409)
        throw err
    }
    await cleanup(oldFiles)
    res.sendStatus(204)
})
require('./publishWizard')(router, { metadata, field, webUrl, find, problem, receive, cleanup, ensureIdle })
router.post('/:id/versions', receive, saveVersion)
router.put('/versions/:versionId', receive, saveVersion)
router.patch('/versions/:id', wrap(async (req, res) => {
    const { publish } = req.body
    if (typeof publish !== 'boolean') throw problem('发布状态无效')
    await db.transaction(async transaction => {
        const version = await find(Version, req.params.id, transaction)
        if (publish && version.wizard) throw problem('请通过发布向导预览后发布', 409)
        if (publish) await ensureIdle(version.id, transaction)
        if (publish && !version.links.length && !(await version.countFiles({ transaction })) && !(await version.countSampleRows({ transaction }))) throw problem('发布前请上传文件')
        await version.update({ publishedAt: publish ? version.publishedAt || new Date() : null }, { transaction })
    })
    res.sendStatus(204)
}))

const remove = model => wrap(async (req, res) => {
    const removedFiles = await db.transaction(async transaction => {
        const row = await find(model, req.params.id, transaction)
        const versions = model === Database ? await row.getVersions({ transaction, lock: true }) : [row]
        await ensureIdle(versions.map(v => v.id), transaction)
        const files = await File.findAll({ where: { versionId: versions.map(v => v.id) }, transaction })
        await row.destroy({ transaction })
        return files
    })
    await cleanup(removedFiles)
    res.sendStatus(204)
})
router.delete('/versions/:id', remove(Version))
router.delete('/:id', remove(Database))
module.exports = router
