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
- 液态玻璃只用于浮层（规则见 §3 Glass），内容层保持实底；禁止折射、彩虹高光、外发光。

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

- 只在下方有内容经过的浮层使用轻档磨砂：输入框上方的选择器、斜杠与 @ 面板、护栏与圆球弹窗、工作区弹窗、命令面板、toast，以及画布上的浮动工具条、任务输入条、提示条、菜单和小地图。
- 消息、代码块、Diff、设置行、侧栏和节点卡片保持实底。顶栏与对话输入框位于滚动视口之外，保留原底色。模态遮罩沿用半透明纯色。
- 白昼底色为 `rgba(255,255,255,0.66)`，石膏纸为 `rgba(248,247,244,0.68)`，暗房为 `rgba(35,37,40,0.70)`。背景统一使用 `blur(18px) saturate(170%)` 和 WebKit 前缀。某个组件透出明显灰块时，只将该组件底色的不透明度提高 0.04。
- 保留原有 1px 外边框和控件几何。阴影使用 `--shadow-float`，叠加 `inset 0 0 0 1px` 亮边和 `inset 0 1px 0` 顶边高光。浅色主题分别用 75% 白和 95% 白，暗房分别用 10% 白和 14% 白。
- 设置 → 外观与画布清晰度 → 装饰与动效中的「液态玻璃」默认开启，按现有外观偏好持久化。关闭、系统要求减少透明度或浏览器不支持背景模糊时，沿用组件原有实底样式。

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
- 液态玻璃只用于浮层（规则见 §3 Glass），内容层保持实底；禁止折射、彩虹高光、外发光。
- NO rainbow liquid-metal rings active by default (`data-metal="off"`).
- NO serif headline with one word in italic; NO four stat cards in a row.
- NO AI buzzwords (`unlock`, `seamless`, `built for the future of`).
- NO `scrollIntoView()` anywhere; ZERO horizontal overflow at `1440px` and `375px`.
