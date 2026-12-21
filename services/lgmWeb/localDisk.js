const fs = require('node:fs/promises')
const path = require('node:path')
const { Upload } = require('../../model/lgmWeb/databaseModel')

const legacy = path.resolve(__dirname, '../../storage/databases')
const configured = process.env.LGM_STORAGE_DIR?.trim()
const directory = configured ? path.resolve(configured) : legacy
const GiB = 1024 ** 3
function setting(key, fallback, min, max) {
    const n = Number(process.env[key] || fallback)
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}
const staleDays = setting('LGM_STALE_DAYS', 7, 1, 3650)
const warningPercent = setting('LGM_STORAGE_WARN_PERCENT', 85, 1, 100)
const reserve = setting('LGM_STORAGE_RESERVE_GIB', 2, 0, 1048576) * GiB
function problem(message, statusCode = 503) {
    return Object.assign(new Error(message), { statusCode })
}

// NULL means the original installation directory, even after changing LGM_STORAGE_DIR.
function root(row) {
    return row.localRoot || legacy
}
function location(row) {
    const key = row.key || row.id
    if (!/^[a-f0-9-]{36}$/i.test(key)) throw problem('无效的本地附件标识')
    return path.join(root(row), key)
}
async function prepare() {
    if (configured && !path.isAbsolute(configured)) throw problem('LGM_STORAGE_DIR 必须为绝对路径')
    try {
        await fs.mkdir(directory, { recursive: true })
        const [real, publicPath] = await Promise.all([
            fs.realpath(directory), fs.realpath(path.resolve(__dirname, '../../public'))
        ])
        const relative = path.relative(publicPath, real)
        if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
            throw problem('附件目录不能位于 public 下')
        }
        await fs.access(directory, fs.constants.W_OK | fs.constants.R_OK)
    } catch (err) {
        if (err.statusCode) throw err
        throw problem('无法访问附件目录，请检查挂载和读写权限')
    }
}
function received(row) {
    return Math.min(Number(row.size), JSON.parse(row.hashes).length * row.chunkSize)
}
async function space(dir) {
    try {
        const [stat, volume] = await Promise.all([fs.statfs(dir), fs.stat(dir)])
        const total = stat.blocks * stat.bsize
        if (!(total > 0)) throw Error()
        return { total, free: stat.bavail * stat.bsize, used: total - stat.bfree * stat.bsize, dev: volume.dev }
    } catch {
        throw problem('无法读取磁盘容量，请检查存储目录')
    }
}

// In-process holds cover multipart streams and the gap before a job commits.
const holds = new Set()
async function status() {
    await prepare()
    const { total, free, used, dev } = await space(directory)
    const pending = await Upload.findAll({ where: { storage: 'local' },
        attributes: ['size', 'hashes', 'localRoot', 'chunkSize'], raw: true })
    const devices = new Map([[directory, dev]])
    let committed = 0
    for (const job of pending) {
        const dir = root(job)
        if (!devices.has(dir)) devices.set(dir, await fs.stat(dir).then(s => s.dev).catch(() => dev))
        if (devices.get(dir) === dev) committed += Number(job.size) - received(job)
    }
    for (const hold of holds) committed += hold.bytes
    const available = Math.max(0, free - reserve - committed)
    return { directory, total, free, used, committed, reserve, available, staleDays, warningPercent,
        warning: used / total * 100 >= warningPercent || !available }
}

let gate = Promise.resolve()
function acquire(bytes) {
    const check = gate.then(async () => {
        const info = await status()
        if (!Number.isSafeInteger(bytes) || bytes <= 0) throw problem('上传大小无效', 400)
        if (bytes > info.available) throw problem('本地可用空间不足，请清理磁盘或更换存储位置', 507)
        const hold = { bytes }
        holds.add(hold)
        return () => holds.delete(hold)
    })
    gate = check.catch(() => {})
    return check
}
async function beforeWrite(job, length) {
    const { free } = await space(root(job))
    if (free < length + reserve) throw problem('剩余空间不足，已保留分片，请释放空间后续传', 507)
}
async function assertDirectory(job) {
    await fs.access(root(job), fs.constants.W_OK | fs.constants.R_OK)
}
module.exports = { directory, assertDirectory, location, status, acquire, beforeWrite, staleDays, received }
