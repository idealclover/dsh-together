# DSH Together 发布说明文案写作指导

本指南定义 DSH Together 发布新版本时的**主更新日志（GitHub Release / DSH 更新弹窗）**、**技术变更子文档**与 **README 最新动态（News）** 的统一编写规范，确保每版对外说明都像成熟商业软件一样清晰、克制、以用户价值为中心。

---

## 一、核心写作原则

1. **功能与体验优先，而非 Bug 列表**
   - 开头用一句话概括本版本最核心的变化与价值。
   - 正文重心放在**用户能感受到的新功能与体验升级**，解释「现在可以做什么、比之前好在哪里」。
   - 日常修复与边缘优化只做 1–2 句高度概括，不把主更新说明写成 Bug 清单。
2. **主说明去技术黑话，底层细节下沉子文档**
   - 主更新日志面向终端用户（并直接渲染在 DSH 更新弹窗中），避免出现内部字段名、接口名、Hook、依赖包名、环境变量、测试名或底层实现细节。
   - 架构变更、宿主协议适配、详细修复清单与配套版本对照表统一写入独立子文档 `docs/releases/v<version>.md`，在主说明末尾附带固定 Tag 链接（`https://github.com/shkzhang/dsh-together/blob/v<version>/docs/releases/v<version>.md`）。
3. **主插件日志同步汇总扩展生态更新**
   - 凡本周期内同步发布的配套扩展插件（如外观风格、时空回溯、智能界面、增强目标、智能标题、侧边对话等），都应在主插件更新日志中设立专门章节一并介绍，让用户一次更新就能看全整个生态的新变化。
   - 若某项扩展处于「实验性功能」阶段，可在主 Release Notes 中标明 `实验性功能` 并说明开启入口；但 **README 的最新动态（News）不提及实验性功能**。
4. **不引用贡献者与内部开发记录**
   - 正式版更新日志与技术子文档中**不引用贡献者 ID、PR 编号或内部开发过程**，避免未最终保留的中间探索或撤回方案混入更新说明。
   - 写作前必须核对 `v<上一正式版>..HEAD` 的**最终代码状态**，而不是仅凭中途某条提交标题直接照抄。
5. **发布前人工确认**
   - 正式版发布前，必须先将主更新日志全文呈现给负责人确认，确认后再更新 README、提交并执行发版。

---

## 二、主更新日志标准模板（GitHub Release & DSH 更新弹窗）

通过 `pnpm run release -- <version> --skip-npm --notes-file <path>` 传入。按实际内容保留非空模块：

```markdown
## DSH Together vX.Y.Z

一句话总览本版本最核心的里程碑与价值（例如宿主版本支持、2–3 个主打新能力及配套扩展升级）。

### ✨ 核心功能更新

- **主打能力一（用动词或结果命名）**
  用 1–2 句自然语言说明用户能做什么、解决了什么痛点。
- **主打能力二**
  说明交互或效率上的直接提升，避免底层实现词汇。
- **主打能力三**
  若有多个子能力，可用 2 条简短子项展开。

### 🧩 扩展功能同步更新

- **扩展中文名（英文名 `vA.B.C`）**
  用 1–2 句话介绍本轮最直观的新功能或布局/兼容升级。
- **扩展中文名（`vA.B.C` · 实验性功能）**
  （仅在确需介绍时列出）简要说明核心用途，并提示开启「实验性功能」后体验。
- **其余同步适配的扩展列表**
  简要概括批量适配或同步更新，并引导用户前往 **设置 → 智能体引擎 → 扩展功能** 一键升级。

### 🛠️ 体验优化与详细记录

用 1–2 句话概括速度、准确度、提示引导与稳定性优化。

完整技术细节与修复清单请查看：[vX.Y.Z 技术变更详情](https://github.com/shkzhang/dsh-together/blob/vX.Y.Z/docs/releases/vX.Y.Z.md)

### 📦 更新方式

- **应用内更新**：前往 **设置 → 智能体引擎 → 更新**，直接升级至 `vX.Y.Z`。
- **命令行安装**：
  ```sh
  dsh plugin add dsh-harness-together
  ```
```

---

## 三、技术变更子文档模板（`docs/releases/vX.Y.Z.md`）

放在插件仓库 `docs/releases/vX.Y.Z.md` 并随发版提交入库，保证 Tag 链接永久可访问：

```markdown
# DSH Together vX.Y.Z 技术变更与修复详情

本页记录 `v<prev>` 至 `vX.Y.Z` 之间的底层实现调整、兼容性变更与详细修复清单。面向用户的新功能概览请查看 [GitHub Release vX.Y.Z](https://github.com/shkzhang/dsh-together/releases/tag/vX.Y.Z)。

## 宿主兼容与运行时
- 列出宿主版本区间、依赖注入、生命周期与协议契约变更。

## 核心机制与修复
- 按模块列出重要底层改动与缺陷修复（面向排查与升级评估）。

## 配套扩展版本清单

| 配套扩展 | 最低推荐版本 | 主要变更 |
| --- | --- | --- |
| `@harness-together/...` | `x.y.z` | 一句话说明技术变更 |

完整提交对比：[v<prev>...vX.Y.Z](https://github.com/shkzhang/dsh-together/compare/v<prev>...vX.Y.Z)
```

---

## 四、README 最新动态（News）编写规范

1. **精选重磅正式功能**：只放本版最值得展示的 3–4 项核心正式功能与主要扩展升级，不塞细节修复，**不提及实验性功能**。
2. **附带配图或架构示意图**：在 `README.md` / `README.en.md` 动态区右侧展示栏顶部同步放入新版截图或中英双语 SVG 示意图（`assets/news-vX.Y.Z-zh.svg` / `assets/news-vX.Y.Z-en.svg` 或 PNG）。
3. **中英同步与折叠规则**：
   - `README.md` 与 `README.en.md` 必须保持相同的 `YYYY-MM-DD · vX.Y.Z` 顺序。
   - 仅最新两条 `<details>` 保留 `open` 属性，第三条起折叠。
   - 修改后运行：
     - `tests/readme-news.spec.ts` 校验展开规则与双语顺序；
     - `node --import tsx/esm scripts/verify-translation-pairing.ts --write plugins/dsh-together/README.md` 更新 `README.i18n.yaml`。

---

## 五、正式版发版前自检清单

- [ ] 已对照 `v<上一正式版>..HEAD` 的**最终代码状态**核实每一条新特性（无已撤回或未实装内容）。
- [ ] 主更新日志无底层开发黑话、无贡献者/PR 引用、已包含配套扩展更新。
- [ ] 已创建 `docs/releases/vX.Y.Z.md` 并在主说明中用固定 Tag 链接指向它。
- [ ] 已更新 `README.md` / `README.en.md` 最新动态（不含实验性功能、已配图、仅前 2 条 `open`）并通过 `readme-news.spec.ts`。
- [ ] 所有配套扩展的 `minVersion` 均已在 npmjs 与 npmmirror 双源上线。
- [ ] 主更新日志已获得负责人确认，使用 `--notes-file` 传入发版脚本执行发布。
