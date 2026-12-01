# TENON（榫）品牌 KV 全套视觉规范与设计哲学宣言
> **Project**: TENON（榫）— 本地多 Agent 与多协议 API 协同建筑工作台  
> **Core Brand Claim**: *Many models. One exact joint.* / 多模型各司其职，如榫卯严密咬合  
> **Locked Visual Benchmark**: [Figma Weave](https://weave.figma.com/) (*Architectural Daylight Blueprint Canvas & Matte Charcoal Darkroom*)  
> **Document Version**: `v1.0` · `2026-11-27`

---

## 一、视觉哲学宣言：Tectonic Joinery（构造咬合）

当代 AI 工具的视觉语言正陷入廉价的同质化泥潭：失真的紫粉霓虹、滥用的发光描边、漂浮的空洞球体与空洞的科幻口号。**TENON（榫）**拒绝一切虚假的赛博幻觉，回归人类最古老也最精密的建造智慧——**榫卯构造（Mortise-and-Tenon Tectonics）**。

在这套品牌主视觉（Key Visual）体系中，空间即契约，结构即信任。画面遵循瑞士国际主义网格的绝对秩序与现代建筑制图室的冷静克制：两道遵循 `2:1` 模数（`52u` 承重梁与 `26u` 卯道间隙）的结构体在毫厘不差的公差带内相向滑入、严密咬合；唯一一枚 `52×52` 手术级黄绿楔石（Surgical Chartreuse `#EEFF82`）嵌入锁死位，象征「人工拍板闸门」与「Pre-CI 分级门禁」对多模型协同的终极定夺。每一根 `1px` 标尺引线、每一处圆角过渡、每一组等宽参数注脚，都如同经过匠人数百小时手工推敲与微米级校准的建筑母本，呈现出克制、锐利、耐看数十年的专业工具质感。

色彩与材质承载着双重物理隐喻：**建筑白昼（Weave Daylight `#ECEFF2`）**取意晨光下的冷矿物石膏制图台与纯白无框图纸，传递冷静透明的工程秩序；**建筑暗房（Charcoal Darkroom `#1D1F21`）**取意哑光黑曜石、喷砂钛金属与玄武岩检验台，在深沉静谧的负空间中衬托楔石黄的唯一视觉焦点。文字从不喧宾夺主，英文几何无衬线大字建立国际化建筑纪念碑感，中文副标与等宽工程编号则如精密仪器铭牌般锚定信息边界。

---

## 二、参考溯源与设计系统声明（Design System Declaration）

### 1. 锁定单一主标杆（Zero Style-Stitching）
- **唯一主标杆**：[Figma Weave](https://weave.figma.com/)（延续工作台现有 `DESIGN.md` 与 `public/brand/BRAND_GUIDELINES.md` 资产约束，100% 视觉同源，绝不多站缝合）。
- **双轨视觉表达**：
  1. **标准矢量制图轨（Architectural Blueprint Series）**：100% 纯矢量几何构建，融合 `256×256` 标志母体几何解构、五阶协同流水线拓扑与 3D 斐波那契 `ThinkingOrbs` 点阵球。
  2. **工业微距材质轨（Tactile Sculpture Series）**：哈苏中画幅微距摄影质感的黑曜石/喷砂铝/建筑石膏实体榫卯装置底片，叠加零失真瑞士网格矢量标志与双语工程排版。

### 2. 色彩体系（Color Tokens & Contrast Discipline）
| 语义角色 | Token 名称 | 色值 (HEX) | 适用范围与对比度铁律 |
|---|---|---|---|
| **白昼制图底板** | `--kv-weave-bg` | `#ECEFF2` | 白昼版外画布、顶栏与矿物石膏底色 |
| **节点画布天光层** | `--kv-weave-stage` | `#F6F7F5` → `#DFE9E2` | 建筑制图内框背景，配合 `24px/120px` 细格线 |
| **纯白图纸层** | `--kv-surface-white` | `#FFFFFF` | 节点卡片、主梁切片面（禁外发光阴影） |
| **暗房玄武岩底板** | `--kv-charcoal-bg` | `#1D1F21` | 暗房版主背景，哑光无反光噪点 |
| **暗房抬升层** | `--kv-charcoal-card` | `#232528` / `#2A2D31` | 暗房版内框舞台与模块层 |
| **黑曜石主墨色** | `--kv-ink-obsidian` | `#111315` / `#141618` | 白昼版主字色、标志主色、楔石深色底座 |
| **骨白反转色** | `--kv-ink-bone` | `#F3F4F6` | 暗房版主字色与标志主梁色 |
| **次级工程灰** | `--kv-ink-secondary` | `#4E5562` / `#9CA3AF` | 双语副标、架构阶段说明 |
| **标尺微注色** | `--kv-ink-muted` | `#7E8694` / `#68707D` | 外部 `10px` 编号、坐标刻度、公差标注 |
| **手术级楔石黄** | `--kv-accent-keystone` | `#EEFF82` | **唯一高饱和强调色**：仅用于暗房/黑曜石底座上的楔石核心与主行动标记，**严禁直接裸印在白底或浅灰底上** |
| **门禁通过森林绿** | `--kv-status-pass` | `#1F7A4D` | `6px` Pre-CI 验证通过状态圆点（白昼底） |
| **暗房通过绿** | `--kv-status-pass-dark` | `#34A86C` | 暗房底上的通过圆点（`#1F7A4D` 在 `#232528` 上对比度不足 3:1） |

> **楔石黄用量纪律（v1.1 补充）**：每张海报的 `#EEFF82` 只用于 ① 楔石本体 ② 主标题末词（如 `joint.`）③ 唯一主行动按钮 / 楔石标注。页眉页脚、阶段编号、点阵球高光一律用骨白或次级灰，不再撒黄。

### 3. 字体层级（Typography Scale）
- **Display 英文主视觉标题**：`'Space Grotesk', 'Plus Jakarta Sans', sans-serif`，字重 `700`，字距 `-0.03em`，行高 `0.98`（主副文字字号比 `4.5× – 6×`）。
- **中文副标与正文**：`'Noto Sans SC', 'Plus Jakarta Sans', 'PingFang SC', 'Microsoft YaHei UI', sans-serif`，字重 `500 / 600`，字距 `-0.01em`，行高 `1.5`。
- **工程铭牌与标尺编号**：`'JetBrains Mono', 'Cascadia Code', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei UI', monospace`，开启 `font-variant-numeric: tabular-nums`，字号 `11px – 14px`，大写字母配 `+0.08em` 字距。
- **字体交付**：所有交付 SVG 均内嵌按海报文字子集化的 Space Grotesk / Noto Sans SC / JetBrains Mono（`@font-face` data URI），离线打开或二次栅格化不会回退到系统字体。

### 4. 间距、网格与圆角（Grid & Radii）
- **基础栅格**：严格遵循 `4px` 整数倍栅格；制图底纹采用 `24px` 次网格（`rgba(17,19,21,0.04)`）与 `120px` 主网格（`rgba(17,19,21,0.08)`）。
- **标志母体模数**：`256 × 256` 画布，`24u` 页边距，`52u` 梁宽，`26u` 卯槽通道（严格 `2:1` 比例），外圆角 `22u`，楔石内圆角 `6u`。
- **界面与展厅圆角**：控件 `6px`、海报外框与节点卡 `8px`、浮动调参面板 `10px`、端口环 `999px`。
- **动效曲线（交互展厅）**：入场与状态切换统一采用 `cubic-bezier(0.16, 1, 0.3, 1)`（阻尼比 `1.0` 无过冲），时长 `220ms`，禁用循环呼吸光晕与 `transition-all`。

### 5. 反 AI 味硬性禁令（Anti-AI-Slop Enforcement）
- 禁用字体：`Inter`、`Roboto`、`Arial`、`Fraunces`、裸 `system-ui`。
- 禁用视觉套路：紫蓝霓虹渐变、`filter: blur()` 发光按钮、大框套小框重边框、四张并排统计卡、Emoji 图标替代物。
- 禁用套话文案：`unlock`、`seamless`、`built for the future of`、`empower`、`next-gen`。

---

## 三、全套品牌 KV 物料矩阵清单

| 编号 | 物料名称 | 比例与成片分辨率 | 视觉轨道 | 核心应用场景 |
|---|---|---|---|---|
| **KV-01** | `Hero_Landscape_Daylight_16x9` | `16:9` (`3840 × 2160` + SVG) | 瑞士建筑制图（白昼） | 官网首屏、发布会主舞台背景、README 主横幅 |
| **KV-02** | `Hero_Landscape_Charcoal_16x9` | `16:9` (`3840 × 2160` + SVG) | 瑞士建筑制图（暗房） | 暗色发布会大屏、Product Hunt / 视频封面 |
| **KV-03** | `Master_Portrait_Daylight_3x4` | `3:4` (`2400 × 3200` + SVG) | 瑞士建筑制图（白昼） | 品牌主形象竖版海报、展览立牌、小红书/即刻首图 |
| **KV-04** | `Master_Portrait_Charcoal_3x4` | `3:4` (`2400 × 3200` + SVG) | 瑞士建筑制图（暗房） | 五阶协同架构竖版海报、技术社群宣发主图 |
| **KV-05** | `Concept_Macro_Charcoal_16x9` | `16:9` (`3840 × 2160` PNG) | 工业微距材质概念（暗房） | 品牌大片：黑曜石与喷砂钛榫卯实体 + 楔石微距海报 |
| **KV-06** | `Concept_Macro_Daylight_3x4` | `3:4` (`2400 × 3200` PNG) | 工业微距材质概念（白昼） | 品牌大片：矿物石膏与阳极铝榫卯静物竖版海报 |
| **KV-07** | `Brand_Kit_Overview_3x3` | `4:3` (`3600 × 2700` + SVG) | 3×3 全景品牌世界总览板 | 一图看懂 TENON 标志、构造、色板、字阶、画布与触点 |
| **KV-08** | `GitHub_Social_Preview_2x1` | `2:1` (`2560 × 1280` + `1280 × 640`) | 开源阵地专属卡片 | GitHub Repository Social Preview / X 分享卡片 |
| **STUDIO** | `04_交互展厅与实时导出台/index.html` | 响应式 Web (`1440px` – `375px`) | 可交互 KV 展厅与调参台 | 实时切换白昼/石膏/暗房、中英双语/纯英/中文主标、一键导出 SVG/4K PNG |
