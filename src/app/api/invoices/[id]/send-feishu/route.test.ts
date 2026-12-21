import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  email: vi.fn(),
  permission: vi.fn(),
  queryRows: vi.fn(),
  getInvoice: vi.fn(),
  readInvoiceFile: vi.fn(),
  sendFile: vi.fn(),
  log: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getAuthenticatedUserEmail: mocks.email }));
vi.mock("@/lib/permission-service", () => ({ getPermissionStateForEmail: vi.fn(async () => ({})) }));
vi.mock("@/lib/permission-definitions", () => ({ hasPermission: mocks.permission }));
vi.mock("@/lib/db", () => ({ queryRows: mocks.queryRows }));
vi.mock("@/lib/invoice-service", () => ({
  getInvoice: mocks.getInvoice,
  readInvoiceFile: mocks.readInvoiceFile,
}));
vi.mock("@/lib/feishu-message-service", () => ({ sendFeishuFileToUser: mocks.sendFile }));
vi.mock("@/lib/operation-log", () => ({ recordOperationLog: mocks.log }));

import { POST } from "./route";

function request(body: unknown = {}) {
  return new NextRequest("http://localhost/api/invoices/invoice-1/send-feishu", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function send(body: unknown = {}) {
  return POST(request(body), { params: Promise.resolve({ id: "invoice-1" }) });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.email.mockReturnValue("neo@example.test");
  mocks.permission.mockReturnValue(true);
  mocks.queryRows.mockImplementation(async (sql: string) => {
    if (sql.includes("LOWER(email)")) {
      return [{ userId: "user-1", displayName: "Neo", email: "neo@example.test", feishuOpenId: "ou_neo" }];
    }
    return [{ userId: "user-1", displayName: "Neo", email: "neo@example.test", feishuOpenId: "ou_neo" }];
  });
  mocks.getInvoice.mockResolvedValue({
    id: "invoice-1",
    status: "issued",
    invoiceNo: "WZ-202612-0001",
  });
  mocks.readInvoiceFile.mockResolvedValue({
    bytes: Buffer.from("%PDF-1.7 test"),
    contentType: "application/pdf",
    fileName: "WZ-202612-0001.pdf",
  });
  mocks.sendFile.mockResolvedValue({ ok: true, messageId: "om_1", fileKey: "fk_1" });
  mocks.log.mockResolvedValue(undefined);
});

describe("invoice send-to-Feishu API", () => {
  it("sends the issued invoice PDF to the current user's Feishu account", async () => {
    const response = await send();
    const json = await response.json();
    expect(response.status).toBe(200);
    expect(json).toMatchObject({ ok: true, recipientName: "Neo", fileName: "WZ-202612-0001.pdf" });
    expect(mocks.sendFile).toHaveBeenCalledWith("ou_neo", {
      bytes: Buffer.from("%PDF-1.7 test"),
      fileName: "WZ-202612-0001.pdf",
      fileType: "application/pdf",
    });
    expect(mocks.log).toHaveBeenCalledWith(expect.objectContaining({
      moduleKey: "invoices",
      action: "send_feishu",
      entityId: "invoice-1",
    }));
  });

  it("always targets the logged-in user even if a recipient id is posted", async () => {
    const response = await send({ recipientUserId: "someone-else" });
    expect(response.status).toBe(200);
    expect(mocks.sendFile).toHaveBeenCalledWith("ou_neo", expect.any(Object));
  });

  it("does not send when the recipient is not bound to Feishu", async () => {
    mocks.queryRows.mockImplementation(async (sql: string) => sql.includes("LOWER(email)")
      ? [{ userId: "user-1", displayName: "Neo", email: "neo@example.test", feishuOpenId: "" }]
      : [{ userId: "user-1", displayName: "Neo", email: "neo@example.test", feishuOpenId: "" }]);
    const response = await send();
    expect(response.status).toBe(400);
    expect(mocks.sendFile).not.toHaveBeenCalled();
  });

  it("refuses to send a void invoice", async () => {
    mocks.getInvoice.mockResolvedValue({ id: "invoice-1", status: "void", invoiceNo: "WZ-1" });
    const response = await send();
    expect(response.status).toBe(400);
    expect(mocks.readInvoiceFile).not.toHaveBeenCalled();
    expect(mocks.sendFile).not.toHaveBeenCalled();
  });

  it("reports Feishu send failures without claiming success", async () => {
    mocks.sendFile.mockResolvedValue({ ok: false, error: "应用缺少上传文件权限" });
    const response = await send();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "应用缺少上传文件权限" });
    expect(mocks.log).not.toHaveBeenCalled();
  });

  it("requires login and invoice view permission", async () => {
    mocks.email.mockReturnValue(null);
    expect((await send()).status).toBe(401);
    mocks.email.mockReturnValue("neo@example.test");
    mocks.permission.mockReturnValue(false);
    expect((await send()).status).toBe(403);
    expect(mocks.queryRows).not.toHaveBeenCalled();
  });
});
