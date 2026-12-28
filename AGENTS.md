# Repository Guidelines

## 项目结构与模块组织

MyTerminal 由 React 19/TypeScript 前端与 Tauri 2/Rust 桌面后端组成。**主要目录结构、分层职责及依赖方向以 [ARCHITECTURE.md](./ARCHITECTURE.md) 为准**，新增模块或调整边界前必须先阅读该文件。前端代码位于 `src/`：业务规则放入 `domain/`，有状态用例放入 `application/`，功能界面放入 `features/`，通用工具放入 `shared/`。Rust 命令、模型、状态和 `myterminal-cli` 位于 `src-tauri/src/`。静态资源放入 `public/` 或 `assets/`，维护脚本放入 `scripts/`，MCP 启动器位于 `mcp/myterminal-mcp/`。不要提交 `dist/`、`node_modules/` 或 `.myterminal-data/`。

## 构建、测试与开发命令

- `npm ci`：按锁文件安装依赖。
- `npm run check:env`：检查 Node、npm、Rust、Perl 和 Windows 链接器。
- `npm run dev`：仅启动 Vite 前端，默认从 1420 起寻找空闲端口；完整 Tauri 开发命令优先复用上次端口，不可用时由系统重新分配。
- `npm run tauri:dev`：启动完整桌面开发环境。
- `npm run typecheck`：执行 TypeScript 类型检查。
- `npm run check:web`：构建前端并检查包体内存限制。
- `npm run check:rust`：同步版本并检查 Rust 后端。
- `cargo test --manifest-path src-tauri/Cargo.toml`：运行 Rust 单元测试。
- `npm run check`：执行标准前后端检查。

## 编码风格与命名约定

TypeScript/TSX 使用两空格缩进、单引号、分号和尾随逗号；Rust 遵循 `rustfmt`。React 组件和类型使用 `PascalCase`，函数与变量使用 `camelCase`，Hook 使用 `useXxx`，Rust 模块和命令使用 `snake_case`。不要把业务规则堆入视图组件。公共接口、关键分支、边界处理、远程调用和文件操作应添加简洁的中文前置注释，重点说明意图，并保留已有注释。

## CLI 与 Skill 同步适配

- 每次新增、修改或删除功能时，必须在同一次变更中同步适配 `myterminal-cli` 和 `skills/myterminal/SKILL.md`，确保命令、参数、返回结果、帮助及示例与实际功能一致。删除功能时同步清理失效入口和说明。
- 保持 Skill 简洁，详细参数和示例放入 CLI 按需帮助。适配时保留审批和凭据保护，禁止向 AI 返回明文密码、私钥或令牌。
- 交付前验证受影响的 CLI 命令和 Skill 调用示例，并说明验证结果。若功能不适用于 CLI 或 Skill，须说明原因。

## 测试规范

Rust 测试与源码同文件放在 `#[cfg(test)]` 模块中，测试名使用有含义的 `snake_case`。纯领域逻辑、解析、规范化和边界条件应补充测试。当前没有前端测试框架或覆盖率阈值；UI 变更至少运行 `npm run typecheck` 和 `npm run check:web`，并手动验证对应 Tauri 流程、Hover/Active 状态及取消后的回退效果。

## 提交与 Pull Request 规范

提交沿用 Conventional Commits，例如 `feat(agent): ...`、`fix(update): ...`、`refactor(terminal): ...`。每次提交聚焦单一目的，并尽量填写 scope。Pull Request 应说明行为变化、关联 Issue、验证命令；可见 UI 变化需附截图或录屏，并注明配置、安装包或安全影响。禁止提交密钥和本地运行数据；未经明确许可，不得执行 `git commit` 或 `git push`。

## 发版规范

推送 `v*` tag 会触发 `.github/workflows/release.yml`，由 `scripts/generate-release-notes.ps1` 生成 Release 正文，应用内“发现新版本”弹窗直接展示该正文。更新说明写给用户看，必须能从提交中解析出来：

1. 修改根 `package.json` 的 `version`，运行 `npm run sync:version` 同步 Cargo、npm 锁文件和 MCP 包版本，再执行 `npm run check`。
2. 发版提交标题固定为 `chore(release): 发布 vX.Y.Z`，正文每条改动单独一行，格式为 `- type(scope): 面向用户的描述`，条目之间空一行。
3. 类型映射：`feat` → 新增，`fix` → 修复，`perf`/`refactor`/`style` → 优化；`docs`/`chore`/`ci`/`build`/`test`、`chore(version)` 与 `update star history` 不进入更新说明。每个版本至少要有一条用户可见条目。
4. 未单独提交的功能也要逐条写进发版提交正文，不能只写版本号；描述写清用户能感知的行为变化，不写实现细节。
5. 附注 tag 使用 `git tag -a vX.Y.Z`，附注标题为 `MyTerminal vX.Y.Z`，内容与发版提交正文一致。
6. 推送 tag 前先本地预览更新说明：`pwsh -File scripts/generate-release-notes.ps1 -Ref HEAD`，确认三个分组内容正确、没有“本次暂无”误报后再推送。
