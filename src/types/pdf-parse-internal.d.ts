declare module 'pdf-parse/lib/pdf-parse.js' {
  interface PdfParseOptions {
    max?: number
    pagerender?: (pageData: any) => string | Promise<string>
    version?: string
  }
  interface PdfParseResult {
    numpages: number
    numrender: number
    info: any
    metadata: any
    version: string
    text: string
  }
  function pdfParse(dataBuffer: Buffer, options?: PdfParseOptions): Promise<PdfParseResult>
  export = pdfParse
}
