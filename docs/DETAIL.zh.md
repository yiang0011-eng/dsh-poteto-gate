# dsh-poteto-gate（土豆姐门禁）v0.6.1

不发一条常驻的 system prompt。平时零 token，只在已经踩线的那一刻补一句短话；另外开头有一个「土豆姐中文翻译器」：用户说一句 → 插件后台忠实翻译成中文（≤240 字），不改写任务、不追加确认步骤，然后 agent 开干。

## 从土豆姐（Lauren Tan / @poteto）到这条插件

她的说法可以压成四句：

1. **提示词太多，模型会变傻。** 能用代码、lint、类型、测试做的，就别写成文字规则。她在 2026-12-21 的《土豆金字塔 v2》里把杠杆从高到低排成：代码库 / lint / 类型 / 测试 → 运行时验证 → 文字规则 → 人工复核；并说「1000 个 Skill 描述每次开局注入都烧 Token」。
2. **System prompt 和 Skill 都只是 bug fix（2026-12-04 Latent Space）。** 优先级：把环境搭对 → 模型自己会做；遇到它真做错的，先想「能不能变成确定性检查」，不能才写一句。
3. **「in your own words」／把话说清。** 用户按需说一句，比如 `/sharpen`，而不是预先往 system prompt 里灌一大篇。
4. **先质量、后吞吐。** 能自动检查的，交给门禁；剩下的才交给人（2026-12-21）。

所以这个插件的机制只有一闸、一拦、一本账——全部在**踩线时**才行动，不常驻、不改 system prompt、不写新 session 事件。

## 1. 证据收尾门（agent/turn-stopping）

一轮要结束时，从 session 日志里找：最后一次成功的 write / edit / apply_patch 之后，有没有一条成功的验证命令（npm test、pytest、go test、node --test、tsc、eslint 等）。v0.4.0 起不再只看工具是否报错：命令输出里出现 `N failed`、`not ok`、`N errors`、`AssertionError`、`[exit code: N]`（N≠0）或 `FAIL` 也算失败；失败后没有成功验证跟上、最后一段 assistant 文字还说「已完成 / 已修复 / 测试通过 …」（且没明说「未验证」），就用 `agent.steer` 注入一句按日志对账的短话：引用失败那条的 seq、命令和失败摘录，要求改口或重跑。另外，即使本轮没有编辑，只要最后文字声称「测试/验证通过」而日志里没有任何成功验证，也会被打回。同一轮最多打回一次；之后有成功的验证会清掉先前的失败。

v0.6.0 把「什么算证据」分级落地，防止一种验证冒充另一种：

- **证据类型**：改动后默认要有新的成功验证；宣称「测试通过」需要成功跑过测试。最后文字说「已完成」但只有文字、没有对应证据时打回。
- **测试写完 ≠ 跑过**：只创建/修改测试文件、只写验证方案、说「测试已写好」而没有运行结果，打回要求实际运行。
- **性能宣称**：出现「快/慢多少倍、60fps、零依赖、性能、吞吐、延迟、内存」等词，必须在最后一次编辑后有成功的 benchmark / trace / 基线 / 前后对比证据；普通 `npm test` 通过不算。
- **视觉/真实应用宣称**：出现「界面/画面/视觉/截图/录屏/真实运行」等词，必须在最后一次编辑后有真实应用证据（cua_run_code 成功结果、Playwright、截图、录屏等）；普通测试不算。
- **复现优先**：修复类结论（fix / 修好 / 根治 / 修 bug）会追加提示「附复现步骤或修复前后对比」；已有 post-edit 成功测试结果时可接受，不强制 edit 前先写复现。
- **长任务交付摘要**：本轮工具调用 ≥8 次且已经验证通过时，结束前必须给 4 行交付摘要（改了什么；运行了什么命令及结果；产物/路径；还有哪些未验证）；只写「已完成」会被轻推一次。
- **合法停线**：明说「未验证 / 无法复现 / 不是 bug / 风险太大」时视为主动停线，不打回；不要为了完成逼出假完成。
- **独立复核提示**：登录、权限、支付、同步、删除、迁移、发布、部署、安全、认证、数据库等高风险改动，追加一句建议另一模型或未参与实现的 agent 复核；只提示，**不会自动多开 agent**。

