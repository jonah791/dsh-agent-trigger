# dsh-agent-trigger

事件驱动层：把环境事件先过滤、再按 Thread 路由，并支持多对多订阅与直通投递。它负责分流「谁该看见这条」，不提供消息队列的送达保证。

## 工具

| 工具 | 作用 |
|---|---|
| `trigger_emit` | 归一化并提交一条环境事件 |
| `trigger_pending` | 查看等待 Router 语义判断的事件 |
| `trigger_route` | 路由事件到合适的工作者 |
| `trigger_subscribe` / `trigger_unsubscribe` | 订阅或取消订阅某个 Thread |
| `trigger_threads` | 查看已知 Thread |
| `trigger_rules` | 查看两级过滤规则 |
| `trigger_status` / `trigger_audit` | 运行状态与审计轨迹 |

- **Fast Path**：确定性程序规则只给 `drop` / `pass` / `defer`。
- **Slow Path**：程序层判不了的事件交给 Router（模型）决定，不用机械答案冒充判断。

完整定位、术语、不变量与验收见 [docs/semantic.md](docs/semantic.md)。

## 开发

```bash
npm install
npm run build
npm test
```

## License

PolyForm Noncommercial License 1.0.0 © jonah791
