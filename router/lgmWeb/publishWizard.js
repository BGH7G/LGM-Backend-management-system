const disk = require('../../services/lgmWeb/localDisk')
const wrap = require('express-async-handler')
const { createHash, randomUUID } = require('node:crypto')
const { db, Database, Version, File, Upload, Sample } = require('../../model/lgmWeb/databaseModel')
const sheet = require('../../services/lgmWeb/sampleSheet')
const { policy } = require('./researchTransfers')
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

module.exports = (router, { metadata, field, webUrl, find, problem, receive, cleanup, ensureIdle }) => {
    const path = '/admin/versions/:id'
    const transactionRoute = action => wrap(async (req, res) => {
        try {
            const result = await db.transaction(transaction => action(req, transaction))
            res.set('Cache-Control', 'no-store').json(result)
        } catch (err) {
            if (err.name === 'SequelizeUniqueConstraintError') throw problem('该数据集已使用此版本号', 409)
            throw err
        }
    })

    // Always lock the dataset before its version. Unpublished edits stay on the version.
    async function open(id, transaction) {
        const info = await Version.findByPk(id, { attributes: ['databaseId'], transaction })
        if (!info) throw problem('草稿不存在', 404)
        const parent = await find(Database, info.databaseId, transaction)
        const version = await find(Version, id, transaction)
        if (version.publishedAt) throw problem('此版本已经发布', 409)
        const state = JSON.parse(version.wizard || '{}')
        return { parent, version, state }
    }

    async function preview({ parent, version, state }, transaction) {
        const where = { versionId: version.id }
        const files = (await File.findAll({ where, transaction, lock: true, order: [['id', 'ASC']],
            attributes: ['id', 'name', 'category', 'storage', 'size'] })).map(f => ({ ...f.toJSON(), size: Number(f.size) }))
        const pending = await Upload.count({ where, transaction })
        const sampleCount = await Sample.count({ where, transaction })
        const lastSample = await Sample.max('id', { where, transaction })
        const rows = await Sample.findAll({ where, transaction, order: [['id', 'ASC']], limit: 5 })
        const current = metadata(parent.toJSON())
        const dataset = { ...current, ...state.changes }
        const errors = []
        if (pending) errors.push('仍有 ' + pending + ' 个上传任务，请先完成或取消')
        if (!sampleCount && !files.length && !version.links.length) errors.push('至少导入一份样本、上传一个附件或添加一条外链')
        if (state.base && Object.keys(state.changes).some(k => current[k] !== state.base[k] && current[k] !== dataset[k])) {
            errors.push('数据集基本信息已被其他操作修改，请返回第一步核对后重新保存')
        }
        const { id, label, notes, records, links } = version
        const data = { id, databaseId: parent.id, dataset, label, notes, records, links, files, pending,
            sampleCount, samples: rows.length ? sheet.asTable(rows) : null, errors,
            step: state.step || 1, revision: state.revision || null }
        return { ...data, token: digest([data, lastSample]) }
    }

    router.get(path + '/preview', transactionRoute(async (req, tx) => preview(await open(req.params.id, tx), tx)))

    router.post('/admin/drafts', transactionRoute(async ({ body }, transaction) => {
        const dataset = metadata(body.dataset || {})
        const { step, records } = body
        if (!Number.isInteger(step) || step < 1 || step > 5) throw problem('步骤无效')
        if (records != null && records !== '' && (!/^\d+$/.test(String(records)) || Number(records) > 4294967295)) throw problem('记录数无效')
        if (!Array.isArray(body.links) || body.links.length > 12) throw problem('最多添加 12 条链接')
        const links = body.links.map(l => ({
            name: field(l?.name, 150, true), category: field(l?.category, 60, true), url: webUrl(l?.url, true)
        }))
        if (new Set(links.map(l => l.url)).size !== links.length) throw problem('外部链接重复')
        let parent, version
        if (body.id) {
            const draft = await open(body.id, transaction)
            if ((draft.state.revision || null) !== body.revision) throw problem('草稿已更新，请关闭后重新打开', 409)
            parent = draft.parent
            version = draft.version
        } else {
            parent = body.databaseId ? await find(Database, body.databaseId, transaction) : await Database.create(dataset, { transaction })
        }
        const base = metadata(parent.toJSON())
        if (body.id && step !== 1) {
            const previous = JSON.parse(version.wizard || '{}')
            if (previous.base && Object.keys(previous.changes).some(k => base[k] !== previous.base[k] && base[k] !== dataset[k])) {
                throw problem('基本信息已变更，请返回第一步核对后保存', 409)
            }
        }
        const changes = Object.fromEntries(Object.entries(dataset).filter(([k, v]) => base[k] !== v))
        const label = field(body.label, 64, true)
        const values = { label, notes: field(body.notes), records: records == null || records === '' ? null : Number(records),
            links, wizard: JSON.stringify({ step, changes, base, revision: randomUUID() }) }
        if (version) await version.update(values, { transaction })
        else version = await parent.createVersion(values, { transaction })
        return preview({ parent, version, state: JSON.parse(values.wizard) }, transaction)
    }))

    router.post(path + '/files', receive, wrap(async (req, res) => {
        try {
            const category = field(req.body.category, 60, true)
            const file = req.files[0]
            if (req.files.length !== 1 || !file.size || file.size > policy.directLimit) throw problem('请选择单个不超过 100 MiB 的非空附件')
            await db.transaction(async transaction => {
                const version = await find(Version, req.params.id, transaction)
                if (version.publishedAt) throw problem('只能向草稿添加附件', 409)
                const where = { versionId: version.id, name: file.originalname }
                if (await File.count({ where, transaction }) || await Upload.count({ where, transaction })) throw problem('同名附件或任务已存在', 409)
                await File.create({ ...where, category, localRoot: disk.directory, key: file.filename, size: file.size }, { transaction })
            })
        } catch (err) {
            await cleanup(req.files.map(file => ({ localRoot: disk.directory, key: file.filename })))
            throw err
        }
        res.sendStatus(204)
    }))

    router.post(path + '/publish', transactionRoute(async (req, transaction) => {
        const draft = await open(req.params.id, transaction)
        await ensureIdle(draft.version.id, transaction)
        const data = await preview(draft, transaction)
        if (data.errors.length) throw problem(data.errors.join('；'), 409)
        if (!draft.state.revision || req.body.token !== data.token) throw problem('预览已过期，请重新预览', 409)
        await draft.parent.update(draft.state.changes, { transaction })
        await draft.version.update({ publishedAt: new Date(), wizard: null }, { transaction })
        return { databaseId: draft.parent.id }
    }))
}
