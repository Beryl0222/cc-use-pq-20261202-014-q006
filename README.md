# 接力触板与离台信号复核台

按泳道分析本地接力采样，提供触板、离台和交接的可追溯证据。使用 TypeScript、Node.js 22 或更新版本和锁定的开发依赖。运行只读取本地文件。

    npm run build
    npm test
    npm run acceptance
    npm start

验收命令会构造两条合成泳道，验证不同分块方式得到相同结论、缺失证据进入待复核结果，并演示标定对照和归档回读。输出里的交接数据仅来自合成样本。

## 输入与结果

- 采集 JSON 包含 meet 和 packets。meet 登记编号、帧总数、泳道及每道的半开交接观察窗口。packet 登记编号、泳道、半开帧区间和按通道命名的原始值数组。null 表示未采到。
- 标定 JSON 登记采样频率、物理通道零点、增益、有效区间、触板和离台的相关模板、滞后阈值与时间条件。可选的 noise 登记参考编号和背景学习门槛：`reference`、`minSegments`、`minFrames`、`minPhaseCoverage`、`minPeriodicity`、`maxPeriod`。仓库的 src/synthetic.ts 有一套可直接阅读的合成输入及标定。
- 参考包 JSON 包含 id 和 references。每套参考登记 id 和 segments，segment 按 lane、半开区间定位，`manualTest: true` 表示单独标出的人工试击；每套参考的 packets 提供该段采样。参考包与采集走同一套校验，传输顺序、重复包与分块边界不影响学到的背景。
- 标注 JSON 按 lane 和 window 定位记录，touch、launch 为帧编号或 null。标定对照文件包含 capture、profiles、references，启用噪声校正时可带 noise 参考包。
- 所有帧下标从 0 开始，结束帧不计入区间。分析保留通道和模板样点的证据，标记提前、截断或证据缺失。事件时序是复核线索，竞赛判定由现场人员负责。

## 可选噪声校正

标定未登记 noise 时，分析按原有方式运行，旧采集无需改文件。登记 noise 后，分析必须同时提供参考包；缺少参考包会拒绝，而不是假定背景已被排除。

- 只用 `manualTest` 为 false 的参考片段学习每道每通道的背景。人工试击片段只在覆盖报告里列出，从不参与学习。
- 周期估计只比较同一段连续有效采样内的成对样点，缺口两侧不拼接。取不到周期的片段不计入。
- 学习结果按通道给出周期、周期相关度和相位覆盖。`minSegments`、`minFrames`、`minPeriodicity`、`minPhaseCoverage`、`maxPeriod` 任一不满足，该道为 insufficient，列出原因、仍可用的片段和帧数，以及被排除的片段。
- 标有的 `manualTest: true` 片段，其覆盖的帧在所有相位平均中被剔除，即使与某段背景区间重叠也不参与学习。
- 每通道还会对同一参考段内未参与平均的后段帧做一次回检，报告 `residual`（扣除后剩余绝对值均值）与 `without`（未扣除时），说明背景模型还剩什么、现场还能依据哪些片段。该通道未通过资格检查时不给出回检数字，而不是把它当成噪声已被排除。
- 校正从有效采样中扣除学到的相位均值；原始物理读数、工程单位原始波形和逐帧扣除量都留在单帧解释里。
- 只在标定启用背景时，`backgroundRefractory` 或 `refractory` 之外才允许仅靠已学背景支撑的候选继续被当作事件，避免残余相位直接进入交接判定。

## 证据与对照

- `analyze`、`inspect`、`assess`、`archive` 支持 `--noise FILE [--reference ID]`。`calibration` 给出某次分析的标注覆盖和共同可比窗口。`noise` 只查看学习结果而无需分析整场采集。
- 报告里的 `calibration` 记录每道背景来自哪些参考区间、覆盖多少帧；`noise` 记录参考包、周期与逐道资格。
- 标定对照中，有效性不同的响应不混入同一个误差样本：背景不足的泳道标注记为 ineligible，不记为漏检；每套标定各自列出覆盖的标注和是否可比；`commonWindows` 只保留各套都可比、且在同一采集上比较的窗口。
- `calibrate` 的每套 trial 同时给出 `quality`（各自可比的完整误差样本）和 `common`（共同可比窗口内的误差样本），两套标定对照时只看 `common`。

构建后直接运行：

    node dist/src/cli.js analyze --profile profile.json --capture capture.json --block 64
    node dist/src/cli.js analyze --profile noisy.json --capture capture.json --noise references.json
    node dist/src/cli.js inspect --profile profile.json --capture capture.json --lane lane-1 --kind touch --frame 34
    node dist/src/cli.js noise --profile noisy.json --capture capture.json --pack references.json
    node dist/src/cli.js calibration --profile noisy.json --capture capture.json --noise references.json --references labels.json
    node dist/src/cli.js calibrate --pack comparison.json
    node dist/src/cli.js archive --profile profile.json --capture capture.json --journal relay.json --run heat-1
    node dist/src/cli.js export --journal relay.json --run heat-1

用 npm start 查看全部命令。档案文件累积同一目录下的运行记录，用运行编号读取历史报告。中断后的锁仅在持有进程已退出且档案仍可读时可用 recover 清理。
