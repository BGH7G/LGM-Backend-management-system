const wrap = require('express-async-handler')
const { Op } = require('sequelize')
const { db, File, Upload, Version } = require('../../model/lgmWeb/databaseModel')
const disk = require('../../services/lgmWeb/localDisk')
const store = require('../../services/lgmWeb/fileStorage')

const cutoff = () => new Date(Date.now() - disk.staleDays * 86400000)
const stale = () => ({ storage: 'local', updatedAt: { [Op.lt]: cutoff() } })

module.exports = admin => {
    admin.get('/storage', wrap(async (_, res) => {
        const info = await disk.status()
        const count = await Upload.count({ where: stale() })
        res.set('Cache-Control', 'no-store').json({ ...info, count })
    }))

    admin.get('/storage/stale', wrap(async (_, res) => {
        const jobs = await Upload.findAll({ where: stale(), order: [['updatedAt', 'ASC']], limit: 100 })
        const versions = await Version.findAll({ where: { id: jobs.map(j => j.versionId), publishedAt: null },
            attributes: ['databaseId', 'id', 'label'] })
        const byId = new Map(versions.map(v => [v.id, v]))
        const rows = jobs.filter(j => byId.has(j.versionId)).map(job => {
            const version = byId.get(job.versionId)
            return { id: job.id, name: job.name, received: disk.received(job), size: Number(job.size),
                updatedAt: job.updatedAt, label: version.label, databaseId: version.databaseId, owner: job.owner }
        })
        res.set('Cache-Control', 'no-store').json(rows)
    }))

    admin.post('/storage/cleanup', wrap(async (req, res) => {
        const items = req.body?.items
        if (!Array.isArray(items) || !items.length || items.length > 100 ||
            items.some(v => !/^[0-9a-f-]{36}$/i.test(v?.id) || typeof v.updatedAt !== 'string')) {
            return res.status(400).json({ msg: '请选择待清理任务' })
        }
        let removed = 0
        let failed = 0
        for (const item of items) {
            try {
                const candidate = await Upload.findOne({ where: { ...stale(), id: item.id }, attributes: ['versionId'] })
                if (!candidate) continue
                const deleted = await db.transaction(async transaction => {
                    const version = await Version.findByPk(candidate.versionId, { transaction, lock: true })
                    if (!version || version.publishedAt) return false
                    const job = await Upload.findOne({ where: { ...stale(), id: item.id, versionId: version.id }, transaction, lock: true })
                    if (!job || job.updatedAt.toISOString() !== item.updatedAt) return false
                    if (await File.count({ where: { key: job.id }, transaction })) return false
                    await disk.assertDirectory(job)
                    await store.discard(job)
                    await job.destroy({ transaction })
                    return true
                })
                if (deleted) removed++
            } catch (e) {
                console.error('分片清理失败', item.id, e.code || e.name)
                failed++
            }
        }
        res.json({ removed, failed, skipped: items.length - removed - failed })
    }))
}
