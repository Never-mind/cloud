export const DOCUMENT_UPLOAD_MAX_FILE_SIZE = 50 * 1024 * 1024;

export type DocumentUploadFailure = {
  name: string;
  reason: string;
};

/**
 * 文档库逐个上传文件。
 *
 * 多文件共用一个大请求时，反向代理、浏览器和 Next.js 的请求体上限会叠加；
 * 一个较大文件还会阻断整批。这里保持顺序执行，单个文件失败后继续上传后面的文件。
 */
export async function uploadDocumentFilesSequentially<
  TFile extends { name: string; size: number },
  TResult,
>(
  files: TFile[],
  uploadOne: (file: TFile) => Promise<TResult>,
  onProgress?: (completed: number, total: number, fileName: string) => void,
) {
  const uploaded: TResult[] = [];
  const failed: DocumentUploadFailure[] = [];
  for (const [index, file] of files.entries()) {
    try {
      if (file.size > DOCUMENT_UPLOAD_MAX_FILE_SIZE) {
        throw new Error("文件超过 50MB");
      }
      uploaded.push(await uploadOne(file));
    } catch (error) {
      failed.push({
        name: file.name,
        reason: error instanceof Error ? error.message : "上传失败",
      });
    } finally {
      onProgress?.(index + 1, files.length, file.name);
    }
  }
  return { uploaded, failed };
}
