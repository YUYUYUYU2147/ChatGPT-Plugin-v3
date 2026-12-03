# 群聊自主回复交流对象识别

Status: done

## 目标
仅在群聊自主回复的正式模型请求中，让模型按「群友插话」而不是「回答提问」来发言；普通群聊、命令、@、私聊保持原样。

1. 系统提示词末尾追加本轮场景说明（`model/core.js` 的 `groupAutoReplyPrompt`）：

   > 【群聊自主回复】
   > 本次不是答题，而是群里的插话：下面这条消息不是发给你的，没有 @ 你，没有人问你，也没有人在等你的回答，它只是群里刚出现、值得接一句的话。
   > 随后禁止自辩式解释（知不知道自己、玩没玩过、在不在场）、禁止复述/评价原话、禁止用「你」承接；给出插话方式，并保留「消息里明确叫你的名字才按正常对话回应」的例外。

2. 自主回复不沿用一对一的群上下文措辞：
   - `then one who asks you now is X` → `The latest message is from X, and it is not necessarily addressed to you.`
   - `Config.groupContextTip`（「回答问题」「不要把我和其他人弄混」）→ 中性说明「只用来理解大家在聊什么；记录里的人在互相说话，不是在跟你说话」。
   - 覆盖三处代码：`handleSystem`（api / responses 共用）、Claude 分支、Gemini 分支。

## 边界
- 复用 `apps/chat.js` 的 `automatic && e.isGroup` 传入 `groupAutoReply`；不改触发概率、选择、限额与历史加载。
- 不新增模型调用；提示词不写回会话历史，重试/同协议备用仍携带一次。
- 不改按发言人存会话的现状（`groupMerge=false` 时自主回复仍写进该群友的会话），该项留作独立议题。

## 验证
- 四家 provider 请求的系统提示词末尾附加一次插话说明，且不含 `who asks you now is`、不含默认 `groupContextTip`。
- 同一入口的普通群聊仍保留原措辞与 `groupContextTip`。
- 运行 `npm run test:group-reply`；`node --check model/core.js`。
- 开发与测试阶段不部署、不重启，不擅自提交或推送。
