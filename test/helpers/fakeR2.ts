/** The slice of an R2 bucket that backups use. Like R2, it shows a file only once its upload is complete. */
export function createFakeR2({ losesBytes = 0 } = {}) {
  const files = new Map<string, { body: Uint8Array; uploaded: Date; parts: number[] }>()
  let aborted = 0
  const bucket = {
    list: async ({ prefix = '' } = {}) => ({
      objects: [...files].filter(([key]) => key.startsWith(prefix)).map(([key, f]) => ({ key, uploaded: f.uploaded, size: f.body.length })),
    }),
    delete: async (key: string) => { files.delete(key) },
    createMultipartUpload: async (key: string) => {
      const parts = new Map<number, Uint8Array>()
      return {
        uploadPart: async (partNumber: number, body: Uint8Array) => {
          parts.set(partNumber, body.slice())
          return { partNumber, etag: String(partNumber) }
        },
        complete: async (uploaded: { partNumber: number }[]) => {
          const bodies = uploaded.map(p => parts.get(p.partNumber)!)
          const whole = Buffer.concat(bodies)
          const body = new Uint8Array(whole.subarray(0, whole.length - losesBytes))
          files.set(key, { body, uploaded: new Date(), parts: bodies.map(b => b.length) })
          return { key, size: body.length }
        },
        abort: async () => { aborted++ },
      }
    },
  }
  return { bucket, files, aborts: () => aborted }
}
