# MEM-8 本地验收

Windows 独立工作树，基线 3ccbe5cf7。先以旧入口、资料库和空设置控件运行新 DOM 断言，8 失败、133 通过。红灯覆盖启动页切换、侧栏无计数、六项导航、收件与范围、撤销、画像、隐私及智能体读取策略。

| 最终检查 | 结果 |
| --- | --- |
| knowledge、AgentSettings、启动页、导航、标签与 App.projectNewTask DOM | 23 文件，283 通过 |
| Markdown 引用与知识检索浮层 DOM | 2 文件，7 通过 |
| knowledge 单元及 src/shared/i18n.test.ts | 3 文件，13 通过 |
| Rust memory、pool、privacy | 32 通过，含真实资料池范围变化、撤权、忘掉及白名单章节版本冲突 |
| 依赖检查 | 0 错误，18 条警告 |

DOM 使用模拟 IPC，Rust 使用隔离临时目录。未在真实用户目录改写画像、锁定保险箱或连接 Plaud。Windows 使用项目指定 SDK 2.12.0 和本地 CMake、Windows SDK 清单。未改依赖清单、侧车后台或收件箱。
