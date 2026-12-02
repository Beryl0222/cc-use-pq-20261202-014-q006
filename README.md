# 接力触板与离台信号复核台

按泳道分析本地接力采样，提供触板、离台和交接的可追溯证据。使用 TypeScript、Node.js 22 或更新版本和锁定的开发依赖。运行只读取本地文件。

    npm run build
    npm test
    npm run acceptance
    npm start

验收命令会构造两条合成泳道，验证不同分块方式得到相同结论、缺失证据进入待复核结果，并演示标定对照和归档回读。输出里的交接数据仅来自合成样本。

## 输入与结果

- 采集 JSON 包含 meet 和 packets。meet 登记编号、帧总数、泳道及每道的半开交接观察窗口。packet 登记编号、泳道、半开帧区间和按通道命名的原始值数组。null 表示未采到。
- 标定 JSON 登记采样频率、物理通道零点、增益、有效区间、触板和离台的相关模板、滞后阈值与时间条件。仓库的 src/synthetic.ts 有一套可直接阅读的合成输入及标定。
- 标注 JSON 按 lane 和 window 定位记录，touch、launch 为帧编号或 null。标定对照文件包含 capture、profiles 和 references。
- 所有帧下标从 0 开始，结束帧不计入区间。分析保留通道和模板样点的证据，标记提前、截断或证据缺失。事件时序是复核线索，竞赛判定由现场人员负责。

构建后直接运行：

    node dist/src/cli.js analyze --profile profile.json --capture capture.json --block 64
    node dist/src/cli.js inspect --profile profile.json --capture capture.json --lane lane-1 --kind touch --frame 34
    node dist/src/cli.js archive --profile profile.json --capture capture.json --journal relay.json --run heat-1
    node dist/src/cli.js export --journal relay.json --run heat-1

用 npm start 查看全部命令。档案文件累积同一目录下的运行记录，用运行编号读取历史报告。中断后的锁仅在持有进程已退出且档案仍可读时可用 recover 清理。
