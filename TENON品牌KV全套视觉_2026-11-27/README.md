# TENON（榫）— 品牌 KV 全套视觉资产包（2026-11-27）

> **核心品牌主张**：`Many models. One exact joint.` / 多模型各司其职，如榫卯严密咬合  
> **锁定视觉标杆**：[Figma Weave](https://weave.figma.com/)（Architectural Daylight Blueprint & Matte Charcoal Darkroom）  
> **详细视觉哲学与设计系统**：见同目录 [`KV_DESIGN_SYSTEM.md`](./KV_DESIGN_SYSTEM.md)

---

## 目录结构与物料清单

### 1. [`01_核心主视觉海报_瑞士建筑制图/`](./01_核心主视觉海报_瑞士建筑制图/)
严格遵循 `256×256` 瑞士 `2:1` 榫卯模数（`52u` 承重梁 / `26u` 卯槽公差）构建的纯矢量主视觉海报组（含无损 `.svg` 源文件与 4K / Retina `.png` 成片）：
- **`KV-01_Hero_Landscape_Daylight_16x9`**（`3840 × 2160` PNG + SVG）：建筑白昼版官网首屏与发布会横版主视觉（融合 2:1 榫卯切面、无限 DAG 节点拓扑与斐波那契 `ThinkingOrbs`）。
- **`KV-02_Hero_Landscape_Charcoal_16x9`**（`3840 × 2160` PNG + SVG）：建筑暗房版横版旗舰主视觉（256u 工程制图切面 + `#EEFF82` 手术级楔石点睛 + 五阶遥测底栏）。
- **`KV-03_Master_Portrait_Daylight_3x4`**（`2400 × 3200` PNG + SVG）：瑞士构成主义竖版品牌主形象海报（适配展览立牌、海报及小红书/即刻首图）。
- **`KV-04_Master_Portrait_Charcoal_3x4`**（`2400 × 3200` PNG + SVG）：纵向五阶榫卯协同流水线图腾海报（突出 `02 人工拍板闸门 · 楔石锁定`）。

### 2. [`02_工业微距材质概念海报/`](./02_工业微距材质概念海报/)
哈苏中画幅微距静物摄影底片 + 零失真瑞士网格矢量标志与双语工程排版合成大片（原始底片与合成成片均已同步备份至 `D:\gemini\photo\`）：
- **`KV-05_Concept_Macro_Charcoal_16x9_3840x2160.png`**（`3840 × 2160`）：哑光黑曜石与喷砂钛金属 2:1 咬合实体 + 倒角楔石暗房大片。
- **`KV-06_Concept_Macro_Daylight_3x4_2400x3200.png`**（`2400 × 3200`）：北向天光矿物浇筑石膏、阳极氧化铝与黑曜石咬合标本竖版大片。
- `raw_plate_charcoal_16x9.jpg` / `raw_plate_daylight_3x4.jpg`：无字纯净摄影底片，供后续自由延展。

### 3. [`03_全套延展KV全景展板/`](./03_全套延展KV全景展板/)
- **`KV-07_Brand_Kit_Overview_Board_3x3`**（`3600 × 2700` PNG + SVG）：九宫格全景品牌视觉世界总览板（一图涵盖标志母体、2:1 网格、无限节点画布、色板、字阶、实体材质、桌面端与 CLI、声学与点阵球遥测）。
- **`KV-08_GitHub_Social_Preview`**（`2560 × 1280` @2x / `1280 × 640` @1x PNG + SVG）：可直接上传至 GitHub `Settings → Social preview` 或用作 README 顶部横幅。

### 4. [`04_交互展厅与实时导出台/index.html`](./04_交互展厅与实时导出台/index.html)
- 浏览器直接双击打开即可使用，支持：
  - 按场景分类筛选与点击 `1:1` 全屏放大检视；
  - 右下角 **`Tweaks`** 实时调参台（快捷键 `T` 呼出，`ESC` 完全收起隐藏）：实时切换 `Weave 白昼 / Paper 石膏 / Charcoal 暗房` 画布、切换 `中英混排 / 纯英开源 / 中文主标` 语种排法、在线改写任意主副标题文案；
  - 一键实时重绘并导出自定义 **矢量 `.svg`** 或 **4K 高清 `.png`**（导出时自动联网子集化并内嵌字体；离线时仍可导出，但会提示字形可能回退）。

### 5. 重新生成交付文件（`tools/build-kv.mjs`）
KV-01/02/03/04/08 的唯一源码是展厅 `index.html` 里 `KV-CORE` 标记之间的渲染函数。改完设计后运行：

```bash
node tools/build-kv.mjs            # 全部重建
node tools/build-kv.mjs KV-01      # 只重建某一张
```

脚本会重写对应的 `.svg`（内嵌字体）并用本机 Chrome/Edge 无头截图出 PNG，校验尺寸并报告不在色板内的颜色。KV-07 是手工展板，只做字体内嵌与字距/色值归一。KV-05/06 为摄影合成位图，无矢量源，不参与重建。

> 2026-11-27 规范核查前的原始文件备份在 `_archive/v1.0_2026-11-27_原始版/`。
