# 贡献指南

感谢你对 TENON（榫）感兴趣！这是一个个人维护的项目，审核精力有限，请在提交前读完这份指南，能帮我们都省不少时间。

## 在你动手之前

- **小而专注的修复最容易被合并。** 一个 PR 只解决一个问题，比“顺手”改掉三五个不相关的地方更容易被接受。
- **新功能请先开 Discussion，别直接提 PR。** 在 [Discussions](https://github.com/jiuyang5354/tenon-workbench/discussions) 里描述你想做什么、为什么需要它，等讨论出一个大致方向后再动手，可以避免写完却不被采纳的情况。
- **Bug 报告请附上复现步骤。** 包括你的操作系统、Node 版本、用的是哪个 agent（Gemini / Codex / Claude Code）、以及完整的报错信息或日志片段。

## 开发环境

本项目**零第三方 npm 运行依赖**，这是一条硬性约束——任何 PR 如果引入了新的 `dependencies`，大概率会被要求改成不依赖的实现，或者直接拒绝。

```bash
git clone https://github.com/jiuyang5354/tenon-workbench.git
cd tenon-workbench
node server.mjs
# 浏览器访问 http://127.0.0.1:4177
```

运行内置测试：

```bash
node --test tests/orchestrator.test.mjs
```

发版前的完整性自检：

```bash
npm run check:release
```

## 代码规范

- 遵循仓库里 `lib/` 目录现有文件的风格（原生 ES Module、无外部运行依赖、Windows 严格原子落盘等约定），新文件请参考相邻模块而不是另起一套写法。
- 涉及文件落盘的改动，务必走 `lib/atomic-fs.mjs` 里的原子写入逻辑，不要直接用 `fs.writeFile` 覆盖。
- 涉及 agent 子进程调用（`agy` / `codex` / `claude`）的改动，注意不要读取或暴露任何账号凭据文件（`auth.json` 等）——这是项目的安全红线。

## 提交 PR 前自查

- [ ] 跑过 `node --test tests/orchestrator.test.mjs`，测试通过
- [ ] 跑过 `npm run check:release`，零错误零警告
- [ ] 没有引入任何新的第三方 npm 运行依赖
- [ ] 涉及安全 / 沙箱 / 凭据相关的改动，在 PR 描述里单独说明影响范围
- [ ] 提交信息简洁说明“做了什么”和“为什么”

## 寻求帮助

如果卡住了或者不确定某个改动是否符合项目方向，欢迎在对应的 Issue 或 Discussion 里先问一句，比埋头写完再被打回更省时间。

---

再次感谢你愿意花时间帮 TENON 变得更好 🙏
