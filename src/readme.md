# BodyLiquidPersistence v2.4.0（mL 容量 + 体内保留 + 分阶段衰减 + 现实射精量换算）

适用于 Degrees of Lewdity 0.5.12.13 的独立 Mod，不依赖秋枫白桦或简易框架。

## v2.4.0 更新

- **点数阶段衰减速度**：体内液体按投影点数阶段缩放基础衰减速度，5 最快、1 最慢，默认倍率 `5:2.0 / 4:1.5 / 3:1.0 / 2:0.65 / 1:0.35`。长间隔会逐阶段分段积分，避免高阶段倍率套用到低阶段。
- **分阶段衰减文本与概率压力**：
  - 阴道、肛门、口腔发生衰减时，按阶段（5→1）随机显示不同的特殊描写；文本自动跟随当前汉化/语言，支持 `washNoticeLanguage` 强制 `'zh'` / `'en'`。
  - 默认每次衰减有 35% 概率触发（30 分钟游戏时间内最多一次）；触发后按阶段概率追加压力（阶段 5 概率最高、压力最大，阶段 1 最低）。
  - 可在游戏内设置中开关并调整触发概率；更多参数见 `BodyLiquidPersistenceConfig.decayNotice*`。
  - 设置中新增「点数阶段衰减倍率」配置（5→1，各 0.05–10）。

## v2.3.1 更新

- **洗澡残留随机文本支持汉化**：
  - 自动检测当前 passage 是否为中文环境，是则显示中文文本，否则显示英文文本。
  - 可用 `window.BodyLiquidPersistenceConfig.washNoticeLanguage` 强制设置 `'zh'` / `'en'` / `'auto'`（默认 `'auto'`）。
  - 自动检测会看当前 passage 是否含中文，也兼容 `document.documentElement.lang` / `$options.language` 等语言标记。
  - 控制台可用 `resolveWashNoticeLanguage()` 查看当前判定结果。

## v2.3 更新

- **洗澡冲不掉体内液体时的随机描写与压力**：
  - 洗澡/淋浴等使用 `<<wash>>` 的清洁动作结束后，如果阴道、肛门或口腔中仍有体内液体残留，会随机显示一段对应的特殊描写，并增加压力。
  - 默认压力 = `12 + floor(体内残留总量 mL / 20)`，范围约 12–30；可在 `window.BodyLiquidPersistenceConfig.washNoticeBaseStress` / `washNoticeMaxStress` 中调整上下限。
  - 每次进入该场景最多触发一次，避免同一段洗澡剧情里重复扣压力；游泳、淋雨、单纯下水等非清洁场景不触发。
  - 可在游戏内模组设置中通过「洗澡冲不掉体内液体时触发随机文本与压力」开关关闭（默认开启）。
  - 控制台可用 `window.BodyLiquidPersistence.getInternalResidue()` 查看残留量，`getWashNotice()` 预览触发结果。

## v2.1 更新

- **部位容量可在游戏内设置**：口腔、阴道、肛门、其他部位分别配置容量（mL，5–1000，步长 5），默认口腔 50、阴道/肛门/其他 100；`每点 = 容量 ÷ 5`。
- **注入量按现实物种典型射精量换算**（默认开启）：
  - 对 `semen` 使用现实中各物种的典型单次射精量（mL），再乘以体型倍率与随机浮动：
    - 人约 3.5 mL（文献 2–6）；猪/野猪约 200 mL（文献 150–250/300）；马/半人马约 80 mL（60–100）；牛约 8 mL（4–10）；羊/山羊约 1 mL（0.8–1.2）；狗/狼约 10 mL（狗文献 1–20）；猫约 0.25 mL；熊约 10 mL；象约 100 mL；其余见 `window.BodyLiquidPersistenceConfig.speciesEjaculateMl`。
    - 无活跃 NPC 或未列出物种按人类 3.5 mL；多个活跃 NPC 取平均（优先有阴茎的活跃 NPC）。
    - `goo` / `nectar` 仍按原有点数 × 每点 mL × 种族倍率（`speciesMlFactors`）计算。
  - 体型倍率（只作用于 semen）：1→0.6，2→0.85，3→1.0，4→1.3，5→1.65，6→2.0（0→0.4）。