不命中就不说话，成本是零的——没有靠加提示词让模型「更聪明」，只在它撒谎或偷懒时戳一下。

## 2. 防绕过门（tools/pre-execute）

新写入的代码里若出现绕开验证的写法：TypeScript 抑制注释、ESLint disable、Python 的 type: ignore/noqa、test.skip / describe.skip、--no-verify，就 `deny` 这次调用，并回一句「去掉绕过、去修根因」。只检查 write / edit / apply_patch 的新增文本；写文档等非代码文件不动。

## 3. 任务翻译：开场与轮内插话（agent/pre-step）

每当一条新的未翻译用户消息进模型前——无论是某轮第 1 步的开场消息，还是同一轮后续 step 插入的插话——用一次很短的非 reasoning LLM 调用，把用户原话忠实翻译成中文（尽量 ≤240 字），保留专名、路径、数字、选项编号和语气；原文已是中文则几乎原样保留。只处理 `source.kind === 'user'` 的真实用户消息；time-context 等系统消息、插件自己注入的 `dsh-poteto-gate：…` 提示、已经带 `[土豆姐翻译]` 的消息都不动。翻译失败就原样放行，不写 session 事件，也不给用户看（后台完成）。默认开启，`config.translator=false` 可关；`/poteto off` 同关。
上下文只用于理解指代和省略；用户是在回答上一轮提问或选项（例如只回「对」「选 2」）时，只翻译这一次的回答，不重复上一句的问题，不重新发明「先问」，也不加「已确认」前缀。
v0.5.2 修正了漏翻译：此前只处理 `step === 1`，同一轮被用户插话打断后进入 step 2+ 的消息会原样落盘；现在按「新进入模型的未翻译用户消息」判断，不再依赖步号。
v0.6.1 修正了翻译降质：v0.6.0 把提示词写成「任务契约 + 先问/先复述/已确认」，实测会替用户编造追问或确认步骤。现在提示词只允许忠实翻译，并在代码加了确定性兜底 `RISKY_TRANSLATION_RE`：译文若出现任务契约标题、「等用户确认再执行」「请确认」等模式，直接丢弃并原样放行用户原话。

## 4. 动态裁剪（v0.5.1，agent/inbox/inserted + agent/pre-step）

用户新任务进入 inbox 后，先挂起该 turn（`agent.runMaintenance`），翻译任务原文，再用一次短 LLM 选择器（`maxTokens 500`，只按名字输出 `{"tools":[],"skills":[]}`）从当前可用工具与 Skill 中选出最小集合；随后在 `agent.ctx.tools.restrict({ deny })` 里把未选中的工具全部 deny，并在 `agent/pre-step` 的 step 1 把 skill catalog 裁到只留选中的 Skill（一个都没选就整条移除）。限制只作用于该 agent 作用域；任何一步失败、超时或选择结果为空都 fail-open，不限制、保持默认全量。只在会话的第一个任务（日志里还没有 turn/start 或 assistant/message）执行裁剪；后续用户消息沿用同一套工具与 Skill 限制，不重新选择——避免每轮改 tools 前缀打断 prompt cache，也避免长会话里工具突然消失。

实测（只读任务「读 README 并回答验收标准」，子代理会话）：工具数 65 → 2，工具 schema 63,808 → 5,091 字节（-92%），skill catalog 8 条 → 移除，首步 inputTokens 19,560 → 11,998（-39%），答案正确。首次实测选择器对纯读任务多选了 `cua_run_code`，带入 18,300 字符的 CUA 说明；已在 SELECTOR_PROMPT 中补充「普通读写/测试任务优先只留核心工具、非桌面任务不选 cua_run_code / computer-use」规则。0.5.1 又加了一道确定性兜底：原文与译文都不含桌面关键词时，从选择结果里剔除 cua_run_code、computer-use 技能，剔完为空就保留原选择。

