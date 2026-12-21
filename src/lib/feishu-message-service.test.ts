import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendFeishuFileToUser } from "./feishu-message-service";

type FetchCall = {
  url: string;
  init?: RequestInit;
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function clearTenantTokenCache() {
  delete (globalThis as typeof globalThis & { __feishuTenantToken?: unknown }).__feishuTenantToken;
}

function mockFeishuFetch(options: {
  upload?: unknown;
  send?: unknown;
} = {}) {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.includes("/open-apis/auth/v3/tenant_access_token/internal")) {
      return jsonResponse({ code: 0, tenant_access_token: "tenant-token", expire: 7200 });
    }
    if (url.includes("/open-apis/im/v1/files")) {
      return jsonResponse(options.upload ?? { code: 0, data: { file_key: "file-key-123" } });
    }
    if (url.includes("/open-apis/im/v1/messages")) {
      return jsonResponse(options.send ?? { code: 0, data: { message_id: "message-123" } });
    }
    return jsonResponse({ code: 404, msg: "unexpected URL" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

beforeEach(() => {
  clearTenantTokenCache();
  vi.stubEnv("FEISHU_APP_ID", "cli_test");
  vi.stubEnv("FEISHU_APP_SECRET", "secret");
});

afterEach(() => {
  clearTenantTokenCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("sendFeishuFileToUser", () => {
  it("uploads a PDF and sends it as a file message to the receiver", async () => {
    const { calls } = mockFeishuFetch();
    const result = await sendFeishuFileToUser("ou_testuser", {
      bytes: Buffer.from("pdf-content"),
      fileName: "invoice.pdf",
      fileType: "application/pdf",
    });

    expect(result).toEqual({ ok: true, messageId: "message-123", fileKey: "file-key-123" });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/open-apis/auth/v3/tenant_access_token/internal",
      "/open-apis/im/v1/files",
      "/open-apis/im/v1/messages",
    ]);

    const upload = calls[1];
    expect(upload.init?.method).toBe("POST");
    expect(upload.init?.headers).toEqual({ Authorization: "Bearer tenant-token" });
    expect(upload.init?.body).toBeInstanceOf(FormData);
    const form = upload.init?.body as FormData;
    expect(form.get("file_type")).toBe("pdf");
    expect(form.get("file_name")).toBe("invoice.pdf");
    const uploadedFile = form.get("file") as File;
    expect(uploadedFile.name).toBe("invoice.pdf");
    expect(uploadedFile.type).toBe("application/pdf");
    expect(await uploadedFile.text()).toBe("pdf-content");

    const send = calls[2];
    expect(send.init?.headers).toEqual({
      "Content-Type": "application/json; charset=utf-8",
      Authorization: "Bearer tenant-token",
    });
    expect(JSON.parse(String(send.init?.body))).toEqual({
      receive_id: "ou_testuser",
      msg_type: "file",
      content: JSON.stringify({ file_key: "file-key-123" }),
    });
  });

  it("uses stream upload for XML and preserves the MIME type", async () => {
    const { calls } = mockFeishuFetch();
    const result = await sendFeishuFileToUser("ou_testuser", {
      bytes: Buffer.from("<Invoice />"),
      fileName: "folder/invoice.xml",
      fileType: "application/xml",
    });

    expect(result.ok).toBe(true);
    const form = calls[1].init?.body as FormData;
    expect(form.get("file_type")).toBe("stream");
    expect(form.get("file_name")).toBe("folder_invoice.xml");
    const uploadedFile = form.get("file") as File;
    expect(uploadedFile.type).toBe("application/xml");
    expect(await uploadedFile.text()).toBe("<Invoice />");
  });

  it("rejects invalid recipients and empty files without calling Feishu", async () => {
    const { fetchMock } = mockFeishuFetch();
    const invalidReceiver = await sendFeishuFileToUser("bad-id", {
      bytes: Buffer.from("pdf"),
      fileName: "invoice.pdf",
    });
    expect(invalidReceiver).toMatchObject({ ok: false, error: expect.stringContaining("open_id") });

    const emptyFile = await sendFeishuFileToUser("ou_testuser", {
      bytes: Buffer.alloc(0),
      fileName: "invoice.pdf",
    });
    expect(emptyFile).toMatchObject({ ok: false, error: expect.stringContaining("为空") });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns a permission hint when uploading the file is rejected", async () => {
    const { calls } = mockFeishuFetch({
      upload: { code: 99991672, msg: "permission denied" },
    });
    const result = await sendFeishuFileToUser("ou_testuser", {
      bytes: Buffer.from("pdf"),
      fileName: "invoice.pdf",
    });

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("im:resource"),
    });
    expect(calls.some((call) => call.url.includes("/im/v1/messages"))).toBe(false);
  });

  it("does not send a message if the upload response has no file key", async () => {
    const { calls } = mockFeishuFetch({ upload: { code: 0, data: {} } });
    const result = await sendFeishuFileToUser("ou_testuser", {
      bytes: Buffer.from("pdf"),
      fileName: "invoice.pdf",
    });

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("上传飞书文件失败") });
    expect(calls.some((call) => call.url.includes("/im/v1/messages"))).toBe(false);
  });

  it("reports a send failure after the upload succeeds", async () => {
    mockFeishuFetch({
      send: { code: 230001, msg: "send rejected" },
    });
    const result = await sendFeishuFileToUser("ou_testuser", {
      bytes: Buffer.from("pdf"),
      fileName: "invoice.pdf",
    });

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringMatching(/飞书文件发送失败.*send rejected/),
    });
  });
});
