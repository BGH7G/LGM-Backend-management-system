const wrap = require('express-async-handler')
const multer = require('multer')
const { Op } = require('sequelize')
const { db, Version, Sample } = require('../../model/lgmWeb/databaseModel')
const sheet = require('../../services/lgmWeb/sampleSheet')

function problem(message, statusCode = 400) {
    return Object.assign(new Error(message), { statusCode })
}

async function attachCounts(rows) {
    const versions = rows.flatMap(d => d.versions)
    if (!versions.length) return
    const counts = await Sample.count({ group: ['versionId'], where: { versionId: versions.map(v => v.id) } })
    const map = new Map(counts.map(row => [row.versionId, Number(row.count)]))
    for (const v of versions) v.setDataValue('sampleCount', map.get(v.id) || 0)
    for (const d of rows) {
        const current = d.versions.find(v => v.publishedAt)
        if (current && map.has(current.id)) d.setDataValue('samples', map.get(current.id))
    }
}

const receive = multer({ limits: { fileSize: 5 * 1024 ** 2, files: 1, fields: 3 } }).single('file')
function upload(req, res, next) {
    receive(req, res, err => next(err ? problem('请上传单个不超过 5 MB 的表格') : undefined))
}

const importRows = wrap(async (req, res) => {
    const { id } = req.params
    if (!/^[1-9]\d*$/.test(id)) throw problem('版本编号无效')
    let rows
    try { rows = sheet.parse(req.file) } catch (err) { throw problem(err.message) }
    const result = await db.transaction(async transaction => {
        const version = await Version.findByPk(id, { transaction, lock: true })
        if (!version) throw problem('版本不存在', 404)
        if (version.publishedAt) throw problem('请新增版本或撤回后再导入样本', 409)
        const where = { versionId: version.id }
        const current = await Sample.max('id', { where, transaction }) || 0
        if (req.body.mode === 'preview') {
            return { ...sheet.asTable(rows.slice(0, 5)), total: rows.length, revision: String(current) }
        }
        if (req.body.mode !== 'replace' || req.body.revision !== String(current)) throw problem('请重新预览后再确认导入', 409)
        await Sample.destroy({ where, transaction })
        for (let i = 0; i < rows.length; i += 200) {
            await Sample.bulkCreate(rows.slice(i, i + 200).map(row => ({ ...row, ...where })), { transaction })
        }
        return { total: rows.length }
    }).catch(err => {
        if (err.name === 'SequelizeUniqueConstraintError') throw problem('样本编号重复，请核对后重试')
        throw err
    })
    res.json(result)
})

const filters = ['species', 'tissue', 'cohort', 'age', 'sex']
const read = admin => wrap(async (req, res) => {
    const { id } = req.params
    if (!/^[1-9]\d*$/.test(id)) throw problem('版本编号无效')
    const { q, format } = req.query
    const page = Number(req.query.page || 1)
    const size = Number(req.query.size || 10)
    if (!Number.isInteger(page) || page < 1 || page > 10000 || ![10, 20, 50, 100].includes(size)) throw problem('分页参数无效')
    const where = { versionId: id }
    for (const key of [...filters, 'q']) {
        const value = req.query[key]
        if (!value) continue
        if (typeof value !== 'string' || value.length > 255) throw problem('筛选条件无效')
        if (key === 'q') where.searchText = { [Op.like]: '%' + q.replace(/[\\%_]/g, '\\$&') + '%' }
        else where[key] = value
    }
    const result = await db.transaction(async transaction => {
        const version = await Version.findByPk(id, { transaction })
        if (!version || (!admin && !version.publishedAt)) throw problem('版本不存在或未发布', 404)
        const options = { where, transaction, order: [['id', 'ASC']], attributes: { exclude: ['searchText'] } }
        if (format === 'csv' || format === 'xlsx') {
            return { file: sheet.asTable(await Sample.findAll(options)) }
        }
        const { rows, count } = await Sample.findAndCountAll({ ...options, offset: (page - 1) * size, limit: size })
        const choices = {}
        for (const key of filters) {
            const values = await Sample.findAll({
                transaction, where: { versionId: id }, attributes: [key], group: [key], order: [[key, 'ASC']], raw: true
            })
            choices[key] = values.map(v => v[key]).filter(Boolean)
        }
        return { ...sheet.asTable(rows), total: count, choices }
    })
    res.set('Cache-Control', 'private, no-store')
    if (result.file) return sheet.send(res, format, result.file, 'samples-version-' + id)
    res.json(result)
})

const template = (_, res) => sheet.send(res, 'xlsx', sheet.asTable([]), 'sample-template')
module.exports = { read, attachCounts, template, upload, importRows }
