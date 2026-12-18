# TaskDock 发布规范

本文档规定 TaskDock 的版本、GitHub Release、Android APK 和 Docker 镜像如何发布。

## 一、发布原则

1. **默认发布为预发布版本。** 不要因为版本构建成功就直接发布为稳定版。
2. **只有明确要求正式发布时，才能发布正式 Release。** GitHub Actions 的 `发布类型` 必须明确选择 `正式发布`。
3. **发布说明必须使用中文。** 每次发布都要说明：本次更新了什么、是否有不兼容变化、已知问题，以及 Android APK 是否已提供。
4. **Docker 发布的是镜像，不是源代码。** 用户部署时使用版本号标签或 `latest` 标签，不在生产服务器上拉取仓库代码并重新构建。
5. **稳定版和预发布版严格区分。** 预发布版不能移动 `latest` 标签。
6. **正式发布前必须确认回滚路径。** 至少保留上一个可用版本的 Docker 镜像和数据库备份。
7. **从旧版本升级时清理桌面来源。** 如果现有 `.env` 的 `NATIVE_ALLOWED_ORIGINS` 明确包含 `devtodo://app`，请删除该项；当前原生客户端只保留 Android 的 `capacitor://localhost` 来源。

## 二、版本号

使用语义化版本号：

```text
正式版本：主版本.次版本.修订版本
示例：0.1.0、0.2.0、1.0.0

预发布版本：主版本.次版本.修订版本-阶段.序号
示例：0.2.0-rc.1、0.2.0-beta.2
```

版本输入不带 `v`，Git 标签和 GitHub Release 标签由 Workflow 自动生成：

```text
输入：0.2.0-rc.1
标签：v0.2.0-rc.1
```

版本号一旦发布不得复用。发现问题时发布新的修订版本或新的预发布序号。

## 三、如何发版

1. 确认目标提交已经合并到默认分支 `master` 的顶端。发布前检查会拒绝从其他分支触发或已经过期的提交。
2. 确认质量门禁：发布前检查会优先复用**同一源码树、同一可信 CI workflow** 的完整质量证据；找不到可用证据时，发布 workflow 会自动补跑完整质量套件（包括两套浏览器 E2E、真实 MCP UI 和 PostgreSQL/MySQL 双数据库测试）。PR 阶段构建的 APK 或镜像不会用于发布。修改 CI workflow、仓库内 action 或质量证据脚本的提交不会复用旧证据，会按设计补跑完整质量套件。
3. 打开 GitHub Actions，选择 **发布 TaskDock** Workflow，点击 **Run workflow**。
4. 填写版本号，例如 `0.2.0-rc.1`。
5. `发布类型` 保持默认的 **预发布**，除非本次明确要求稳定版。
6. 在 `中文更新说明` 中写清楚本次更新。不得填写空白、只有英文或类似“若干修复”的无效说明。
7. Workflow 会先构建并验证已签名 Android APK，同时只以 digest（不创建版本标签或 `latest`）暂存 GHCR Docker 镜像。只有完整质量门禁、Android 签名和镜像构建都通过后，最终发布 job 才会创建草稿 Release、上传并校验 APK、推送不可变镜像版本标签、发布 Release；正式版在 Release 校验完成后才移动 `latest`，再触发官网部署。GitHub 会为 Release 自动提供 `Source code (zip)` 和 `Source code (tar.gz)`；不会生成或上传校验和文件。
8. Workflow 完成后，在 GitHub Release 页面检查发布说明和附件，再对外通知用户。更新 feed 在发布 workflow 成功后重建，不会提前发布未完成的更新清单。
9. 如果发布在最终阶段被中断或失败，**不要换版本号重新开始**：在同一 workflow run 中只重跑失败/中断的 **最终发布与确认** job。该 job 是幂等的，会核对已有草稿、APK 资产、镜像 digest、Git 标签和 Release 后继续未完成的步骤；如果已有版本标签或 Release 指向不同的源码提交或镜像 digest，会拒绝覆盖。重新 dispatch 一个相同版本会被发布前检查拒绝（版本不可变）。

## 四、Docker 镜像标签

镜像地址：

```text
ghcr.io/igngserver/taskdock
```

每次发布都会生成版本号标签（在最终发布校验通过后才创建）：

```text
ghcr.io/igngserver/taskdock:0.2.0-rc.1
ghcr.io/igngserver/taskdock:v0.2.0-rc.1
```

只有正式稳定版会额外更新（在 Release 发布确认后才更新）：

```text
ghcr.io/igngserver/taskdock:0.2.0
ghcr.io/igngserver/taskdock:latest
```

建议生产环境使用具体版本号：

```bash
APP_VERSION=0.2.0 docker compose pull
```

`latest` 只适合希望自动跟随最新稳定版本、并且愿意自行承担升级风险的用户。预发布版本永远使用自己的版本号标签，不会覆盖 `latest`。

## 五、发布说明模板

每次 Release 的说明至少包含以下内容：

```markdown
## 本次更新

- 用用户能看懂的话说明新增或改进的功能。
- 用用户能看懂的话说明修复的问题。

## 使用注意

- 是否需要执行数据库迁移。
- 是否存在不兼容变化或升级前备份要求。

## 已知问题

- 当前版本仍存在的问题；没有则填写“暂无已知问题”。

## Release 附件

- Android APK：`TaskDock-<版本号>-android.apk`
- Source code (zip)、Source code (tar.gz)：GitHub 自动生成
- Docker（非 Release 附件）：`ghcr.io/igngserver/taskdock:<版本号>`
```

## 六、发布后检查

发布完成后应检查：

- GitHub Release 的预发布/正式状态是否正确；
- Release 说明是否为中文且准确描述本次更新；
- Release 是否只有 Android APK 这一项上传附件，以及 GitHub 默认源代码归档是否可见；
- 是否没有生成或上传 SHA/校验和文件；
- Docker 镜像的版本号标签是否可以拉取；
- 正式版本的 `latest` 是否指向本次稳定版本；
- Docker 部署使用的是镜像标签，而不是仓库源代码；
- 生产升级前是否已经完成数据库备份。
