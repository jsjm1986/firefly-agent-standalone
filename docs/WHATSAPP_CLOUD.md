# WhatsApp 官方业务号接入与验收

## 默认行为

未设置 `WHATSAPP_CLOUD_CONFIG` 时，系统不注册公网回调。团队可登记业务号、拟稿、复制、在站外人工操作及记录往来。登记号码不会取得发送权。页面显示「Cloud API 已配置」只代表服务端存在路由。

## 接入准备

1. 先执行 `npm run migrate`，核实 `20261237_whatsapp_cloud.sql` 已应用，新增会话来源 `WHATSAPP_CLOUD`。数据库中已有的人工记录保持原样。
2. 用服务器密钥管理服务向进程注入单行 JSON 字符串 `WHATSAPP_CLOUD_CONFIG`。下列示例只描述字段，所有占位值都要替换。不得写进浏览器环境、代码仓库或工单。版本号按实际 Meta 应用的受支持版本填写。
3. 一个配置对应一个 Meta 应用。每个官方号码配置一条路由。WABA 和 phone number ID 均使用十进制字符串。号码 ID 和国际格式展示号码全局唯一。用户 ID 应属于对应租户的在职可写成员，承担来信入库审计。保存配置后重启服务。
4. 在 Meta 应用设置 HTTPS 回调 `/api/v1/webhooks/whatsapp`，验证令牌必须与配置一致，订阅 messages。反向代理保留原始 JSON 和签名头，关闭查询串、令牌及消息正文日志。用官方测试号做收发验收，再开放实际业务号。[Meta 消息接口](https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-phone-number/message-api)

```json
{
  "version": "v<主版本>.<次版本>",
  "appSecret": "<应用密钥，至少16字符>",
  "verifyToken": "<回调验证令牌，至少16字符>",
  "routes": [
    {
      "tenantId": "<租户 UUID>",
      "companyId": "<企业 UUID>",
      "userId": "<入库审计用户 UUID>",
      "wabaId": "<WhatsApp Business Account ID>",
      "phoneNumberId": "<Phone Number ID>",
      "displayPhone": "<带加号的国际号码>",
      "name": "出口业务一部",
      "accessToken": "<有权使用此号码的访问令牌>"
    }
  ]
}
```

## 用户操作与边界

- 在「托管与通道」查看号码。客户唯一已确认的 WhatsApp 号码匹配后，来信进入统一会话。未匹配或归属冲突时在业务号下查看待匹配，进入客户池核实号码，然后点击「重新匹配」。重复回调不能代替人工核实。
- 在「全渠道沟通」按近期会话业务号筛选。打开客户抽屉的 WhatsApp 页签，核对来信、业务号、客户号码和文本，点「核对并回复」后再确认。只支持最近一次沟通为官方来信、仍在 24 小时内的原号文字回复。当前每条来信最多成功提交一次。新来信、号码变更、待核验、停联和演练客户均会阻止不合条件的发送。
- 「已提交」只表示官方接口返回消息 ID。通过「刷新回执」核对最近一条官方外发状态。网络超时或结果不明时保留防重记录，须先在官方通道确认。非文本消息仅入库占位提示。暂未实现媒体下载、模板群发、跨窗口主动外呼和完整历史同步。
- 取消路由后重启即可停用对应号码。若令牌失效，先停用或更新配置，再验证真实回调。没有凭据时不能据此断言官方收发成功。

## 本地重复验收

`npm test -- whatsapp-cloud` 使用模拟 Graph 请求和签名回调。设置专用测试库 DATABASE_URL 后会在内存和 PostgreSQL 两种存储各运行一次。覆盖无配置、双号、租户隔离、重复回调、待匹配、过期、错号、确认、并发、防重、回执乱序和客户 STOP。不要与全量测试并行使用同一数据库。
