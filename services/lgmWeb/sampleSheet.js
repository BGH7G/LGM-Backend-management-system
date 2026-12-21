const XLSX = require('xlsx')

const fields = {
    sampleId: ['样本编号', '模拟编号', '样本ID', 'sampleid', 'sample'],
    species: ['物种', '宿主', '研究物种', 'species', 'host'],
    tissue: ['采样部位', '组织部位', '部位', '组织', 'tissue', 'site'],
    cohort: ['分组', '模拟分组', '组别', 'group', 'cohort'],
    age: ['日龄', '年龄', 'age', 'agedays'],
    sex: ['性别', 'sex', 'gender']
}
const labels = Object.values(fields).map(names => names[0])
const normalize = s => s.toLowerCase().replace(/[\s_-]+/g, '')
const aliases = new Map(Object.entries(fields).flatMap(([key, names]) => names.map(n => [normalize(n), key])))
const maxRows = 10000

function parse(file) {
    if (!file || !/\.(csv|xlsx?)$/i.test(file.originalname)) throw Error('请选择 CSV、XLSX 或 XLS 文件')
    const csv = /\.csv$/i.test(file.originalname)
    let table
    try {
        const input = csv ? new TextDecoder('utf-8', { fatal: true }).decode(file.buffer) : file.buffer
        const book = XLSX.read(input, {
            type: csv ? 'string' : 'buffer', raw: true, sheets: 0, sheetRows: maxRows + 2, cellFormula: true
        })
        const sheet = book.Sheets[book.SheetNames[0]]
        const range = XLSX.utils.decode_range(sheet['!ref'])
        if (range.e.c >= 40 || range.e.r > maxRows) throw Error()
        if (Object.values(sheet).some(cell => cell?.f)) throw Error()
        table = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false, blankrows: true })
    } catch {
        throw Error('无法读取文件，请使用 UTF-8 CSV 或无公式的 Excel，首表最多 40 列、10000 行数据')
    }
    const [head, ...body] = table
    const names = (head || []).map(v => String(v).trim())
    const keys = names.map(n => aliases.get(normalize(n)) || 'extra:' + n)
    if (!keys.includes('sampleId')) throw Error('缺少“样本编号”列')
    if (names.some(n => !n || n.length > 80) || new Set(keys).size !== keys.length) throw Error('列名不能为空、重复或超过 80 个字符')
    const seen = new Set()
    const rows = []
    for (const [i, cells] of body.entries()) {
        const values = cells.map(v => String(v).trim())
        if (!values.some(Boolean)) continue
        const row = { searchText: values.join(' ') }
        const extra = []
        for (const [j, key] of keys.entries()) {
            const value = values[j] || ''
            if (value.length > (key === 'sampleId' ? 120 : 255)) throw Error('第 ' + (i+2) + ' 行的 ' + names[j] + ' 太长')
            if (key.startsWith('extra:')) extra.push([names[j], value])
            else row[key] = value
        }
        const id = row.sampleId.toLowerCase()
        if (!id || seen.has(id)) throw Error('第 ' + (i+2) + ' 行样本编号' + (id ? '重复：' + row.sampleId : '为空'))
        seen.add(id)
        row.extra = JSON.stringify(extra)
        rows.push(row)
    }
    if (!rows.length) throw Error('表格中没有样本')
    return rows
}

function asTable(rows) {
    const extra = JSON.parse(rows[0]?.extra || '[]')
    return {
        columns: [...labels, ...extra.map(([name]) => name)],
        rows: rows.map(row => [...Object.keys(fields).map(k => row[k] || ''), ...JSON.parse(row.extra).map(([,v]) => v)])
    }
}

function send(res, format, table, name) {
    const matrix = [table.columns, ...table.rows]
    if (format === 'csv') {
        const quote = value => {
            const safe = /^[\s]*[=+@-]/.test(value) ? "'" + value : value
            return '"' + safe.replace(/"/g, '""') + '"'
        }
        return res.attachment(name + '.csv').send('\uFEFF' + matrix.map(row => row.map(quote).join(',')).join('\r\n'))
    }
    const book = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet(matrix)
    sheet['!cols'] = table.columns.map(() => ({ wch: 20 }))
    XLSX.utils.book_append_sheet(book, sheet, '样本信息')
    return res.attachment(name + '.xlsx').send(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))
}
module.exports = { parse, asTable, send }