**口径修正（2026-12-30，DSH 0.4.0-rc.2 实测）**：`cua_run_code` 是 DSH 的 `dsh-cua` 以 PTC 程序入口身份注册的**自有层**工具，不在 `tools.names(agent).restrictable` 里，`tools.restrict({ deny })` 拦不掉它。因此「65 → 2」里被裁掉的是其它可限制工具，剩下的两个是选择器选中的 `read` 加不可裁剪的 `cua_run_code`；非桌面任务的 CUA 硬过滤只能把 cua_run_code 从选择结果中去掉，在 PTC 预设下它仍会作为程序入口出现在最终工具列表，并带着约 18KB 的计算机操作说明。要彻底去掉它需改用非 PTC 预设或由 DSH 侧调整，这不是插件能解决的。

## 5. 账本与开关

- `/poteto`：看开启状态、本进程累计打回 / 拦截 / 翻译 / 裁剪次数（含失败数）、本会话最近一次检查的 seq。
- `/poteto off` / `/poteto on`：开关；`/poteto reset`：清计数。
- Composer 左区（`conversation.input.left`，`完全权限` 旁）也有一个「Potato」按钮（开=绿，关=黄），点一下即可；状态存本会话的 `potetoGate` session projection（按会话持久），由 `/poteto` 的 `command/run` 事件折出，不在挂载时读状态。
- `cordis.patch.yml` 的 config 支持 `enabled`、`evidenceGate`、`bypassGate`、`translator`、`dynamic`（默认全 true）。
- 不新增 tool。证据门不增加每轮输入；翻译器对每条新的未翻译用户消息（开场或轮内插话）多一次短 LLM 调用（maxTokens 360，不带 reasoning），已翻译消息、系统消息和门禁提示不调用。检查状态在 turn-stopping 时从 session 事件现算；开关状态由 session projection 持久化，其余只留内存账本。

## 6. 反复纠错转规则（约定，不是自动门禁）

同一个问题被纠正两次后，应该沉淀到更硬的层：lint / 类型规则、回归测试或项目级规则，而不是继续堆提醒。插件不自动累积规则，避免 prompt 膨胀；这属于工作约定，不是代码门禁。

## 边界（须知）

- 这是启发式：只认 `pwsh` 里带验证关键词的命令、只认一组常见的绕过写法，不做语义判定。
- 只有「上次成功编辑之后、本轮之内」的验证才作数。
- 证据门禁是启发式：按命令关键词、输出失败信号和结论关键词判定，可能漏掉不常见措辞或对过宽的宣称误报；它是提醒，不是沙箱。
- 对没有改动、纯问答的轮次不会触发。
- 翻译器是单次小 LLM 翻译，可能漏细节或误译；v0.6.1 对模板/确认语硬回退，失败自动原样放行。它不改 system prompt。
- 动态裁剪依赖选择器判断，可能多留或漏留一个工具；失败时自动放行，未选中但确实需要的工具会被隐藏，可 `/poteto off` 或 `dynamic=false` 关闭。
- 发现误报就 `/poteto off`，或把 config 的 evidenceGate / bypassGate / translator / dynamic 设为 false。

## 来源

- poteto.fyi 文章与提示词：https://poteto.fyi
- Latent Space 2026-12-04：https://www.youtube.com/watch?v=wyM8cSv85hk
- 《土豆金字塔 v2》2026-12-21：https://hifox.com/blog/software-factory-myth-product-first/
- All Code Is Slop 2026-11-14：https://www.youtube.com/watch?v=O_zcc6Xl12g
