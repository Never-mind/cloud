import { describe, expect, it, vi } from "vitest";
import {
  DOCUMENT_UPLOAD_MAX_FILE_SIZE,
  uploadDocumentFilesSequentially,
} from "./document-upload";

describe("uploadDocumentFilesSequentially", () => {
  it("uploads files one by one and continues after one failure", async () => {
    const order: string[] = [];
    const progress: string[] = [];
    const result = await uploadDocumentFilesSequentially(
      [
        { name: "a.pdf", size: 10 },
        { name: "bad.pdf", size: 20 },
        { name: "c.xlsx", size: 30 },
      ],
      async (file) => {
        order.push(file.name);
        if (file.name === "bad.pdf") throw new Error("OBS 写入失败");
        return file.name;
      },
      (completed, total, fileName) => progress.push(`${completed}/${total}:${fileName}`),
    );

    expect(order).toEqual(["a.pdf", "bad.pdf", "c.xlsx"]);
    expect(result.uploaded).toEqual(["a.pdf", "c.xlsx"]);
    expect(result.failed).toEqual([{ name: "bad.pdf", reason: "OBS 写入失败" }]);
    expect(progress).toEqual(["1/3:a.pdf", "2/3:bad.pdf", "3/3:c.xlsx"]);
  });

  it("rejects an oversized file without calling the uploader for it", async () => {
    const upload = vi.fn(async (file: { name: string }) => file.name);
    const result = await uploadDocumentFilesSequentially(
      [{ name: "large.zip", size: DOCUMENT_UPLOAD_MAX_FILE_SIZE + 1 }],
      upload,
    );
    expect(upload).not.toHaveBeenCalled();
    expect(result.failed[0]).toEqual({ name: "large.zip", reason: "文件超过 50MB" });
  });
});
