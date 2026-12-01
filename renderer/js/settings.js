'use strict';

(function () {
  const api = window.wenchen;
  const UI = window.UI;
  const $ = (id) => document.getElementById(id);

  const state = {
    info: null,
    settings: null,
    vault: null,
    oauth: null,
    xgorb: null,
    cloud: null,
  };

  // 各版本更新日志（用于「更新」页展示当前版本改动）
  const CHANGELOG = {
    '1.5.5': [
      '修复 FTP 删除非空目录报错「550 Directory not empty」：现在会先递归清空目录内的文件与子目录，再删除目录本身，完成后提示删除项数',
      '删除目录的确认框改为明确提示「目录内所有文件和子目录会一并删除」，避免误操作',
      '修复 FTP 空目录被误判为读取失败（提示「无法读取目录列表」）：空目录现在正常显示「该目录为空」',
    ],
    '1.5.4': [
      '修复多行命令回车异常：粘贴的 curl 等续行命令不再被拼成一行或拆成多条历史，按 shell 真实续行状态合并为一条完整命令',
      '多行粘贴统一把 LF/CRLF 归一化为 CR，兼容 Windows OpenSSH 等只识别回车确认的 shell；命令历史与高危拦截对粘贴内容同样生效',
      '多会话广播下的多行输入改为合并确认后一次发送，避免重复弹窗与续行丢失',
    ],
    '1.5.3': [
      '修复版本号比较在预发布标识含数字时按字符串排序的误判（beta.10 曾被当成小于 beta.2），更新器判断更准确',
      '本地配置原子写入的临时文件加入随机后缀，避免并发写入时临时文件互相覆盖',
      '全面走查 8 个窗口、156 个 IPC 通道与主要按钮点击流程；补充 README、MIT 许可证与开源忽略规则，方便社区参与',
    ],
    '1.5.2': [
      '账号提供商图标改为本地内置图片：直接从文谶账号与 X-GORB 站点下载的图标打包进应用，登录页与设置页不再联网加载',
      '打开设置窗口时账号区图标与用户名一起瞬间显示，不再出现「先空白、再重新加载」的闪烁',
    ],
    '1.5.1': [
      '修复 SFTP 双栏窗口点关闭反而把主窗口关掉、SFTP 窗口关不掉的问题（改为只关自己，并在关闭时自动断开该窗口建立的会话）',
      'SFTP 窗口取消「连接」按钮：默认不选主机，选中即连接，状态栏与右侧同步显示「正在建立连接…」',
      'FTP 窗口连接时显示「正在建立连接」提示，连接按钮同步变为「连接中…」，并修复偶发弹出两条「已连接」提示',
      'FTP 窗口移除多余的目录树，文件列表改用整幅宽度',
      '修复 AI 思考过程不实时显示（此前要折叠再展开才看得到内容），现在边思考边显示并自动滚到最新一行',
      'AI 迷你窗口标题栏不再拥挤：故障诊断 / 巡检周报 / 多模型对比 / 导出 / 清空收进「更多」菜单',
      '修复多模型对比面板显示异常：面板改为不透明卡片、模型名完整可见、背景加模糊遮罩',
      '修复偶发「关闭设置窗口时主窗口一起被关掉」：子窗口关闭后的极短时间内的点击不再落到主窗口的关闭按钮上',
      '修复打开设置时账号图标重新加载、用户名先显示「未登录」再跳变：图标改内置、账号信息按上次缓存秒开',
    ],
    '1.5.0': [
      '新增 AI 故障诊断：一键让 AI 采集 CPU/内存/磁盘与系统日志并给出诊断结论与修复建议',
      '新增 AI 巡检周报：汇总审计记录生成周报，可一键导出为 HTML 文件',
      '新增多模型对比：同一问题同时发给两个模型，左右分栏对比回答与耗时',
      'AI 会话改为落盘保存（userData），进程被强杀也不再丢失对话',
      '终端选中内容右键可直接「AI 解释选中内容」',
      '新增 SFTP 双栏窗口：左侧本地目录、右侧远端目录，双击进入目录/直接下载，支持上传、下载、新建文件夹、重命名、删除',
      'FTP 窗口新增目录树：左侧树形浏览，点目录名直接跳转，展开时按需加载子目录',
      '新增文件权限编辑器：9 个读/写/执行复选框 + 八进制输入双向同步，FTP（SITE CHMOD）与 SFTP（chmod）通用',
      '新增传输队列：FTP 与 SFTP 窗口底部可展开队列，显示每个文件的上传/下载进度',
      '新增文件对比：FTP 右键文件可选本地文件对比，逐行高亮仅本地 / 仅远端的差异',
    ],
    '1.3.0': [
      '新增会话标签恢复：重启应用后自动重开上次的标签页与本地终端（设置 → 终端可关闭）',
      '新增快速连接浮层：Ctrl+P 输入主机名/地址模糊匹配，回车直达；也支持 user@host:port 新建主机',
      '新增高危命令拦截：rm -rf /、mkfs、dd 写盘、关机重启、下载即执行等 14 类规则执行前二次确认并写审计，支持自定义正则',
      '新增主机指纹 TOFU 校验：首次连接记录指纹，密钥变更直接拒绝并可在错误页一键信任新指纹，防中间人',
      '终端新增 Tab 历史补全（本机命令历史 + 片段）与常用片段工具条，点击即注入',
      '终端查找支持区分大小写与正则表达式',
      '新增本地终端：Ctrl+Alt+T 打开本机命令行（片段与历史补全同样可用）',
    ],
    '1.2.10': [
      'FTP 文件列表支持右键菜单：右键文件或文件夹可删除、重命名（文件还可在线编辑、下载，文件夹可直接打开）',
      'FTP 文件列表空白处右键可快速上传文件、新建文件夹、刷新目录',
      '修复在子目录上传文件却跑到根目录的问题：上传现在写入当前浏览的目录（新建文件夹同样修正）',
      'FTP 状态栏提示更新为「双击打开 · 右键重命名/删除」',
    ],
    '1.2.9': [
      '修复设置窗口不跟随深浅主题切换：事件订阅改到初始化最前注册（此前被慢速的字体枚举/网络初始化挡住，中途失败就永远收不到主题广播）；初始化各步骤独立容错，单步失败不再拖垮整页',
      '修复迷你窗口主机列表「名称地址粘成一行」：现在名称与地址上下两行正常堆叠',
      '面板管理窗口未选中面板时右侧不再空白，显示「从左侧选择面板开始管理」提示（与 FTP 窗一致）',
      '思考过程用时不足 0.1 秒时显示「已思考不到 0.1 秒」，不再出现「已思考 0.0 秒」',
    ],
    '1.2.8': [
      '修复「执行完命令/工具后回复中断」：模型响应被掐断、返回空或连接停滞时自动重来一次，界面丢掉半截回复、重新完整输出',
      '修复「长时间仍在处理…」：流停滞 30 秒即判定中断并自动恢复（不再干等到超时）；状态栏会说明当前卡在哪一步（等待模型回复 / 执行工具命令）',
      '命令审批卡片与工具行并存的问题进一步收紧：同一条命令即使审批还没点，也不会再冒出一条同样命令的工具行',
    ],
    '1.2.7': [
      '修复 AI 对话「刷屏」的老毛病：同一条命令不再显示两遍（审批卡片 + 工具行各一份），执行后审批卡片折叠成一行记录（允许/拒绝 · 标签 · 命令 · 执行状态），点开可看用途与完整命令',
      '被拒绝的命令不再多出一条「已取消」工具行',
      '已完成的审批卡片不再压暗到看不清（去掉透明度衰减与过浅文字），浅色/夜间都清晰',
      '终端里的 __WC_AI__ 标记行改为「打完即擦」：AI 命令结束后标记自动从终端抹掉，不再留下让人困惑的标记行',
      '顺手修：连接服务器、云端上传/拉取等工具不再出现重复且永远停在「执行中」的工具行',
    ],
    '1.2.6': [
      '修复长命令被误判为「已完成」：执行 sleep/安装等耗时命令时此前会秒回空结果，AI 于是反复轮询、命令在终端里堆成一串（那些 __WC_AI__ 标记行就是这么来的）——现在会真正等到命令结束或超时',
      '命令超时后会明确告知「仍在终端里继续运行」，并引导改用轻量命令确认进度，不再反复重复同一条重命令',
      '同一会话的命令改为串行注入：上一条没跑完不会再往终端里塞新命令',
      '执行命令可指定等待时长（10-600 秒，默认 60），安装/编译类长命令不再被 30 秒掐断',
      '后台任务加 12 分钟硬性看门狗：任何一步卡死都会干净收尾并给出提示，不会再出现「一直正在处理」或断开后毫无回音',
      '上一条任务失联时不再把新消息永久卡住；失败原因一定会显示在对话里',
    ],
    '1.2.5': [
      '修复思考过程的状态显示：思考结束后固定显示「已思考 X 秒」，不再停在「正在思考…」',
      '修复偶发出现的空灰条：思考块在消息区被压成一条细带的问题（内容一律不参与压缩）',
      '工具与命令行末尾不再显示「无需审批，已直接执行」这类审批提示',
      'AI 新增面板管理工具：列出已保存面板、查询面板概览 / 网站 / 容器 / 数据库',
      'AI 新增 FTP 连接工具：列出已保存 FTP 连接、连接并列目录（只读，用完自动断开）',
      '新增后台保活执行任务：工具或命令执行期间每 10 秒回报进度；执行中重载 AI 窗口也不会丢回复；模型请求遇网络抖动自动重试',
    ],
    '1.2.4': [
      '修复 AI 助手同一段回答重复出现两次的问题',
      '同一轮里内容完全相同的回答会合并成一条；模型在工具调用前后复述同一段总结时不再刷两条气泡',
      '网关把整段内容放在 message 里重发、或按「累积快照」方式分片时，自动识别成增量，气泡内不会出现两遍正文',
      '本轮结束后迟到的流式分片一律丢弃，避免界面在回答完成后再补出一个重复气泡',
      '顺手修：流式被截断时用最终返回的全文补齐同一条气泡，不再重复粘贴',
    ],
    '1.2.3': [
      '修复 AI 助手迷你窗口顶部「清空对话」按钮点击无反应的问题',
      '清空确认改为窗口内的确认弹窗（此前该窗口缺少弹窗骨架，点击后静默失败），支持点击遮罩或按 Esc 取消',
      'AI 正在回复时清空对话不再残留：迟到的回复与工具事件会被丢弃，不会把旧对话写回界面或下次请求上下文',
      '对话为空时点击清空会提示「当前还没有对话记录」，不再毫无反馈',
      '通用确认/输入弹窗改为按需自动注入，任何窗口都能正常弹出',
    ],
    '1.2.2': [
      'AI 助手的执行范围收窄为「仅应用内」：只能通过 SSH 会话操作服务器，不再执行本机命令',
      '优化理解：问「磁盘/内存/服务」这类问题时默认指向服务器，先看已连接会话或已保存主机，不会再误判成本机',
      '新增主动连接：目标服务器没连上时，AI 可直接连接列表里的那台服务器后再执行',
      '新增反问选择：不确定操作哪台服务器时，AI 会弹出选项卡片让你选（也支持自己输入答案）',
    ],
    '1.2.1': [
      'AI 回复改为流式输出：逐字浮现，新吐出的文字带高斯模糊并迅速变清晰',
      '支持显示模型思考过程，思考结束自动折叠成一行，可随时点开回看',
      '点标题栏的模型名即可从服务商 /models 接口拉取可用模型，直接切换',
      'AI 新增云端工具：查看云端状态、云端加密上传、云端拉取同步（写入类仍需审批）',
      'AI 在服务器上执行命令改为写进对应终端执行，主窗口与迷你窗口都能看到命令与输出',
      '优化夜间模式下 AI 窗口若干次要文字过暗的问题',
    ],
    '1.2.0': [
      '新增 AI 助手迷你窗口：主窗口与迷你窗口标题栏点 AI 图标即可打开，固定尺寸不可拉伸，支持窗口置顶',
      'AI 可查询主机与会话、执行命令（本机或指定 SSH 会话），执行前展示命令与用途说明',
      '新增命令审批策略：手动审批 / 助手审批（AI 判断风险，改动类仍需人工）/ 无需审批，可在设置 → AI 切换',
      '设置新增 AI 页：选择提供商（DeepSeek / OpenAI / Moonshot / 智谱 / 通义 / 硅基流动 / 自定义）、模型与 API Key，支持一键测试连接',
      '未配置提供商与模型时 AI 助手不可用，点图标会直接引导到设置页；API Key 单独加密保存在本机',
    ],
    '1.1.3': [
      '修复补丁更新「提示成功但版本没变」：升级包改为带 resources 目录的标准结构，旧结构会自动识别并覆盖到正确位置',
      '补丁应用后会核对 app.asar 是否真的替换、重启后核对版本是否变化，不符即提示改用完整安装包',
      '补丁下载完成后自动重启应用完成更新，不再需要手动点「重启完成更新」',
      '顺带清理历史补丁在安装目录留下的 app.asar 残留文件',
    ],
    '1.1.2': [
      '修复 FTP 连接成功却不显示文件列表：服务器把「150 开始传输」和「226 完成」写在同一个包里时会被误判为失败，随后卡在读取目录',
      'FTP 文件支持双击在线编辑：打开弹窗直接改文本并保存回服务器，Ctrl+S 保存，未保存关闭会二次确认',
      'FTP 连接信息支持云端同步：新增「FTP 连接」备份类别，子窗口顶部「云端同步」可用云端记录一键覆盖本地',
      'FTP 目录读取增加多级回退与超时保护，不再出现无限「正在读取目录…」',
    ],
    '1.1.1': [
      'FTP 子窗口改版：与面板管理同款布局，左侧保存服务器列表，点击即连，不再每次手填地址',
      'FTP 账号密码保存在本地加密保险库（不随云端同步），编辑时留空表示保持原密码',
      '修复 FTP 子窗口不跟随外观设置的问题：浅色 / 深色主题与界面字体即时同步',
    ],
    '1.1.0': [
      '新增端口转发规则持久化：规则挂到主机上保存，可勾选「连接后自动开启」，并随云端同步',
      '新增多会话广播输入：勾选多个已连接标签，一次输入同步发送，执行前二次确认',
      '片段支持变量：{{host}} / {{user}} / {{port}} 自动填充，自定义变量执行前弹窗填写',
      '新增密钥管理页：应用内生成 ed25519、导入私钥、查看指纹、一键加入系统 SSH agent',
      '新增终端分屏：2–4 屏并排、拖拽交换位置，布局随主机保存',
      '新增审计查看器：按时间与主机筛选 audit.log 与命令历史，支持导出 CSV',
      '新增 FTP / FTPS 文件管理子窗口：浏览、上传、下载、重命名、删除',
    ],
    '1.0.33': [
      '新增资源阈值告警：CPU / 内存 / 磁盘超过阈值时提醒，恢复后再提醒一次，冷却时间内不重复打扰',
      '右侧监控面板显示当前阈值，点击可直接进入设置',
      '会话录制支持回放：数据页可回放（0.5x–4x、暂停、拖动进度）、导出、定位与删除，录制同时保存键盘输入',
      '新增全局快捷键：Ctrl+Alt+Space 显示/隐藏迷你窗口，Ctrl+Alt+M 唤起主窗口，可在设置 → 快捷键 重新录制',
      '命令面板升级：已连接会话、快捷片段、最近连接、端口转发与设置直达',
      '终端里按 Ctrl+K 不再发到远端；迷你窗口同样支持 Ctrl+K 轻量面板',
    ],
    '1.0.32': [
      '修复迷你窗口点「设置」打不开设置窗口的问题（主窗口最小化时不再创建为它的子窗口）',
      '修复打开过迷你窗口后，主窗口头像也无法再打开设置的问题',
      '打开设置时直接定位到对应分区：迷你窗口进入外观、头像进入账户，不再先停在默认页',
    ],
    '1.0.31': [
      '修复 1Panel 容器列表在正式版面板上报 OrderBy 校验错误（改用各版本都接受的排序字段）',
      '修复 1Panel 概览「面板接口不存在（HTTP 404）」：正式版实时指标接口为逐段路径，已兼容开发版写法',
      '网站列表排序字段同样改为各版本通用值，避免个别版本报参数错误',
    ],
    '1.0.30': [
      '修复 1Panel 网站列表报参数错误（新版接口要求 orderBy / order）',
      '修复 1Panel 容器列表报参数错误（新版接口要求 state / orderBy / order），并正确显示容器名与镜像',
      '1Panel 网站 / 容器 / 数据库列表按新版分页结构解析，不再显示为空',
      '完善 1Panel 概览：系统与版本、CPU、内存、负载、磁盘分区、实时流量',
    ],
    '1.0.29': [
      '迷你窗口同步终端主题：配色、字体、字号、行高与光标样式跟随设置中的终端配置',
      '在设置里调整终端主题或字体后，已打开的迷你终端会立即刷新',
    ],
    '1.0.28': [
      '测试补丁：用于验证 v1.0.27 修复后的增量更新，重启后版本号应变为 v1.0.28',
      '验证成功后再用「完整安装包」确认全量更新链路',
    ],
    '1.0.27': [
      '彻底修复全量更新：应用完全退出后才启动安装程序，安装完成后自动重新打开',
      '修复增量补丁脚本未能真正执行的问题，并新增安装目录可写检测与更新日志',
      '安装目录无写入权限时会明确提示改用完整安装包，不再静默失败',
    ],
    '1.0.26': [
      '测试补丁：用于验证增量更新链路，安装本补丁后重启，版本号应变为 v1.0.26',
      '若补丁未生效，启动时会提示失败原因并引导使用完整安装包',
    ],
    '1.0.25': [
      '修复补丁更新重启后仍是旧版本的问题：补丁先解压到临时目录再覆盖，多轮重试并校验结果',
      '补丁应用失败不再静默：启动时明确提示失败原因并引导使用完整安装包',
    ],
    '1.0.24': ['主窗口云端同步弹窗同步显示云端空间占用（配额 1 MB），与设置页保持一致'],
    '1.0.23': [
      '修复下载完成后点击「安装并退出」偶发报错的问题：安装程序启动自动重试，并提供打开安装包位置的备用入口',
      '安装启动期间禁止重复点击，避免并发启动多个安装程序',
    ],
    '1.0.22': [
      '新增增量更新：日常补丁下载 zip 并在重启后覆盖应用文件，完成前会提醒可重启生效；大更新仍使用完整安装包',
      '重置客户端不再改动任何本地保存的设置与数据，外观、字体等同样保留',
    ],
    '1.0.21': [
      '修复设置 → 外观页「界面字体」一行排版错乱（文字竖排、下拉撑满）的问题',
      '设置 → 数据页新增「重置客户端」：显示异常时一键修复；重置客户端 ≠ 清除数据',
    ],
    '1.0.20': [
      '设置 → 外观新增「界面字体」：可选择本机已安装字体，应用于全部界面文字（不含终端）',
      '设置 → 终端字体改为下拉选择本机已安装字体',
    ],
    '1.0.19': [
      '新增 2 个下载加速通道，网络不佳时自动切换，下载更稳',
      '云端空间配额升级为 1 MB，占用大小实时可见，超限时自动暂停同步',
      '终端新增 Nord、Dracula、One Dark、Solarized Light 四款主题',
      '关于页新增仓库地址、官网、反馈邮箱与版权信息',
      '修复更新页下载进度停在 99% 的问题，进度展示更直观',
    ],
    '1.0.18': ['面板管理窗口新增「云端同步」：一键拉取云端面板数据并覆盖本地'],
    '1.0.17': [
      '修复面板列表项文字挤占一行、高度不一致的排版问题',
      '移除面板窗口中部的空态引导占位',
      '面板不再只读：支持网站启动/停止/备份/删除/新建，容器启动/停止/重启/删除',
      '概览数据每 2 秒自动刷新，无需手动点击刷新',
      '设置 → 云端同步支持查看云端数据后勾选单条或多条进行删除',
      '云端拉取覆盖时，备份中缺少的类别保留本地数据（含面板）',
    ],
    '1.0.16': [
      '修复面板管理窗口内容整片空白、不显示面板列表与数据的问题',
      '设置 → 云端同步新增「删除云端所选」：按备份范围勾选删除云端数据',
    ],
    '1.0.15': [
      '面板添加表单不再需要填写安全入口路径',
      '修复添加面板后子窗口不显示面板内容的问题：保存后立即选中并连接',
      '设置 → 云端同步新增「云端数据」：可查看云端备份保存的数据，并删除指定类别',
    ],
    '1.0.14': [
      '修复检查更新时右下角提示重复弹出的问题',
      '点击主窗口的迷你窗口按钮时，主窗口自动最小化',
      '新增面板管理子窗口，支持宝塔面板与 1Panel 的连接与管理：系统概览、网站、数据库、容器',
      '面板连接纳入云端同步，备份范围新增「面板」类别',
    ],
    '1.0.13': [
      '迷你窗口点击主机后立即进入终端页并提示正在建立连接，连接成功后就地显示终端',
      '修复迷你窗口偶发进入终端后显示空白、且之后无法再次进入终端的问题',
      '在线更新下载时显示实时进度，下载过程中禁用重复检查',
      '本地已有最新版本安装包时可直接点击「安装并退出」完成更新',
      '更新说明按 Markdown 语法渲染',
    ],
    '1.0.12': ['修复迷你窗口返回主机列表后，再次点击主机无法回到终端的问题'],
    '1.0.11': [
      '迷你窗口内嵌终端，可直接连接主机并输入命令',
      '主窗口已连接的会话会自动显示在迷你窗口中',
      '修复夜间模式下终端配色的反色显示异常',
      '修复日间模式下解锁页显示异常的问题',
      '应用描述与应用名称保持一致',
    ],
    '1.0.10': [
      '更换全新应用图标与全局标识',
      '应用名称统一为「文谶SSH工作台」',
      '迷你窗口可直接连接主机，无需打开主窗口',
      '迷你窗口支持置顶开关，尺寸固定不可拖动缩放',
      '优化提示气泡的对比度，提示文字更清晰',
    ],
    '1.0.9': [
      '新增托盘运行：关闭窗口后连接不中断，可从托盘呼回主窗口',
      '新增迷你窗口：常驻置顶的小面板，搜索并一键连接主机',
      '修复夜间模式下终端文字发暗、看不清的问题',
    ],
    '1.0.8': [
      '修复日间模式下搜索框聚焦后发灰、放大镜图标被遮挡的问题',
      '移除主区域连接引导内容，该位置保持空白',
    ],
    '1.0.7': [
      '新增独立登录页，账号授权统一在登录页完成',
      '账户页只保留切换账号与退出登录',
      '更新包下载完成后不再自动安装，由用户确认后手动安装',
      '移除账户页与云端同步页多余的说明文字',
      '修复登录页空白、不跟随浅色主题的问题',
    ],
    '1.0.6': [
      '修复账户头像显示为黑白的问题',
      '文谶账号与 X-GORB Account 互斥，登录一个会自动退出另一个',
      '登录任一账号均可使用云端加密备份',
      '云端同步支持按主机 / 分组 / 片段 / 隧道分别备份与覆盖',
      '新增自动云备份开关（默认关闭），可自定义备份的数据类别',
      '账户页显示提供商 Logo',
      '移除在线更新弹窗中的「更新仓库设置」与云端同步页多余信息',
    ],
    '1.0.5': [
      'X-GORB 登录改用自定义协议回调 wcssh://oauth/callback',
    ],
    '1.0.4': [
      '新增 X-GORB Account 登录（PKCE + 系统浏览器授权）',
    ],
    '1.0.3': [
      '删除主机时，其连接标签会同步关闭',
      '「关闭连接」直接关闭标签，不再触发自动重连',
      '移除夜间模式界面的渐变底色，改为纯色',
      '更新页展示当前版本的更新日志',
    ],
    '1.0.2': [
      '更新改为在应用内直接下载并安装，无需跳转发行页',
      '全局启用新 Logo，并生成应用与安装包图标',
      '精简设置页与主窗口中多余的模块',
    ],
    '1.0.1': [
      '去除云端加密上传口令，密钥由账号自动派生',
      '修复浅色主题下终端白色文字看不清的问题',
      '统一圆角与毛玻璃，移除可调模糊',
    ],
    '1.0.0': [
      '首个版本：本地加密保险库、SSH 连接与跳板机、资源面板、云端同步',
    ],
  };

  function patchFor(key, value) {
    const parts = key.split('.');
    const patch = {};
    let cur = patch;
    parts.forEach((part, index) => {
      if (index === parts.length - 1) cur[part] = value;
      else {
        cur[part] = {};
        cur = cur[part];
      }
    });
    return patch;
  }

  function getPath(obj, key) {
    return key.split('.').reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : undefined), obj);
  }

  async function saveKey(key, value) {
    try {
      state.settings = await api.settings.set(patchFor(key, value));
      applyTheme();
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  function applyTheme() {
    if (!state.settings) return;
    document.documentElement.dataset.theme = state.settings.theme === 'light' ? 'light' : 'dark';
    applyFontFamily((state.settings.ui && state.settings.ui.fontFamily) || '');
  }

  /** 界面全局字体（终端除外）：写入 --font-ui 变量供所有界面文字使用 */
  function applyFontFamily(font) {
    const root = document.documentElement;
    const clean = String(font || '').replace(/["\\]/g, '').trim();
    if (clean) root.style.setProperty('--font-ui', '"' + clean + '", "Segoe UI", "Microsoft YaHei", sans-serif');
    else root.style.removeProperty('--font-ui');
  }

  /** 填充界面字体 / 终端字体下拉（本机已安装字体，含旧自定义值兜底） */
  async function loadFontOptions() {
    if (!api.fonts || !api.fonts.list) return;
    let fonts = [];
    try {
      fonts = (await api.fonts.list()) || [];
    } catch {}
    const fill = (id, current) => {
      const sel = $(id);
      if (!sel) return;
      const val = current || '';
      let options = '<option value="">跟随系统</option>';
      for (const f of fonts) options += '<option value="' + UI.escapeHtml(f) + '">' + UI.escapeHtml(f) + '</option>';
      if (val && !fonts.includes(val)) options += '<option value="' + UI.escapeHtml(val) + '">' + UI.escapeHtml(val) + '（自定义）</option>';
      sel.innerHTML = options;
      sel.value = val;
    };
    const s = state.settings || {};
    fill('st-ui-font', (s.ui && s.ui.fontFamily) || '');
    fill('st-font-family', (s.terminal && s.terminal.fontFamily) || '');
  }

  // ---------------------------------------------------------------- AI 助手
  let aiCache = null;

  function aiApplyApproval(value) {
    document.querySelectorAll('#st-ai-approval .ai-approval-item').forEach((el) => {
      const on = el.dataset.value === value;
      el.classList.toggle('active', on);
      const radio = el.querySelector('input');
      if (radio) radio.checked = on;
    });
  }

  function aiSyncPresetHint(providerId, keepValues) {
    const preset = ((aiCache && aiCache.presets) || []).find((p) => p.id === providerId) || null;
    const baseHint = $('st-ai-baseurl-hint');
    const modelHint = $('st-ai-model-hint');
    if (baseHint) {
      baseHint.textContent = preset && preset.baseUrl ? '默认：' + preset.baseUrl : '自定义服务需形如 https://your-host/v1';
    }
    if (modelHint) {
      modelHint.textContent =
        preset && preset.models && preset.models.length
          ? '常用：' + preset.models.join(' / ') + '（留空用第一个）'
          : '留空则使用服务商的默认模型';
    }
    if (!keepValues) {
      const modelInput = $('st-ai-model');
      if (modelInput && preset && preset.models && preset.models.length && !modelInput.value.trim()) {
        modelInput.placeholder = preset.models[0];
      }
    }
  }

  async function refreshAi() {
    let cfg = null;
    try {
      cfg = await api.ai.config();
    } catch (err) {
      $('st-ai-result').textContent = '读取 AI 配置失败：' + err.message;
      return;
    }
    aiCache = cfg;
    const sel = $('st-ai-provider');
    if (sel && !sel.options.length) {
      const opts = ['<option value="">请选择提供商</option>'];
      for (const p of cfg.presets || []) opts.push('<option value="' + UI.escapeHtml(p.id) + '">' + UI.escapeHtml(p.label) + '</option>');
      sel.innerHTML = opts.join('');
    }
    if (sel) sel.value = cfg.provider || '';
    $('st-ai-baseurl').value = cfg.baseUrl || '';
    $('st-ai-model').value = cfg.modelInput || '';
    $('st-ai-key').value = '';
    $('st-ai-key-state').textContent = cfg.hasKey ? '已保存（留空表示不修改）' : '尚未保存';
    $('st-ai-key-state').style.color = cfg.hasKey ? 'var(--text-3)' : 'var(--text-4)';
    aiApplyApproval(cfg.approval || 'manual');
    setSwitch($('st-ai-pinned'), cfg.pinned !== false);
    aiSyncPresetHint(cfg.provider, true);
    if (!cfg.ready) {
      $('st-ai-result').textContent = cfg.hasKey
        ? '还差模型或服务地址，填好后点「保存配置」即可启用 AI 助手。'
        : '填写 API Key 并保存后，AI 助手才会启用。';
    }
  }

  async function saveAiConfig(extra) {
    const payload = {
      provider: $('st-ai-provider').value,
      baseUrl: $('st-ai-baseurl').value.trim(),
      model: $('st-ai-model').value.trim(),
      approval: (document.querySelector('#st-ai-approval input:checked') || {}).value || 'manual',
      ...(extra || {}),
    };
    const key = $('st-ai-key').value.trim();
    if (key) payload.apiKey = key;
    const cfg = await api.ai.saveConfig(payload);
    aiCache = cfg;
    $('st-ai-key').value = '';
    $('st-ai-key-state').textContent = cfg.hasKey ? '已保存（留空表示不修改）' : '尚未保存';
    aiCache = cfg;
    return cfg;
  }

  function bindAi() {
    $('st-ai-provider').addEventListener('change', (e) => {
      aiSyncPresetHint(e.target.value, false);
    });

    $('st-ai-save').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const cfg = await saveAiConfig();
        $('st-ai-result').textContent = cfg.ready
          ? '已保存，AI 助手可以使用了。'
          : '已保存，但还不完整：请检查提供商、模型与 API Key。';
        UI.toast(cfg.ready ? 'ok' : 'warn', cfg.ready ? 'AI 配置已保存' : 'AI 配置还不完整');
      } catch (err) {
        $('st-ai-result').textContent = '保存失败：' + err.message;
        UI.toast('error', err.message);
      } finally {
        btn.disabled = false;
      }
    });

    $('st-ai-test').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      $('st-ai-result').textContent = '正在测试连接…';
      try {
        // 先保存，避免测试用的是旧配置
        await saveAiConfig();
        const res = await api.ai.test();
        $('st-ai-result').textContent = '连接正常 · ' + res.model + ' · ' + res.ms + ' ms' + (res.reply ? ' · 回复：' + res.reply : '');
        UI.toast('ok', 'AI 连接正常');
      } catch (err) {
        $('st-ai-result').textContent = '连接失败：' + err.message;
        UI.toast('error', err.message);
      } finally {
        btn.disabled = false;
      }
    });

    $('st-ai-clear-key').addEventListener('click', async () => {
      const ok = await UI.confirmDialog({
        title: '清除 API Key',
        message: '清除后 AI 助手将无法使用，直到重新填写 API Key。',
        okText: '清除',
        danger: true,
      });
      if (!ok) return;
      try {
        await api.ai.saveConfig({ clearKey: true });
        await refreshAi();
        $('st-ai-result').textContent = 'API Key 已清除。';
        UI.toast('ok', '已清除 API Key');
      } catch (err) {
        UI.toast('error', err.message);
      }
    });

    $('st-ai-open').addEventListener('click', async () => {
      try {
        await api.app.openAi();
      } catch (err) {
        UI.toast('warn', err.message);
      }
    });

    document.querySelectorAll('#st-ai-approval .ai-approval-item').forEach((el) => {
      el.addEventListener('click', async () => {
        const value = el.dataset.value;
        aiApplyApproval(value);
        try {
          await saveAiConfig({ approval: value });
          UI.toast('ok', '审批方式已更新');
        } catch (err) {
          UI.toast('error', err.message);
        }
      });
    });

    $('st-ai-pinned').addEventListener('click', async () => {
      const next = !$('st-ai-pinned').classList.contains('on');
      setSwitch($('st-ai-pinned'), next);
      try {
        await api.ai.setTop(next);
      } catch (err) {
        UI.toast('error', err.message);
      }
    });
  }

  function setSwitch(el, on) {
    if (!el) return;
    el.classList.toggle('on', Boolean(on));
  }

  function bindSwitch(id, key) {
    const el = $(id);
    if (!el) return;
    el.addEventListener('click', () => {
      const next = !el.classList.contains('on');
      setSwitch(el, next);
      saveKey(key, next);
    });
  }

  function bindText(id, key, type) {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => {
      let value = el.value;
      if (type === 'number') {
        value = Number(value);
        if (!Number.isFinite(value)) return;
      }
      saveKey(key, value);
    });
  }

  function bindSelect(id, key) {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => saveKey(key, el.value));
  }

  // ---------------------------------------------------------------- 渲染
  function fillSettings(s) {
    state.settings = s;
    applyTheme();

    document.querySelectorAll('#st-theme button').forEach((b) => b.classList.toggle('active', b.dataset.themeVal === (s.theme || 'dark')));

    const term = s.terminal || {};
    $('st-font-size').value = term.fontSize || 13.5;
    $('st-term-theme').value = term.theme || 'auto';
    setSwitch($('st-copy-select'), Boolean(term.copyOnSelect));
    setSwitch($('st-confirm-paste'), term.confirmMultilinePaste !== false);
    setSwitch($('st-history-complete'), term.historyComplete !== false);
    setSwitch($('st-snippet-bar'), term.snippetBar !== false);
    setSwitch($('st-restore-tabs'), ((s.ui || {}).restoreTabs) !== false);

    const ssh = s.ssh || {};
    $('st-ready-timeout').value = ssh.readyTimeout || 20000;
    $('st-keepalive').value = ssh.keepaliveInterval != null ? ssh.keepaliveInterval : 30000;
    $('st-reconnect-attempts').value = ssh.reconnectAttempts != null ? ssh.reconnectAttempts : 3;
    $('st-default-port').value = ssh.defaultPort || 22;
    $('st-default-user').value = ssh.defaultUser || '';
    setSwitch($('st-auto-reconnect'), Boolean(ssh.autoReconnect));
    const sec = s.security || {};
    setSwitch($('st-tofu'), sec.tofu !== false);
    setSwitch($('st-block-dangerous'), sec.blockDangerous !== false);
    if ($('st-dangerous-patterns')) $('st-dangerous-patterns').value = sec.customPatterns || '';

    const alerts = (s.monitor && s.monitor.alerts) || {};
    setSwitch($('st-alert-enabled'), alerts.enabled !== false);
    $('st-alert-cpu').value = alerts.cpu || 90;
    $('st-alert-mem').value = alerts.mem || 90;
    $('st-alert-disk').value = alerts.disk || 85;
    $('st-alert-cooldown').value = alerts.cooldownMin == null ? 5 : alerts.cooldownMin;
    $('st-alert-channel').value = alerts.channel || 'both';

    const shortcuts = s.shortcuts || {};
    $('st-hotkey-mini').textContent = shortcuts.toggleMini || 'Control+Alt+Space';
    $('st-hotkey-main').textContent = shortcuts.showMain || 'Control+Alt+M';

    const update = s.update || {};
    setSwitch($('st-update-auto'), update.autoCheck !== false);
  }

  async function refreshVault() {
    try {
      state.vault = await api.vault.status();
    } catch {
      state.vault = null;
    }
    const v = state.vault;
    if (!v) {
      $('st-vault-key').textContent = '不可用';
      $('st-vault-counts').textContent = '—';
      return;
    }
    $('st-vault-key').textContent = v.insecureKey
      ? '系统凭据不可用，已降级为本地明文密钥文件'
      : 'Windows DPAPI（Electron safeStorage）';
    const counts = v.counts || { hosts: 0, groups: 0, snippets: 0, tunnels: 0, panels: 0, ftpServers: 0 };
    $('st-vault-counts').textContent = `${counts.hosts} 台主机 · ${counts.groups} 个分组 · ${counts.snippets} 条片段 · ${counts.tunnels} 个隧道 · ${counts.panels || 0} 个面板 · ${counts.ftpServers || 0} 个 FTP`;
    $('st-remove-master').classList.toggle('hidden', v.mode !== 'master');
  }

  const SCOPE_KEYS = ['hosts', 'groups', 'snippets', 'tunnels', 'panels', 'ftpServers'];
  const SCOPE_LABEL = { hosts: '主机', groups: '分组', snippets: '片段', tunnels: '隧道', panels: '面板', ftpServers: 'FTP 连接' };

  function normalizeScope(scope) {
    if (!Array.isArray(scope) || !scope.length) return SCOPE_KEYS.slice();
    const picked = SCOPE_KEYS.filter((k) => scope.includes(k));
    return picked.length ? picked : SCOPE_KEYS.slice();
  }

  function readScope() {
    const picked = Array.from(document.querySelectorAll('.scope-item input'))
      .filter((el) => el.checked)
      .map((el) => el.dataset.scope);
    return SCOPE_KEYS.filter((k) => picked.includes(k));
  }

  function scopeText(scope) {
    return normalizeScope(scope).map((k) => SCOPE_LABEL[k]).join(' / ');
  }

  // 账号提供商标识用本地图片（assets/provider-*.png，取自各自站点 favicon）：
  // 不再每次打开设置窗去拉远端站点图标，避免开窗瞬间先白一下再出现
  const PROVIDER_LOGO = {
    wenchen: 'assets/provider-wenchen.png',
    xgorb: 'assets/provider-xgorb.png',
  };
  const PROVIDER_NAME = { wenchen: '文谶账号', xgorb: 'X-GORB Account' };
  // 上次渲染出来的账号状态：窗口一打开先用它填，避免「未登录」闪一下
  const ACCOUNT_CACHE_KEY = 'wenchen.account.cache.v1';

  function readAccountCache() {
    try {
      const raw = JSON.parse(localStorage.getItem(ACCOUNT_CACHE_KEY) || 'null');
      return raw && typeof raw === 'object' ? raw : null;
    } catch {
      return null;
    }
  }

  function writeAccountCache(info) {
    try {
      localStorage.setItem(ACCOUNT_CACHE_KEY, JSON.stringify(info));
    } catch {}
  }

  function paintAccount(info) {
    const provider = (info && info.provider) || '';
    const loggedIn = Boolean(provider);
    $('st-avatar-logo').src = PROVIDER_LOGO[provider] || PROVIDER_LOGO.wenchen;
    $('st-user-name').textContent = loggedIn ? info.name || info.email || '已登录' : '未登录';
    $('st-user-email').textContent = loggedIn
      ? PROVIDER_NAME[provider] + (info.email && info.email !== info.name ? ' · ' + info.email : '')
      : '登录任一账号后可启用云端加密备份';
    $('st-login').classList.toggle('hidden', loggedIn);
    $('st-switch').classList.toggle('hidden', !loggedIn);
    $('st-logout').classList.toggle('hidden', !loggedIn);
  }

  async function refreshAccount() {
    try {
      state.oauth = await api.oauth.me();
    } catch {
      state.oauth = { loggedIn: false, user: null, avatar: '' };
    }
    try {
      state.xgorb = await api.xgorb.me();
    } catch {
      state.xgorb = { loggedIn: false, user: null, avatar: '' };
    }
    const provider = state.oauth.loggedIn ? 'wenchen' : state.xgorb.loggedIn ? 'xgorb' : '';
    const account = provider === 'xgorb' ? state.xgorb : state.oauth;
    const user = (account && account.user) || {};
    const info = {
      provider,
      name: user.name || user.email || '',
      email: user.email || '',
    };
    paintAccount(info);
    writeAccountCache(info);
  }

  async function openLoginPage() {
    try {
      await api.app.openLogin();
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function doLogout() {
    const provider = state.oauth && state.oauth.loggedIn ? 'wenchen' : state.xgorb && state.xgorb.loggedIn ? 'xgorb' : '';
    if (!provider) return;
    const label = PROVIDER_NAME[provider];
    const ok = await UI.confirmDialog({
      title: '退出' + label,
      message: '退出后云端同步不可用，本地保险库数据不受影响。',
      okText: '退出',
      danger: true,
    });
    if (!ok) return;
    try {
      if (provider === 'xgorb') await api.xgorb.logout();
      else await api.oauth.logout();
      await refreshAccount();
      await refreshCloud();
      UI.toast('ok', '已退出' + label);
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  async function refreshCloud() {
    try {
      state.cloud = await api.cloud.status();
    } catch {
      state.cloud = null;
    }
    const c = state.cloud;
    const loggedIn = Boolean(c && c.loggedIn);
    const scope = normalizeScope(c && c.autoSyncScope);
    document.querySelectorAll('.scope-item input').forEach((el) => {
      el.checked = scope.includes(el.dataset.scope);
    });
    setSwitch($('st-cloud-auto'), Boolean(c && c.autoSync));

    let text = '未登录账号，请先在「账户」页登录文谶账号或 X-GORB Account';
    if (loggedIn) {
      text = '已登录 ' + (c.providerLabel || '账号') + ' · 云端版本 v' + (c.version || 0);
      if (c.lastSyncAt) text += ' · 上次同步 ' + UI.timeAgo(c.lastSyncAt);
      text += ' · 范围：' + scopeText(scope);
    }
    $('st-cloud-state').textContent = text;
    await updateCloudQuota();
  }

  function formatBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return Math.round(v / 1024) + ' KB';
    return (v / 1024 / 1024).toFixed(2) + ' MB';
  }

  /** 云端空间配额占用（配额 1 MB） */
  async function updateCloudQuota() {
    const el = $('st-cloud-quota');
    if (!el) return;
    if (!state.cloud || !state.cloud.loggedIn) {
      el.textContent = '云端占用 —（登录后显示 · 配额 1 MB）';
      el.classList.remove('full');
      return;
    }
    try {
      const q = await api.cloud.quota();
      const full = q.used >= q.quota;
      const near = !full && q.used >= q.quota * 0.9;
      el.textContent =
        '云端占用 ' + formatBytes(q.used) + ' / ' + formatBytes(q.quota) +
        (full ? ' · 配额已满，云端同步已停止' : near ? ' · 接近配额上限' : '');
      el.classList.toggle('full', full || near);
    } catch (err) {
      el.textContent = '云端占用读取失败：' + err.message;
      el.classList.remove('full');
    }
  }

  async function refreshInfo() {
    try {
      state.info = await api.app.info();
    } catch {
      return;
    }
    const i = state.info;
    $('st-version').textContent = 'v' + i.version;
    $('st-app-version').textContent = 'v' + i.version;
    $('st-current-version').textContent = 'v' + i.version;
    renderChangelog(i.version);
    $('st-platform').textContent = (i.platform || '') + ' · ' + (i.arch || '');
    $('st-userdata').textContent = i.userData || '—';
    $('st-about-userdata').textContent = i.userData || '—';
    if (i.name) $('st-app-name').textContent = i.name;
  }

  function renderChangelog(version) {
    const box = $('st-changelog');
    if (!box) return;
    const notes = CHANGELOG[version];
    if (!notes || !notes.length) {
      box.innerHTML = '<li>暂无该版本的更新日志。</li>';
      return;
    }
    box.innerHTML = notes.map((item) => '<li>' + UI.escapeHtml(item) + '</li>').join('');
  }

  // ---------------------------------------------------------------- 导航
  function goto(section) {
    const btn = document.querySelector('#settings-nav .nav-item[data-section="' + section + '"]');
    if (!btn) return;
    btn.click();
  }

  function bindNav() {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.settings-section').forEach((s) => s.classList.toggle('active', s.dataset.section === btn.dataset.section));
        $('settings-main').scrollTop = 0;
        if (btn.dataset.section === 'cloud') {
          refreshCloud();
          refreshAccount();
        }
        if (btn.dataset.section === 'security') refreshVault();
        if (btn.dataset.section === 'ai') refreshAi();
        if (btn.dataset.section === 'keys') refreshKeys();
        if (btn.dataset.section === 'data') refreshRecords();
      });
    });
  }

  // ---------------------------------------------------------------- 账户
  function bindAccount() {
    $('st-login').addEventListener('click', openLoginPage);
    $('st-switch').addEventListener('click', openLoginPage);
    $('st-logout').addEventListener('click', doLogout);
  }

  // ---------------------------------------------------------------- 外观与终端
  function bindAppearance() {
    document.querySelectorAll('#st-theme button').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#st-theme button').forEach((b) => b.classList.toggle('active', b === btn));
        saveKey('theme', btn.dataset.themeVal);
      });
    });
  }

  function bindTerminal() {
    bindText('st-font-size', 'terminal.fontSize', 'number');
    bindSelect('st-font-family', 'terminal.fontFamily');
    bindSelect('st-term-theme', 'terminal.theme');
    bindSwitch('st-copy-select', 'terminal.copyOnSelect');
    bindSwitch('st-history-complete', 'terminal.historyComplete');
    bindSwitch('st-snippet-bar', 'terminal.snippetBar');
    bindSwitch('st-restore-tabs', 'ui.restoreTabs');
    bindSwitch('st-confirm-paste', 'terminal.confirmMultilinePaste');
  }

  function bindConnection() {
    bindText('st-ready-timeout', 'ssh.readyTimeout', 'number');
    bindText('st-keepalive', 'ssh.keepaliveInterval', 'number');
    bindText('st-reconnect-attempts', 'ssh.reconnectAttempts', 'number');
    bindText('st-default-port', 'ssh.defaultPort', 'number');
    bindText('st-default-user', 'ssh.defaultUser');
    bindSwitch('st-auto-reconnect', 'ssh.autoReconnect');
    bindSwitch('st-tofu', 'security.tofu');
    bindSwitch('st-block-dangerous', 'security.blockDangerous');
    const patterns = $('st-dangerous-patterns');
    if (patterns) {
      patterns.addEventListener('change', () => {
        api.settings.set({ security: { customPatterns: patterns.value } }).catch(() => {});
      });
    }

    bindSwitch('st-alert-enabled', 'monitor.alerts.enabled');
    bindText('st-alert-cpu', 'monitor.alerts.cpu', 'number');
    bindText('st-alert-mem', 'monitor.alerts.mem', 'number');
    bindText('st-alert-disk', 'monitor.alerts.disk', 'number');
    bindText('st-alert-cooldown', 'monitor.alerts.cooldownMin', 'number');
    bindSelect('st-alert-channel', 'monitor.alerts.channel');
  }

  // ---------------------------------------------------------------- 安全
  function bindSecurity() {
    $('st-set-master').addEventListener('click', async () => {
      if (state.vault && state.vault.locked) {
        UI.toast('warn', '请先在主窗口解锁保险库');
        return;
      }
      const password = await UI.promptDialog({
        title: state.vault && state.vault.mode === 'master' ? '修改主密码' : '设置主密码',
        message: '启用后启动应用需要输入主密码解密本地凭据。请妥善保管，遗失无法恢复。',
        label: '主密码（至少 6 位）',
        password: true,
        validate: (v) => (String(v).length >= 6 ? '' : '至少 6 位'),
      });
      if (!password) return;
      const again = await UI.promptDialog({
        title: '确认主密码',
        label: '再次输入',
        password: true,
        validate: (v) => (v === password ? '' : '两次输入不一致'),
      });
      if (again === null) return;
      try {
        state.vault = await api.vault.setMasterPassword(password);
        await refreshVault();
        UI.toast('ok', '主密码已更新');
      } catch (err) {
        UI.toast('error', err.message);
      }
    });

    $('st-remove-master').addEventListener('click', async () => {
      const ok = await UI.confirmDialog({
        title: '移除主密码',
        message: '移除后应用启动时将直接使用系统凭据解密保险库。',
        okText: '移除',
        danger: true,
      });
      if (!ok) return;
      try {
        state.vault = await api.vault.removeMasterPassword();
        await refreshVault();
        UI.toast('ok', '主密码已移除');
      } catch (err) {
        UI.toast('error', err.message);
      }
    });

    $('st-lock').addEventListener('click', async () => {
      if (!state.vault || state.vault.mode !== 'master') {
        UI.toast('warn', '未启用主密码，无需锁定');
        return;
      }
      try {
        state.vault = await api.vault.lock();
        await refreshVault();
        UI.toast('ok', '保险库已锁定');
      } catch (err) {
        UI.toast('error', err.message);
      }
    });
  }

  // ---------------------------------------------------------------- 云端
  function bindCloud() {
    bindSwitch('st-cloud-auto', 'cloud.autoSync');

    document.querySelectorAll('.scope-item input').forEach((el) => {
      el.addEventListener('change', () => {
        let scope = readScope();
        if (!scope.length) {
          el.checked = true;
          scope = readScope();
          UI.toast('warn', '至少保留一个备份类别');
          return;
        }
        saveKey('cloud.autoSyncScope', scope);
      });
    });

    $('st-cloud-push').addEventListener('click', async () => {
      if (!state.cloud || !state.cloud.loggedIn) {
        UI.toast('warn', '请先在「账户」页登录账号');
        return;
      }
      const scope = readScope();
      if (!scope.length) {
        UI.toast('warn', '请至少选择一个备份类别');
        return;
      }
      const btn = $('st-cloud-push');
      btn.disabled = true;
      try {
        const result = await api.cloud.push(scope);
        await refreshCloud();
        UI.toast('ok', '已加密上传（' + scopeText(scope) + ' · v' + ((result && result.version) || 1) + '）');
      } catch (err) {
        UI.toast('error', err.message);
      } finally {
        btn.disabled = false;
      }
    });

    $('st-cloud-pull-merge').addEventListener('click', () => cloudPull('merge'));
    $('st-cloud-pull-replace').addEventListener('click', () => cloudPull('replace'));

    // 「删除云端所选」作用于下方云端数据区勾选的单条/多条数据
    $('st-cloud-inspect').addEventListener('click', inspectCloudData);
    $('st-cloud-remove').addEventListener('click', removeCheckedCloudItems);
    $('st-cloud-clear').addEventListener('click', () => removeCloudScope(SCOPE_KEYS.slice(), true));
    // 类别全选：同步勾选/取消该类别全部条目
    $('st-cloud-data').addEventListener('change', (e) => {
      const all = e.target.closest('.scd-all');
      if (!all) return;
      const cat = all.closest('.scd-cat');
      if (cat) cat.querySelectorAll('.scd-item').forEach((cb) => { cb.checked = all.checked; });
    });
  }

  function ensureCloudLogin() {
    if (!state.cloud || !state.cloud.loggedIn) {
      UI.toast('warn', '请先在「账户」页登录账号');
      return false;
    }
    return true;
  }

  /** 查看云端备份保存的数据（脱敏摘要，带勾选框供逐条删除） */
  async function inspectCloudData() {
    if (!ensureCloudLogin()) return;
    const btn = $('st-cloud-inspect');
    const box = $('st-cloud-data');
    btn.disabled = true;
    $('st-cloud-data-sub').textContent = '正在读取云端数据…';
    try {
      const data = await api.cloud.inspect();
      box.classList.remove('hidden');
      $('st-cloud-clear-row').classList.toggle('hidden', Boolean(data.empty));
      if (data.empty) {
        box.innerHTML = '<div class="scd-empty">云端暂无备份数据。先在上方「加密上传所选」后再来查看。</div>';
        $('st-cloud-data-sub').textContent = '云端暂无备份数据';
        return;
      }
      const savedAt = data.savedAt ? new Date(data.savedAt).toLocaleString('zh-CN', { hour12: false }) : '—';
      let html = '<div class="scd-meta">云端版本 v' + (data.version || 0) + ' · 保存于 ' + UI.escapeHtml(savedAt) + '</div>';
      for (const cat of data.categories || []) {
        const label = SCOPE_LABEL[cat.key] || cat.key;
        html +=
          '<div class="scd-cat">' +
          '<div class="scd-cat-head"><span class="scd-cat-name">' +
          (cat.count > 0
            ? '<label class="scd-all-box"><input type="checkbox" class="scd-all" /> 全选</label>'
            : '') +
          UI.escapeHtml(label) + ' · ' + cat.count + ' 条</span></div>';
        if (cat.count > 0) {
          html +=
            '<ul class="scd-items">' +
            cat.items
              .map(
                (it) =>
                  '<li><input type="checkbox" class="scd-item" data-key="' + UI.escapeHtml(cat.key) +
                  '" data-id="' + UI.escapeHtml(String(it.id == null ? '' : it.id)) + '" />' +
                  '<span class="scd-item-name">' + UI.escapeHtml(it.name || '（未命名）') + '</span>' +
                  (it.detail ? '<em>' + UI.escapeHtml(it.detail) + '</em>' : '') +
                  '</li>'
              )
              .join('') +
            '</ul>' +
            (cat.count > cat.items.length ? '<div class="scd-more">仅显示前 ' + cat.items.length + ' 条，删除仅对可见条目生效</div>' : '');
        }
        html += '</div>';
      }
      box.innerHTML = html;
      $('st-cloud-data-sub').textContent =
        '云端版本 v' + (data.version || 0) + ' · 共 ' + (data.categories || []).reduce((n, c) => n + c.count, 0) + ' 条数据，勾选后可删除';
    } catch (err) {
      $('st-cloud-data-sub').textContent = '读取失败：' + err.message;
      UI.toast('error', err.message);
    } finally {
      btn.disabled = false;
    }
  }

  /** 删除云端数据区中勾选的单条/多条数据 */
  async function removeCheckedCloudItems() {
    if (!ensureCloudLogin()) return;
    const map = {};
    let total = 0;
    document.querySelectorAll('#st-cloud-data .scd-item:checked').forEach((cb) => {
      const key = cb.dataset.key;
      if (!key || !cb.dataset.id) return;
      (map[key] = map[key] || []).push(cb.dataset.id);
      total += 1;
    });
    if (!total) {
      UI.toast('warn', '请先勾选要删除的数据');
      return;
    }
    const ok = await UI.confirmDialog({
      title: '删除云端所选',
      message: '将从云端备份中删除勾选的 ' + total + ' 条数据。本地数据不受影响，此操作不可撤销。',
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      const result = await api.cloud.removeItems(map);
      UI.toast('ok', '已从云端删除 ' + ((result && result.count) || total) + ' 条数据');
      await refreshCloud();
      await inspectCloudData();
    } catch (err) {
      UI.toast('error', err.message);
      if (err && err.conflict) inspectCloudData();
    }
  }

  /** 删除云端备份中的所选类别（clearAll 为清空全部） */
  async function removeCloudScope(scope, clearAll) {
    if (!ensureCloudLogin()) return;
    const label = clearAll ? '全部类别' : scopeText(scope);
    const ok = await UI.confirmDialog({
      title: clearAll ? '清空云端数据' : '删除云端数据',
      message: clearAll
        ? '将删除云端备份中的全部数据（' + scopeText(SCOPE_KEYS.slice()) + '）。本地数据不受影响，此操作不可撤销。'
        : '将从云端备份中删除「' + label + '」类别。本地数据不受影响，此操作不可撤销。',
      okText: clearAll ? '清空' : '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      const result = await api.cloud.removeScope(scope);
      UI.toast('ok', '已从云端删除 ' + (result && result.count ? result.count + ' 条数据' : '所选数据'));
      await refreshCloud();
      await inspectCloudData();
    } catch (err) {
      UI.toast('error', err.message);
      if (err && err.conflict) inspectCloudData();
    }
  }

  async function cloudPull(mode) {
    if (!state.cloud || !state.cloud.loggedIn) {
      UI.toast('warn', '请先在「账户」页登录账号');
      return;
    }
    const scope = readScope();
    if (!scope.length) {
      UI.toast('warn', '请至少选择一个备份类别');
      return;
    }
    const ok = await UI.confirmDialog({
      title: mode === 'replace' ? '覆盖本地所选' : '拉取并合并所选',
      message:
        mode === 'replace'
          ? '云端备份将覆盖本地所选类别（' + scopeText(scope) + '），其他类别保持不变。此操作不可撤销。'
          : '将云端所选类别（' + scopeText(scope) + '）按 ID 合并到本地，较新的修改优先。',
      okText: mode === 'replace' ? '覆盖' : '合并',
      danger: mode === 'replace',
    });
    if (!ok) return;
    try {
      await api.cloud.pull(mode, scope);
      await refreshCloud();
      await refreshVault();
      UI.toast('ok', '已从云端拉取所选数据');
    } catch (err) {
      UI.toast('error', err.message);
    }
  }

  // ---------------------------------------------------------------- 更新
  function bindUpdate() {
    bindSwitch('st-update-auto', 'update.autoCheck');

    $('st-check-update').addEventListener('click', async () => {
      const box = $('st-update-result');
      box.textContent = '正在检查 GitHub Releases…';
      try {
        const result = await api.update.check();
        state.lastUpdate = result;
        if (result.status === 'available' && (result.asset || result.patchAsset)) {
          const hasPatch = Boolean(result.patchAsset);
          const bits = ['发现新版本 <b>v' + UI.escapeHtml(result.latest) + '</b>（当前 v' + UI.escapeHtml(result.current) + '）'];
          if (result.asset) bits.push('安装包 ' + Math.round((result.asset.size || 0) / 1024 / 1024) + ' MB');
          if (hasPatch) bits.push('补丁 ' + Math.round((result.patchAsset.size || 0) / 1024 / 1024) + ' MB');
          const links = [];
          if (hasPatch) links.push('<a href="#" id="st-download-patch">下载补丁更新</a>');
          if (result.asset) links.push('<a href="#" id="st-download-update">' + (hasPatch ? '完整安装包' : '下载更新') + '</a>');
          box.innerHTML = bits.join('，') + '。 ' + links.join(' · ');
          if (hasPatch) {
            $('st-download-patch').addEventListener('click', (e) => {
              e.preventDefault();
              runUpdatePatch(result);
            });
          }
          if (result.asset) {
            $('st-download-update').addEventListener('click', (e) => {
              e.preventDefault();
              runUpdateInstall(result);
            });
          }
        } else if (result.status === 'available') {
          box.textContent = '发现新版本 v' + result.latest + '，但发行版没有可用的安装包。';
        } else if (result.status === 'latest') {
          box.textContent = '已是最新版本（v' + result.current + '）。';
        } else if (result.status === 'unconfigured') {
          box.textContent = '尚未配置 GitHub 仓库。';
        } else {
          box.textContent = result.message || '检查失败';
        }
      } catch (err) {
        box.textContent = '检查失败：' + err.message;
      }
    });
  }

  /** 增量更新：下载 zip 补丁，下载完成即自动重启完成覆盖（无需手动确认） */
  async function runUpdatePatch(result) {
    const box = $('st-update-result');
    if (!result || !result.patchAsset) return;
    try {
      box.textContent = '正在下载补丁… 0%';
      showUpdateProgress(0, true);
      const downloaded = await api.update.downloadPatch(result.patchAsset, result.latest);
      showUpdateProgress(100, true);
      if (downloaded && downloaded.scheduled) {
        box.textContent = '补丁已下载完成，正在重启应用完成更新…';
        UI.toast('ok', '补丁已下载完成，正在重启应用完成更新');
      } else if (downloaded && downloaded.dev) {
        box.textContent = '开发模式不支持补丁更新，请改用完整安装包。';
      } else {
        box.textContent = '补丁已下载，但未能自动应用，请改用完整安装包。';
      }
    } catch (err) {
      showUpdateProgress(0, false);
      box.textContent = '补丁下载失败：' + err.message;
    }
  }

  async function runUpdateInstall(result) {
    const box = $('st-update-result');
    try {
      box.textContent = '正在下载安装包… 0%';
      showUpdateProgress(0, true);
      const downloaded = await api.update.download(result.asset);
      showUpdateProgress(100, true);
      box.innerHTML =
        '安装包已下载到 ' + UI.escapeHtml(downloaded.path) + '。' +
        ' <a href="#" id="st-download-update">安装并退出</a> 或稍后手动运行该文件。';
      $('st-download-update').addEventListener('click', async (e) => {
        e.preventDefault();
        const ok = await UI.confirmDialog({
          title: '安装更新',
          message: '将退出应用并运行已下载的安装包，是否继续？',
          okText: '安装并退出',
        });
        if (!ok) return;
        try {
          await api.update.install(downloaded.path);
        } catch (err) {
          UI.toast('error', err.message);
        }
      });
      UI.toast('ok', '更新已下载完成，点击「安装并退出」即可完成安装');
    } catch (err) {
      showUpdateProgress(0, false);
      box.textContent = '下载失败：' + err.message;
    }
  }

  /** 设置页更新下载进度（done 事件置 100%，避免停在 99%） */
  function showUpdateProgress(percent, visible) {
    const prog = $('st-update-progress');
    if (!prog) return;
    prog.classList.toggle('hidden', !visible);
    if (!visible) return;
    const p = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    const fill = $('st-update-progress-fill');
    if (fill) fill.style.width = p + '%';
    const text = $('st-update-progress-text');
    if (text) text.textContent = p + '%';
  }

  // ---------------------------------------------------------------- 数据
  function bindData() {
    $('st-import-ssh').addEventListener('click', async () => {
      try {
        const result = await api.data.importSshConfig();
        if (result && result.canceled) return;
        UI.toast('ok', '已导入 ' + ((result && result.imported) || 0) + ' 台主机');
        await refreshVault();
      } catch (err) {
        UI.toast('error', err.message);
      }
    });

    $('st-export').addEventListener('click', async () => {
      const password = await UI.promptDialog({
        title: '导出加密备份',
        message: '备份文件将使用该口令加密。请妥善保存，遗失无法解密。',
        label: '备份口令（至少 8 位）',
        password: true,
        validate: (v) => (String(v).length >= 8 ? '' : '至少 8 位'),
      });
      if (!password) return;
      try {
        const result = await api.data.exportVault(password);
        if (result && result.canceled) return;
        UI.toast('ok', '备份已导出');
        if (result && result.path) api.app.showItemInFolder(result.path).catch(() => {});
      } catch (err) {
        UI.toast('error', err.message);
      }
    });

    $('st-import').addEventListener('click', async () => {
      const password = await UI.promptDialog({
        title: '导入加密备份',
        message: '选择 .wssh 备份文件并输入导出时设置的口令。',
        label: '备份口令',
        password: true,
        validate: (v) => (String(v).length ? '' : '请输入口令'),
      });
      if (!password) return;
      try {
        const result = await api.data.importVault(password);
        if (result && result.canceled) return;
        UI.toast('ok', '已导入 ' + ((result && result.hosts) || 0) + ' 台主机');
        await refreshVault();
      } catch (err) {
        UI.toast('error', err.message);
      }
    });

    $('st-open-data').addEventListener('click', () => {
      if (state.info && state.info.userData) {
        api.app.showItemInFolder(state.info.userData).catch((err) => UI.toast('error', err.message));
      }
    });

    $('st-reset-client').addEventListener('click', async () => {
      const ok = await UI.confirmDialog({
        title: '重置客户端',
        message:
          '将重新加载界面并清理运行缓存，用于修复显示异常。重置客户端不会影响本地保存的数据：外观、字体、主机、凭据、片段、隧道、面板等全部保留。确定继续？',
        okText: '重置客户端',
      });
      if (!ok) return;
      try {
        await api.app.resetClient();
        UI.toast('ok', '已重置客户端，正在重新加载界面…');
        setTimeout(() => location.reload(), 800);
      } catch (err) {
        UI.toast('error', err.message);
      }
    });
  }

  // ---------------------------------------------------------------- SSH 密钥
  async function refreshKeys() {
    const box = $('st-keys');
    if (!box) return;
    box.innerHTML = '<div class="record-empty">加载中…</div>';
    let keys = [];
    try {
      keys = await api.keys.list();
    } catch (err) {
      box.innerHTML = '<div class="record-empty">' + UI.escapeHtml(err.message || '读取失败') + '</div>';
      return;
    }
    if (!keys.length) {
      box.innerHTML = '<div class="record-empty">还没有密钥。可在上方生成 ed25519 密钥或导入已有私钥。</div>';
      return;
    }
    box.innerHTML =
      '<table class="record-table"><thead><tr><th>名称</th><th>类型</th><th>指纹</th><th>操作</th></tr></thead><tbody>' +
      keys
        .map(
          (key) =>
            '<tr><td title="' + UI.escapeHtml(key.name) + '">' + UI.escapeHtml(key.name) +
            (key.agent ? '<span class="record-badge" style="background:rgba(120,200,160,.16);color:#7ad6a4">agent</span>' : '') +
            '</td><td>' + UI.escapeHtml(key.type || '') + '</td>' +
            '<td class="mono" title="' + UI.escapeHtml(key.fingerprint) + '">' + UI.escapeHtml(String(key.fingerprint || '').slice(0, 26)) + '…</td>' +
            '<td><span class="record-ops">' +
            '<button class="btn sm ghost" data-key-copy="' + UI.escapeHtml(key.id) + '">复制公钥</button>' +
            '<button class="btn sm ghost" data-key-agent="' + UI.escapeHtml(key.id) + '">加入 agent</button>' +
            '<button class="btn sm danger" data-key-del="' + UI.escapeHtml(key.id) + '">删除</button>' +
            '</span></td></tr>'
        )
        .join('') +
      '</tbody></table>';
    box.dataset.keys = JSON.stringify(keys);
  }

  function bindKeys() {
    const generate = $('st-key-generate');
    if (generate) {
      generate.addEventListener('click', async () => {
        const name = ($('st-key-name').value || '').trim();
        generate.disabled = true;
        try {
          await api.keys.generate({ name, type: 'ed25519' });
          $('st-key-name').value = '';
          UI.toast('ok', '已生成 ed25519 密钥');
          refreshKeys();
        } catch (err) {
          UI.toast('error', err.message);
        } finally {
          generate.disabled = false;
        }
      });
    }
    const importBtn = $('st-key-import');
    if (importBtn) {
      importBtn.addEventListener('click', async () => {
        try {
          const result = await api.keys.import();
          if (result && result.canceled) return;
          UI.toast('ok', '私钥已导入');
          refreshKeys();
        } catch (err) {
          UI.toast('error', err.message);
        }
      });
    }
    const box = $('st-keys');
    if (box) {
      box.addEventListener('click', async (e) => {
        const keys = JSON.parse(box.dataset.keys || '[]');
        const copy = e.target.closest('[data-key-copy]');
        if (copy) {
          const key = keys.find((k) => k.id === copy.dataset.keyCopy);
          if (key) UI.copyText(key.publicKey);
          return;
        }
        const agent = e.target.closest('[data-key-agent]');
        if (agent) {
          agent.disabled = true;
          try {
            const res = await api.keys.addToAgent(agent.dataset.keyAgent);
            UI.toast('ok', (res && res.message) || '已加入系统 agent');
            refreshKeys();
          } catch (err) {
            UI.toast('error', err.message);
          } finally {
            agent.disabled = false;
          }
          return;
        }
        const del = e.target.closest('[data-key-del]');
        if (del) {
          const ok = await UI.confirmDialog({
            title: '删除密钥',
            message: '删除后无法恢复，已添加到系统 agent 的密钥不受影响。确定删除吗？',
            okText: '删除',
            danger: true,
          });
          if (!ok) return;
          try {
            await api.keys.remove(del.dataset.keyDel);
            UI.toast('ok', '已删除密钥');
            refreshKeys();
          } catch (err) {
            UI.toast('error', err.message);
          }
        }
      });
    }
  }

  // ---------------------------------------------------------------- 审计日志
  function auditFilters() {
    return {
      from: ($('st-audit-from') || {}).value || '',
      to: ($('st-audit-to') || {}).value || '',
      host: (($('st-audit-host') || {}).value || '').trim(),
      includeCommands: $('st-audit-commands') ? $('st-audit-commands').checked : true,
      limit: 500,
    };
  }

  function renderAudit(result) {
    const box = $('st-audit');
    if (!box) return;
    const rows = (result && result.rows) || [];
    if (!rows.length) {
      box.innerHTML = '<div class="record-empty">没有匹配的记录</div>';
      return;
    }
    box.innerHTML =
      '<div class="card-sub" style="margin:8px 0">共 ' + (result.total || rows.length) + ' 条，显示最近 ' + rows.length + ' 条</div>' +
      '<table class="record-table"><thead><tr><th>时间</th><th>类型</th><th>主机</th><th>详情</th></tr></thead><tbody>' +
      rows
        .map(
          (row) =>
            '<tr><td>' + UI.escapeHtml(formatDateTime(new Date(row.ts).getTime())) + '</td>' +
            '<td>' + UI.escapeHtml(row.kind === 'command' ? '命令' : row.action || '事件') + '</td>' +
            '<td title="' + UI.escapeHtml(row.host) + '">' + UI.escapeHtml(row.name || row.host || '—') + '</td>' +
            '<td class="mono" title="' + UI.escapeHtml(row.detail) + '">' + UI.escapeHtml(String(row.detail || '').slice(0, 120)) + '</td></tr>'
        )
        .join('') +
      '</tbody></table>';
  }

  async function queryAudit() {
    const box = $('st-audit');
    if (!box) return;
    box.innerHTML = '<div class="record-empty">查询中…</div>';
    try {
      renderAudit(await api.audit.list(auditFilters()));
    } catch (err) {
      box.innerHTML = '<div class="record-empty">' + UI.escapeHtml(err.message || '查询失败') + '</div>';
    }
  }

  function bindAudit() {
    const query = $('st-audit-query');
    if (query) query.addEventListener('click', queryAudit);
    const exportBtn = $('st-audit-export');
    if (exportBtn) {
      exportBtn.addEventListener('click', async () => {
        try {
          const result = await api.audit.exportCsv(auditFilters());
          if (result && result.canceled) return;
          UI.toast('ok', '已导出 ' + (result.count || 0) + ' 条记录');
        } catch (err) {
          UI.toast('error', err.message);
        }
      });
    }
  }

  // ---------------------------------------------------------------- 全局快捷键
  /** 把键盘事件转成 Electron accelerator（至少需要一个修饰键） */
  function acceleratorFromEvent(e) {
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return '';
    const parts = [];
    if (e.ctrlKey) parts.push('Control');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Super');
    if (!parts.length) return '';
    let name = e.key;
    if (/^F\d{1,2}$/.test(name)) name = name;
    else if (name === ' ') name = 'Space';
    else if (name.length === 1) name = name.toUpperCase();
    return parts.join('+') + '+' + name;
  }

  function bindHotkeyRecorder() {
    document.querySelectorAll('.shortcut-key').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.classList.contains('recording')) return;
        const original = btn.textContent;
        btn.classList.add('recording');
        btn.textContent = '按下组合键…';
        const finish = () => {
          btn.classList.remove('recording');
          btn.textContent = (state.settings && getPath(state.settings, btn.dataset.key)) || original;
          window.removeEventListener('keydown', onKey, true);
        };
        const onKey = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (e.key === 'Escape') {
            finish();
            return;
          }
          const accel = acceleratorFromEvent(e);
          if (!accel) return;
          window.removeEventListener('keydown', onKey, true);
          btn.classList.remove('recording');
          btn.textContent = accel;
          saveKey(btn.dataset.key, accel);
          UI.toast('ok', '已更新快捷键：' + accel);
        };
        window.addEventListener('keydown', onKey, true);
      });
    });
  }

  // ---------------------------------------------------------------- 会话录制
  function formatDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
  }

  function formatBytes(bytes) {
    const size = Number(bytes) || 0;
    if (size >= 1024 * 1024) return (size / 1024 / 1024).toFixed(1) + ' MB';
    if (size >= 1024) return (size / 1024).toFixed(1) + ' KB';
    return size + ' B';
  }

  function formatDateTime(ms) {
    const date = new Date(Number(ms) || Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    return (
      date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' +
      pad(date.getHours()) + ':' + pad(date.getMinutes())
    );
  }

  async function refreshRecords() {
    const box = $('st-records');
    if (!box) return;
    box.innerHTML = '<div class="record-empty">加载中…</div>';
    let items = [];
    try {
      items = await api.records.list();
    } catch (err) {
      box.innerHTML = '<div class="record-empty">' + UI.escapeHtml(err.message || '读取失败') + '</div>';
      return;
    }
    if (!items.length) {
      box.innerHTML = '<div class="record-empty">还没有录制文件。在终端标签菜单里开启录制后会出现在这里。</div>';
      return;
    }
    box.innerHTML =
      '<table class="record-table"><thead><tr><th>主机</th><th>开始时间</th><th>时长</th><th>大小</th><th>操作</th></tr></thead><tbody>' +
      items
        .map(
          (item) =>
            '<tr><td title="' + UI.escapeHtml(item.name) + '">' + UI.escapeHtml(item.host || item.name) +
            (item.recording ? '<span class="record-badge">录制中</span>' : '') + '</td>' +
            '<td>' + UI.escapeHtml(formatDateTime(item.startedAt)) + '</td>' +
            '<td>' + UI.escapeHtml(formatDuration(item.duration)) + '</td>' +
            '<td>' + UI.escapeHtml(formatBytes(item.size)) + '</td>' +
            '<td><span class="record-ops">' +
            '<button class="btn sm" data-record="play" data-name="' + UI.escapeHtml(item.name) + '">回放</button>' +
            '<button class="btn sm ghost" data-record="export" data-name="' + UI.escapeHtml(item.name) + '">导出</button>' +
            '<button class="btn sm ghost" data-record="reveal" data-name="' + UI.escapeHtml(item.name) + '">位置</button>' +
            '<button class="btn sm danger" data-record="delete" data-name="' + UI.escapeHtml(item.name) + '">删除</button>' +
            '</span></td></tr>'
        )
        .join('') +
      '</tbody></table>';
  }

  function bindRecords() {
    const box = $('st-records');
    if (box) {
      box.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-record]');
        if (!btn) return;
        const name = btn.dataset.name;
        const action = btn.dataset.record;
        try {
          if (action === 'play') await openPlayer(name);
          else if (action === 'export') {
            const result = await api.records.export(name);
            if (result && result.saved) UI.toast('ok', '已导出到 ' + result.path);
          } else if (action === 'reveal') {
            await api.records.reveal(name);
          } else if (action === 'delete') {
            const ok = await UI.confirmDialog({
              title: '删除录制',
              message: '删除后无法恢复，录制内容可能包含敏感信息。确定删除 ' + name + ' 吗？',
              okText: '删除',
              danger: true,
            });
            if (!ok) return;
            await api.records.remove(name);
            UI.toast('ok', '已删除该录制');
            refreshRecords();
          }
        } catch (err) {
          UI.toast('error', err.message);
        }
      });
    }
    const refresh = $('st-record-refresh');
    if (refresh) refresh.addEventListener('click', refreshRecords);
  }

  // -------- 回放器（复用 xterm）
  const player = {
    term: null,
    fit: null,
    events: [],
    index: 0,
    duration: 0,
    baseVirtual: 0,
    baseTime: 0,
    playing: false,
    speed: 1,
    timer: 0,
    echo: '',
  };

  function plainText(text) {
    return String(text || '')
      .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
      .replace(/[\r\n]/g, '');
  }

  /** 输入事件后 2 秒内是否会被远端回显（用于判断要不要额外显示输入内容） */
  function upcomingEcho(index, visible) {
    for (let i = index + 1; i < player.events.length; i += 1) {
      const evt = player.events[i];
      if (evt[0] - player.events[index][0] > 2) break;
      if (evt[1] === 'o' && plainText(evt[2]).includes(visible)) return true;
    }
    return false;
  }

  function applyPlayerEvent(evt, index) {
    const type = evt[1];
    const data = evt[2];
    if (type === 'o') {
      if (player.term) player.term.write(data);
      player.echo = (player.echo + plainText(data)).slice(-4096);
      return;
    }
    // 输入事件：远端会回显的不重复显示，未回显的部分（如密码）以灰色补上
    const visible = plainText(data);
    if (!visible || player.echo.includes(visible) || upcomingEcho(index, visible)) return;
    player.echo += visible;
    if (player.term) player.term.write('\u001b[90m' + visible + '\u001b[0m');
  }

  function playerVirtual() {
    if (!player.playing) return player.baseVirtual;
    return player.baseVirtual + ((Date.now() - player.baseTime) / 1000) * player.speed;
  }

  function updatePlayerUI() {
    const virtual = Math.min(player.duration, playerVirtual());
    const percent = player.duration ? Math.round((virtual / player.duration) * 1000) : 0;
    const seek = $('player-seek');
    if (seek && document.activeElement !== seek) seek.value = String(percent);
    const label = $('player-time');
    if (label) label.textContent = formatDuration(virtual) + ' / ' + formatDuration(player.duration);
    const toggle = $('player-toggle');
    if (toggle) toggle.textContent = player.playing ? '暂停' : '播放';
  }

  function playerSeekTo(seconds) {
    if (!player.term) return;
    const target = Math.max(0, Math.min(player.duration, seconds));
    player.term.reset();
    player.index = 0;
    player.echo = '';
    while (player.index < player.events.length && player.events[player.index][0] <= target) {
      applyPlayerEvent(player.events[player.index], player.index);
      player.index += 1;
    }
    player.baseVirtual = target;
    player.baseTime = Date.now();
    updatePlayerUI();
  }

  function playerPause() {
    player.baseVirtual = playerVirtual();
    player.playing = false;
    if (player.timer) clearInterval(player.timer);
    player.timer = 0;
    updatePlayerUI();
  }

  function playerPlay() {
    if (!player.term) return;
    if (player.index >= player.events.length) playerSeekTo(0);
    player.baseVirtual = Math.min(player.duration, playerVirtual());
    player.baseTime = Date.now();
    player.playing = true;
    if (player.timer) clearInterval(player.timer);
    player.timer = setInterval(() => {
      const virtual = playerVirtual();
      while (player.index < player.events.length && player.events[player.index][0] <= virtual) {
        applyPlayerEvent(player.events[player.index], player.index);
        player.index += 1;
      }
      if (virtual >= player.duration && player.index >= player.events.length) playerPause();
      updatePlayerUI();
    }, 50);
    updatePlayerUI();
  }

  function destroyPlayer() {
    playerPause();
    if (player.term) {
      try {
        player.term.dispose();
      } catch {}
      player.term = null;
    }
    player.fit = null;
    player.events = [];
    player.index = 0;
    player.duration = 0;
    player.baseVirtual = 0;
    const screen = $('player-screen');
    if (screen) screen.innerHTML = '';
  }

  function parseCast(text) {
    const events = [];
    for (const line of String(text || '').split('\n')) {
      const raw = line.trim();
      if (!raw.startsWith('[')) continue;
      try {
        const evt = JSON.parse(raw);
        const t = Number(evt[0]);
        const type = evt[1];
        const data = evt[2];
        if (Number.isFinite(t) && (type === 'o' || type === 'i') && typeof data === 'string') {
          events.push([Math.max(0, t), type, data]);
        }
      } catch {}
    }
    events.sort((a, b) => a[0] - b[0]);
    return events;
  }

  async function openPlayer(name) {
    let payload = null;
    try {
      payload = await api.records.read(name);
    } catch (err) {
      UI.toast('error', err.message);
      return;
    }
    const events = parseCast(payload.content);
    if (!events.length) {
      UI.toast('warn', '该录制没有可回放的内容');
      return;
    }
    destroyPlayer();
    player.events = events;
    player.duration = events[events.length - 1][0] || 0;
    $('player-title').textContent = '会话回放 · ' + name;
    $('player-hint').textContent = '共 ' + events.length + ' 个事件，时长 ' + formatDuration(player.duration) +
      '。拖动进度条可快进，输入事件中未回显的内容以灰色显示';
    UI.openModal('modal-player');
    await new Promise((resolve) => setTimeout(resolve, 60));

    const screen = $('player-screen');
    const theme =
      window.TerminalView && window.TerminalView.resolveTheme
        ? window.TerminalView.resolveTheme(
            ((state.settings || {}).terminal || {}).theme || 'auto',
            (state.settings || {}).theme
          )
        : undefined;
    player.term = new window.Terminal({
      fontFamily: ((state.settings || {}).terminal || {}).fontFamily,
      fontSize: 12.5,
      lineHeight: 1.2,
      cursorBlink: false,
      disableStdin: true,
      scrollback: 5000,
      allowProposedApi: true,
      theme,
    });
    if (window.FitAddon && window.FitAddon.FitAddon) {
      player.fit = new window.FitAddon.FitAddon();
      player.term.loadAddon(player.fit);
    }
    player.term.open(screen);
    try {
      if (player.fit) player.fit.fit();
    } catch {}
    playerSeekTo(0);
    playerPlay();
  }

  function bindPlayer() {
    const close = $('player-close');
    if (close) {
      close.addEventListener('click', () => {
        UI.closeModal('modal-player');
        destroyPlayer();
      });
    }
    const toggle = $('player-toggle');
    if (toggle) {
      toggle.addEventListener('click', () => {
        if (player.playing) playerPause();
        else playerPlay();
      });
    }
    const seek = $('player-seek');
    if (seek) {
      const apply = () => {
        const percent = Number(seek.value) || 0;
        const wasPlaying = player.playing;
        playerPause();
        playerSeekTo((percent / 1000) * player.duration);
        if (wasPlaying) playerPlay();
      };
      seek.addEventListener('input', apply);
      seek.addEventListener('change', apply);
    }
    const speed = $('player-speed');
    if (speed) {
      speed.addEventListener('change', () => {
        const current = playerVirtual();
        player.speed = Number(speed.value) || 1;
        player.baseVirtual = Math.min(player.duration, current);
        player.baseTime = Date.now();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const modal = $('modal-player');
      if (!modal || !modal.classList.contains('show')) return;
      UI.closeModal('modal-player');
      destroyPlayer();
    });
  }

  function bindWindow() {
    $('st-win-min').addEventListener('click', () => api.app.minimizeSelf());
    $('st-win-close').addEventListener('click', () => api.app.closeSelf());
  }

  async function init() {
    // 账号卡片先按上次的缓存渲染，再异步校准：否则窗口打开瞬间永远是「未登录」，
    // 要等字体枚举等慢操作跑完才刷新，看起来像「一会才加载出来」
    try {
      const cachedAccount = readAccountCache();
      if (cachedAccount) paintAccount(cachedAccount);
    } catch {}
    bindWindow();
    bindNav();
    // 先定位到入口要求的分区，不等待后面的网络请求（云端/账号可能较慢），
    // 否则点「设置」打开的窗口会先停在默认的账户页
    const entrySection = new URLSearchParams(location.search).get('section');
    if (entrySection) goto(entrySection);
    api.settings.onGoto((section) => goto(section));

    // 事件订阅必须在任何慢速初始化（字体枚举/网络请求）之前注册：
    // 否则中途抛错或未完成时，主题切换等广播永远收不到（曾导致设置窗不跟随深浅主题）
    api.settings.onChanged((next) => {
      state.settings = next;
      applyTheme();
      const active = document.activeElement;
      const editing = active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);
      if (!editing) fillSettings(next);
    });
    if (api.update.onProgress) {
      api.update.onProgress(({ received, total, done }) => {
        const box = $('st-update-result');
        // done 事件一律置 100%，修复进度停在 99% 的问题
        const percent = done ? 100 : total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
        showUpdateProgress(percent, true);
        if (box && /^正在下载安装包/.test(box.textContent)) {
          box.textContent = done ? '安装包已下载完成。' : '正在下载安装包… ' + percent + '%';
        }
      });
    }
    api.oauth.onChanged(async () => {
      await refreshAccount();
      await refreshCloud();
    });
    api.xgorb.onChanged(async () => {
      await refreshAccount();
      await refreshCloud();
    });
    api.cloud.onEvent((payload) => {
      if (payload && payload.message) UI.toast(payload.level || 'info', payload.message);
      refreshCloud();
    });
    api.vault.onChanged(async () => {
      await refreshVault();
    });

    bindAccount();
    bindAppearance();
    bindTerminal();
    bindConnection();
    bindSecurity();
    bindCloud();
    bindAi();
    bindUpdate();
    bindData();
    bindHotkeyRecorder();
    bindRecords();
    bindPlayer();
    bindKeys();
    bindAudit();
    bindSelect('st-ui-font', 'ui.fontFamily');

    // 关于页可点击链接：仓库 / 官网 / 反馈邮箱
    document.querySelectorAll('[data-ext]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        api.app.openExternal(el.dataset.ext).catch(() => {});
      });
    });

    try {
      // 账号状态只是读取本地令牌，很快；以前排在字体枚举之后，
      // 设置窗打开后会先显示「未登录」一两秒再跳变
      await refreshAccount();
    } catch (err) {
      console.error('refreshAccount', err);
    }
    try {
      fillSettings(await api.settings.get());
    } catch {}

    // 先回填版本等静态信息，字体枚举（.NET）较慢，放到后面避免标题栏版本长时间停留在占位文本。
    // 每步单独兜底：任何一步失败都不影响已注册的事件订阅与其它区块
    try {
      await refreshInfo();
    } catch (err) {
      console.error('refreshInfo', err);
    }
    try {
      await loadFontOptions();
    } catch (err) {
      console.error('loadFontOptions', err);
    }
    try {
      await refreshVault();
    } catch (err) {
      console.error('refreshVault', err);
    }
    try {
      await refreshCloud();
    } catch (err) {
      console.error('refreshCloud', err);
    }
    try {
      await refreshAi();
    } catch (err) {
      console.error('refreshAi', err);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    init().catch((err) => {
      console.error(err);
      UI.toast('error', '设置加载失败：' + err.message);
    });
  });
})();
