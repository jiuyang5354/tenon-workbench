# TENON（榫）Visual Design System — Locked Single Benchmark

> **Brand Identity**: **TENON（榫）** — *Many models. One exact joint.*（完整标志矢量与规范见 `public/brand/BRAND_GUIDELINES.md`）
> **Locked Primary Benchmark**: [Figma Weave](https://weave.figma.com/) (*Architectural Daylight Blueprint Canvas*)
> **Locked Date**: 2026-11-24
> **Rule**: Every view in TENON (`对话流`, `节点画布`, `审查与 Diff`, `Agent 与 API 接入`, `设置中心`) must strictly adhere to this single architectural daylight design language. Zero multi-site style stitching.

---

## 1. Aesthetic Thesis & Subtraction Principles
- **Calm Architectural Studio, Not Admin Dashboard**: Replace harsh `#000000` + electric `#1B66FF` neon glows with cool-mineral alabaster drafting surfaces, pure white borderless cards, hairline divisions, and massive negative space.
- **Zero Box-Inside-Box Clutter**: Strip redundant outer borders on inner buttons, compress 18+ canvas pills into two quiet unified strips and a single preset selector, and keep card interiors typographically open.
- **External Node Labeling (Figma Weave Signature)**: Node taxonomy and status sit as crisp `10px` micro-uppercase captions *outside and above* the pure white card body rather than bloated colored pills inside the card header.
- 液态玻璃依外观档位覆盖浮层和框架（规则见 §3 Glass），用户气泡和输入控件保持实底；禁止折射、彩虹高光、外发光。

---

## 2. Color & Surface Tokens

### Default Surface: `weave` (建筑白昼 — Figma Weave Blueprint)
| Token | Value | Role |
|---|---|---|
| `--bg-canvas` | `#ECEFF2` | Outer cool-mineral drafting ground & top bar |
| `--bg-canvas-stage` | `linear-gradient(180deg, #F6F7F5 0%, #EFF3EF 72%, #DFE9E2 100%)` | Infinite node canvas atmospheric sheet |
| `--bg-sidebar` | `#E6EAEE` | Recessed left navigation margin |
| `--bg-surface-1` | `#FFFFFF` | Pure crisp white cards, node bodies, composer, drawers |
| `--bg-surface-2` | `#F2F4F6` | Quiet recessed control & input fill |
| `--bg-surface-3` | `#E4E8ED` | Hover & active subtle neutral fill |
| `--ink-primary` | `#111315` | Architectural ink primary text & active solid controls |
| `--ink-secondary` | `#4E5562` | Secondary body copy & descriptions |
| `--ink-muted` | `#848B98` | External micro-captions, timestamps, placeholders |
| `--line-subtle` | `rgba(17, 19, 21, 0.08)` | Hairline structural separators |
| `--line-strong` | `rgba(17, 19, 21, 0.16)` | Interactive borders & active hairlines |
| `--grid-minor` | `rgba(17, 19, 21, 0.038)` | `24px` blueprint drafting grid |
| `--grid-major` | `rgba(17, 19, 21, 0.075)` | `120px` major architectural grid |

### Surgical Accent Discipline
- **Hero CTA Strike (`--cta-bg` / `--cta-ink`)**: `#EEFF82` (Chartreuse / Acid-Lime, hover `#E4FA63`) with `#111315` ink — used strictly for the single primary launch action per screen (`运行集群`, `派发协同`, `派发集群`). Zero blur glow. On light surfaces it carries a `1px rgba(17,19,21,0.22)` ink hairline (`--cta-border`); this is the only sanctioned chartreuse-on-light use (see `BRAND_GUIDELINES.md` §2). Small chartreuse tags, dots or labels on light surfaces must sit inside an obsidian container instead.
- **Interactive Emphasis (`--accent`)**: `#111315` ink with `#FFFFFF` text (in `charcoal` dark mode: `#F4F5F6` with `#141618` ink) so active states stay calm and monochrome.
- **Semantic Status Dots (`6px` circles only)**:
  - Completed / Ready: `#1F7A4D` (muted architectural forest green)
  - Warning / Approval Gate: `#B45309` (warm ochre)
  - Error / Blocked: `#C23B2B` (muted vermilion)
  - Running / Active: `#111315` (crisp pulsing ink)

### Alternate Surfaces (Available in Tweaks, Same Grammar)
- `paper` (**暖石膏纸**): Warm mineral alabaster `#F3F2EE` ground, `#F8F7F4` canvas, `#FFFFFF` cards, `#141413` ink.
- `charcoal` (**建筑暗房**, faithful to Figma Weave's dark lower band): Matte charcoal `#1D1F21` ground, `#232528` canvas, `#2A2D31` elevated cards, `#F3F4F6` ink, `#EEFF82` chartreuse CTA.

---

## 3. Typography & Geometry
- **Display**: `'Space Grotesk', 'Plus Jakarta Sans', 'Noto Sans SC', sans-serif` (tight `-0.025em` tracking on headings).
- **Body**: `'Plus Jakarta Sans', 'Noto Sans SC', sans-serif` (`14px` base, `1.55` leading).
- **Micro-Captions & Metrics**: `'JetBrains Mono', 'Cascadia Code', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei UI', monospace` (`10px–11px`, `tabular-nums`, CJK-safe fallback so Chinese glyphs NEVER degrade to Windows SimSun/宋体).
- **Radii (Architectural Crispness)**:
  - Controls / Buttons / Inputs: `6px`
  - Node Cards / Panels / Drawers: `8px`
  - Composer / Floating Bars: `10px`
  - Status Dots / Port Rings: `999px`
- **Bezier Cables**: `1.25px` solid neutral `#BAC3CC` idle, `1.6px` `#111315` active flow, `1.4px` `#6D9378` completed; `9px` white circular edge port rings with `1.5px` slate stroke.

### Glass

- 「液态玻璃」分为关、浮层、全面三档，默认全面，随外观偏好保存。旧版开启映射到全面，关闭仍为关。系统要求减少透明度或浏览器不支持背景模糊时，所有档位使用原有实底布局。
- 浮层使用原有磨砂效果，覆盖对话选择器、斜杠与 @ 面板、护栏与圆球弹窗、工作区弹窗、命令面板、toast，以及画布的浮动工具条、输入条、提示条、菜单和小地图。
- 基础填充为白昼 `rgb(255 255 255 / .66)`、石膏纸 `rgb(248 247 244 / .68)`、暗房 `rgb(35 37 40 / .70)`，背景使用 `blur(18px) saturate(170%)`。保留原有外框和圆角，内缘和顶边分别叠加 75% 和 95% 白（暗房 10% 和 14% 白），外阴影为 `--shadow-float`。
- 全面档增加固定环境层。24px 细格和 120px 主格分别取 `--grid-minor` 和 `--grid-major`。上横梁、下 L 梁和楔石取自标准标志，分别位于左上、右下、中右，宽 0.6–0.85 倍视口高度，旋转不超过 8°。统一填充 `--ink-primary`，白昼与石膏纸 7%，暗房 5%，模糊 48px。构件静止且不接收交互。
- 全面档中，侧栏（含抽屉）填充增加 0.06。侧栏与审查面板的模糊均为 16px（画布拖动性能测试后调整）。顶栏、对话输入框外壳、审查与 Diff 面板底板采用基础填充。欢迎入口、设置卡片和导航、审查结论卡及运行队列行增加 0.04。画布节点增加 0.08，分组框使用基础填充，画布原有点阵与网格保留。
- 欢迎页保留原布局。进入对话后，消息从顶栏与输入框后经过。顶端留出顶栏高度，底端留出输入框实际高度加 16px，跳至最新按钮位于输入框上方。
- 全面档的 Agent 回复正文直接排在制图网格上。用户气泡、思考链折叠框、Markdown 表格、代码块、Diff 代码行、事件终端、全部输入框和文本框（含节点提示词）、复选框、开关和黄绿主按钮保持实底。模态遮罩沿用原样。禁用折射、彩虹高光和外发光。

### Motion
- **3D welcome joint**. The mark fades in over the first 160ms as the two 26u-deep beams settle over 600ms. From 450–770ms the beveled key seats flush with the beams. Daylight surfaces use a 5u obsidian rim around its chartreuse face. The canvas sits above the cards at the right edge of the heading. Pointer movement tilts the assembly up to 8° horizontally and 5° vertically. Reduced motion shows the locked pose. The renderer rests between interactions.
- **One curve**: `--ease-out-quint` `cubic-bezier(0.16, 1, 0.3, 1)`; durations `160ms` (hover/colour), `220ms` (fades), `280ms` (entrances). Animate `transform` and `opacity` only.
- **One-shot entrances**: view switches rise `6px` (the node canvas only fades, so `fitView()` measures an untransformed box); the review pane slides in `14px`; welcome starters cascade `50ms` apart; new chat turns rise once and never replay on re-render.
- **Feedback**: starters lift `2px` on hover (fine pointers only); buttons press to `scale(0.97)`.
- **Off switches**: everything above is gated by `html[data-motion="off"]` (设置 → 动态脉动) and `prefers-reduced-motion`. No new looping animations.

---

## 4. Hard Ban List (Anti-AI-Slop Enforcement)
- NO `Inter`, `Roboto`, `Arial`, `Fraunces`, or raw `system-ui`.
- NO `#000000` + electric `#1B66FF` cobalt neon or purple gradients.
- 液态玻璃依外观档位覆盖浮层和框架（规则见 §3 Glass），用户气泡和输入控件保持实底；禁止折射、彩虹高光、外发光。
- NO rainbow liquid-metal rings active by default (`data-metal="off"`).
- NO serif headline with one word in italic; NO four stat cards in a row.
- NO AI buzzwords (`unlock`, `seamless`, `built for the future of`).
- NO `scrollIntoView()` anywhere; ZERO horizontal overflow at `1440px` and `375px`.