- **注入量随机浮动**：默认开启，每次 `<<bodyliquid>>` 调用（同一次多部位/多液体共用一次掷骰）在 ±25%（0.75–1.25 倍）内浮动。
- 两项可在游戏内设置中分别开关；详细倍率表可通过 `window.BodyLiquidPersistenceConfig.speciesMlFactors / sizeMlFactors / injectionRandomMin / injectionRandomMax` 覆写。
- 统计累计接收量按实际缩放后的 mL 记录。

## 核心机制

1. **mL 为主状态，原版点数为映射层**
   - 所有 `setup.bodyliquid.bodyparts` 的三种液体（goo / semen / nectar）维护一份 mL 状态（`V.__blpState.ml[部位][液体]`）。
   - 原版 `$player.bodyliquid[部位][液体]` 仍保持 0–5，由 mL 投影得到：
     - `点数 = mL <= 0 ? 0 : clamp(ceil(mL / (容量 / 5)), 1, 5)`
   - 默认容量：口腔 50 mL，阴道 100 mL，肛门 100 mL，其余部位 100 mL。
   - 可通过 `window.BodyLiquidPersistenceConfig.capacityMl` 覆写各部位容量。
   - 旧存档首次加载时按 `当前点数 × (容量 / 5)` 初始化 mL。

2. **体内液体按 mL 连续衰减**
   - 只对 `innerbodyparts`（阴道、肛门、口腔）衰减；每个部位按 `mL/小时` 连续扣除，多种液体按比例分摊。
   - 默认基础速度 `10 mL/小时`，可在游戏内设置调整（1–200 mL/小时，步长 1）；实际速度再乘以当前点数阶段倍率（默认 5:2.0 / 4:1.5 / 3:1.0 / 2:0.65 / 1:0.35），5 最快、1 最慢。
   - 衰减发生在时间推进时；新增液体只会在加入之后的时间里衰减，不需要“增加时重置计时器”。
   - 阴道、肛门、口腔衰减时可按概率显示分阶段特殊文本并视情况增加压力（可在设置中关闭）。

3. **只洗体外，体内保留**
   - `<<wash>>` 只清空 `outerbodyparts`。
   - `<<waterwash>>` 只减少 `outerbodyparts`。
   - 体内液体与体内 `cumLoads` 不会被洗澡/下水清除；`cumLoads` 仍按原版寿命机制过期。
   - 洗澡后若体内仍有液体残留，会触发随机特殊文本并增加压力（可在设置中关闭）。
   - 兼容 `Livestock Power Wash Cows Wash 2` 这类冲水剧情。

4. **累计 mL 统计**
   - 拦截 `<<bodyliquid>>` 控件并核对直接改写，统计：
     - 每个部位当前存量 mL；
     - 每个部位累计接收 mL（含体外部位）；
     - 体外/体内合计、累计接收总计、累计衰减 mL。
   - 设置页内的「累计统计（mL）」可查看明细。

## 游戏内设置

- **安装了秋枫白桦（Maplebirch）**：选项 → 模组设置 → **体内液体保留**，可调整基础衰减速度、点数阶段倍率（5→1）、部位容量、衰减文本开关与触发概率，并查看统计。
- **未安装秋枫白桦**：自动追加到原版 选项 → 通用 页底部。
- 旧版 v1 的 `decayMinutesPerPoint` 设置会自动换算迁移为 `decayMlPerHour`。
- 也可在控制台调用：
  - `window.BodyLiquidPersistence.getStats()` 查看统计对象
  - `window.BodyLiquidPersistence.getDecayMlPerHour() / setDecayMlPerHour(20)` 读取/修改基础衰减速度
  - `window.BodyLiquidPersistence.getDecayPointMultipliers() / setDecayPointMultiplier(5, 2.5)` 读取/修改阶段倍率
  - `window.BodyLiquidPersistence.getDecayNoticeChance() / setDecayNoticeChance(0.35)` 读取/修改衰减文本触发概率（0–1）
  - `window.BodyLiquidPersistenceConfig.decayNoticeCooldownMinutes` 调整触发冷却分钟数（默认 30，设为 0 关闭冷却）
  - `window.BodyLiquidPersistenceConfig.decayNoticeStressChanceByStage` / `decayNoticeStressByStage` 调整各阶段压力概率与压力单位（默认压力单位按原版 `<<stress>>` 倍率换算）

## 文件

- `boot.json` — ModLoader 清单
- `bodyliquid-persistence.twee` — `bodyliquid` / `wash` / `waterwash` 控件覆盖与设置界面
- `bodyliquid-persistence.js` — mL 状态、衰减、统计、设置项接入
