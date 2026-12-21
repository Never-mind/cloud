# 飞书业务机器人研究备忘

## 现有可复用能力

- 飞书登录与 open_id 绑定：`src/lib/feishu-auth-service.ts`
- tenant_access_token 与机器人发文本：`src/lib/feishu-message-service.ts`
- 集采成本发票新增、校验、OBS 附件：`src/lib/settlement-project-service.ts`
- 发票识别：`src/lib/invoice-recognition-service.ts`
- 操作日志：`src/lib/operation-log.ts`

## 已验证

- 2026-12-12 通过当前自建应用机器人向 Neo 成功发送私聊消息，message_id：
  `om_x100b7ee96a95d4a0c065121bc29658e`
- 仅证明应用机器人发送能力、可见范围和账号绑定正常。

## 待核实

- Feishu v2 event callback 原始 payload、加密字段和 URL verification 规则。
- 文件消息中 file_key 的读取方式。
- 交互卡片 action callback 的事件字段和回调响应格式。
- 事件订阅后台是否使用 Encryption Key；生产环境是否已生成。

## 已完成核实

- 飞书官方事件文档：`im.message.receive_v1` 使用 v2 事件体，文件消息 `message.content` 为 JSON 字符串，包含 `file_key`/`file_name`。
- 下载消息资源接口：`GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=file`。
- 事件加密算法：SHA-256(Encrypt Key) 作为 AES-256-CBC 密钥，Base64 密文前16字节为IV。
- 签名算法：`SHA-256(timestamp + nonce + encrypt_key + rawBody)`，与 `X-Lark-Signature` 比较。
- 卡片回调类型：`card.action.trigger`，操作字段位于 `event.action.value`，调用者位于 `event.operator.open_id`。
- 机器人信息接口返回 `activate_status=2`，显示机器人已启用。

## 真实发票识别演练

- 使用已归档的 SYSCOM 发票重新识别，供应商和 LUZ NEWMEDIA 均按税号唯一匹配。
- PDF识别器未返回税率、税额和税务UUID；机器人已按含税金额减未税金额补齐税额 253.94，并按比例推算税率 16%。
- 发票号识别结果为 `FA26-2304923`，查重时按忽略 `/` 和 `-` 的方式与库内 `FA26/2304923` 匹配。

## 尚未完成

- 数据库迁移尚未在生产执行。
- 飞书 Verification Token / Encrypt Key 尚未写入生产服务器。
- 飞书后台事件与卡片回调地址尚未配置，因此还不能接收真实消息和点击。
