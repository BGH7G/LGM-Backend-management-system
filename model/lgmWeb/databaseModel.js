const { DataTypes: T } = require('sequelize')
const db = require('../index')

const Database = db.define('ResearchDatabase', {
    category: { type: T.STRING(60), defaultValue: '其他' },
    species: T.STRING,
    tissue: T.STRING,
    platform: T.STRING,
    source: T.STRING,
    projectUrl: T.STRING(1500),
    paperUrl: T.STRING(1500),
    samples: T.INTEGER.UNSIGNED,
    title: { type: T.STRING(150), allowNull: false },
    description: T.TEXT,
    citation: T.TEXT
})
const Version = db.define('ResearchVersion', {
    wizard: T.TEXT('medium'),
    links: {
        type: T.TEXT,
        get() { return JSON.parse(this.getDataValue('links') || '[]') },
        set(value) { this.setDataValue('links', JSON.stringify(value)) }
    },
    label: { type: T.STRING(64), allowNull: false },
    notes: T.TEXT,
    records: T.INTEGER.UNSIGNED,
    publishedAt: T.DATE(3)
}, { indexes: [{ unique: true, fields: ['databaseId', 'label'] }] })
const File = db.define('ResearchFile', {
    category: { type: T.STRING(60), defaultValue: '其他' },
    key: { type: T.UUID, allowNull: false },
    name: T.STRING,
    localRoot: T.TEXT,
    storage: { type: T.STRING(12), defaultValue: 'local' },
    size: T.BIGINT.UNSIGNED,
    downloads: { type: T.INTEGER.UNSIGNED, defaultValue: 0 },
    lastDownload: T.DATE
})
const Upload = db.define('ResearchUpload', {
    id: { type: T.UUID, primaryKey: true, defaultValue: T.UUIDV4 },
    owner: T.INTEGER,
    name: T.STRING,
    category: T.STRING(60),
    size: T.BIGINT.UNSIGNED,
    chunkSize: T.INTEGER,
    localRoot: T.TEXT,
    storage: T.STRING(12),
    remoteId: T.TEXT,
    hashes: { type: T.TEXT('medium'), allowNull: false }
})
Version.hasMany(Upload, { as: 'uploads', foreignKey: { name: 'versionId', allowNull: false }, onDelete: 'CASCADE' })
const DailyDownload = db.define('ResearchDailyDownload', {
    day: { type: T.DATEONLY, primaryKey: true },
    fileId: { type: T.INTEGER, primaryKey: true },
    count: { type: T.INTEGER.UNSIGNED, defaultValue: 0 }
}, { timestamps: false })
File.hasMany(DailyDownload, { foreignKey: 'fileId', onDelete: 'CASCADE' })
const Sample = db.define('ResearchSample', {
    sampleId: { type: T.STRING(120), allowNull: false },
    species: T.STRING,
    tissue: T.STRING,
    cohort: T.STRING,
    age: T.STRING,
    sex: T.STRING,
    extra: T.TEXT,
    searchText: T.TEXT
}, { timestamps: false, indexes: [{ unique: true, fields: ['versionId', 'sampleId'] }] })
Version.hasMany(Sample, { as: 'sampleRows', foreignKey: { name: 'versionId', allowNull: false }, onDelete: 'CASCADE' })
Database.hasMany(Version, { as: 'versions', foreignKey: { name: 'databaseId', allowNull: false }, onDelete: 'CASCADE' })
Version.hasMany(File, { as: 'files', foreignKey: { name: 'versionId', allowNull: false }, onDelete: 'CASCADE' })
File.belongsTo(Version, { foreignKey: 'versionId' })

// sync() creates new tables only. Upgrade existing installations without rebuilding tables.
async function ensureResearchColumns() {
    const query = db.getQueryInterface()
    for (const [model, names] of [
        [Database, ['category', 'species', 'tissue', 'platform', 'source', 'projectUrl', 'paperUrl', 'samples']],
        [Version, ['links', 'wizard']], [Upload, ['localRoot']], [File, ['localRoot', 'category', 'storage', 'downloads', 'lastDownload']]
    ]) {
        const table = model.getTableName()
        const columns = await query.describeTable(table)
        if (model === File && !columns.size.type.toUpperCase().includes('BIGINT')) {
            await query.changeColumn(table, 'size', { type: T.BIGINT.UNSIGNED })
        }
        for (const name of names) {
            if (!columns[name]) {
                const { type, defaultValue } = model.rawAttributes[name]
                await query.addColumn(table, name, { type, defaultValue, allowNull: true })
            }
        }
    }
}

module.exports = { ensureResearchColumns, db, Database, Version, File, Sample, Upload, DailyDownload }
