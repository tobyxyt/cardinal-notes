function makePdf(label, pageCount = 1, withOutline = false, media = '[0 0 612 792]') {
  const children = [3, ...Array.from({ length: pageCount - 1 }, (_, index) => index + 6)]
  const stream = '0.0 0.4 0.7 rg 40 650 110 110 re f\nBT /F1 18 Tf 100 600 Td (' + label + ') Tj ET'
  const parts = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' + pageCount + ' /Kids [' + children.map((id) => id + ' 0 R').join(' ') + '] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox ' +
      media +
      ' /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + '\nendstream',
  ]
  for (let page = 2; page <= pageCount; page++) parts.push(parts[2])
  if (withOutline) {
    parts[0] = '<< /Type /Catalog /Pages 2 0 R /Outlines 7 0 R >>'
    parts[5] = parts[5].replace('/MediaBox', '/Rotate 90 /MediaBox')
    parts.push(
      '<< /Type /Outlines /First 8 0 R /Last 8 0 R /Count 1 >>',
      '<< /Title (Second chapter) /Parent 7 0 R /Dest [6 0 R /Fit] >>',
    )
  }
  const offsets = []
  let pdf = '%PDF-1.4\n' + ('%' + 'x'.repeat(100) + '\n').repeat(11000)
  for (const [index, part] of parts.entries()) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += index + 1 + ' 0 obj\n' + part + '\nendobj\n'
  }
  const xref = Buffer.byteLength(pdf)
  pdf +=
    'xref\n0 ' +
    (parts.length + 1) +
    '\n0000000000 65535 f \n' +
    offsets.map((n) => String(n).padStart(10, '0') + ' 00000 n \n').join('')
  return Buffer.from(
    pdf + 'trailer\n<< /Size ' + (parts.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n',
  )
}
export const PDF = makePdf('LAN').toString('base64')

// Keep live tests isolated even when the user's desktop service is running.
export const testPort = 47839
export const testTransport = {
  name: 'isolated-sync-service',
  transform(code, id) {
    if (id.endsWith('/src/sync/transport.ts')) return code.replace('127.0.0.1:47831', '127.0.0.1:' + testPort)
  },
}
