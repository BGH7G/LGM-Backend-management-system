const fs = require('node:fs/promises')
const disk = require('./localDisk')
const { S3 } = require('@aws-sdk/client-s3')

const directory = disk.directory
const { S3_BUCKET, S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY, S3_SECRET_KEY } = process.env
const client = S3_BUCKET && new S3({
    region: S3_REGION || 'us-east-1',
    endpoint: S3_ENDPOINT || undefined,
    forcePathStyle: process.env.S3_PATH_STYLE === 'true',
    credentials: S3_ACCESS_KEY ? { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY } : undefined,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED'
})
function object(key) {
    if (!client) throw Object.assign(new Error('未配置 S3 对象存储'), { statusCode: 503 })
    return { Bucket: S3_BUCKET, Key: 'research/' + key }
}
const local = disk.location
async function start(job) {
    if (job.storage === 's3') {
        const result = await client.createMultipartUpload({ ...object(job.id), ContentType: 'application/octet-stream' })
        job.remoteId = result.UploadId
    } else {
        job.localRoot = directory
        await fs.writeFile(local(job), '', { flag: 'wx' })
    }
}
async function write(job, index, buffer) {
    if (job.storage === 's3') {
        const response = await client.uploadPart({
            ...object(job.id), UploadId: job.remoteId, PartNumber: index + 1, Body: buffer
        })
        if (!response.ETag) throw Error('S3 未返回分片标识')
        return response.ETag
    }
    await disk.beforeWrite(job, buffer.length)
    const handle = await fs.open(local(job), 'r+')
    try {
        let offset = 0
        while (offset < buffer.length) {
            const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, index * job.chunkSize + offset)
            if (!bytesWritten) throw Error('写入分片失败')
            offset += bytesWritten
        }
        await handle.sync()
    } finally {
        await handle.close()
    }
}
async function complete(job, parts) {
    let size
    if (job.storage === 's3') {
        const target = object(job.id)
        try {
            await client.completeMultipartUpload({
                ...target, UploadId: job.remoteId,
                MultipartUpload: { Parts: parts.map(({ etag }, i) => ({ ETag: etag, PartNumber: i + 1 })) }
            })
        } catch (err) {
            // A previous completion may have succeeded before a database rollback.
            if (err.name !== 'NoSuchUpload') throw err
        }
        size = (await client.headObject(target)).ContentLength
    } else {
        size = (await fs.stat(local(job))).size
    }
    if (Number(size) !== Number(job.size)) throw Error('存储文件大小不一致')
}
async function discard(job) {
    if (job.storage === 's3') {
        try {
            await client.abortMultipartUpload({ ...object(job.id), UploadId: job.remoteId })
        } catch (err) {
            if (err.name !== 'NoSuchUpload') throw err
            await client.deleteObject(object(job.id))
        }
    } else await fs.rm(local(job), { force: true })
}
async function remove(file) {
    if (file.storage === 's3') return client.deleteObject(object(file.key))
    await fs.rm(local(file), { force: true })
}
async function stream(file, range) {
    if (file.storage === 's3') {
        const result = await client.getObject({
            ...object(file.key), Range: range ? 'bytes=' + range.start + '-' + range.end : undefined
        })
        return result.Body
    }
    const handle = await fs.open(local(file), 'r')
    return handle.createReadStream(range || {})
}
module.exports = { enabled: !!client, start, write, complete, discard, remove, stream, directory }
