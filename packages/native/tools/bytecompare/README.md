# 逐字节画面比较

改动声称「画面不变」时，用这三个脚本和 master 逐字节比较。`bin/compare.mjs` 带阈值，判不了逐字节相同。

- `seeded-shot.mjs <nativeRoot> <shot.mjs 的参数…>`：用定了种子的 `Math.random` 跑 `bin/shot.mjs`。
  - 要定种子，是因为 three 的 DenoiseNode 用 `Math.random` 生成噪声贴图。
  - three 的 `generateUUID` 也从 `Math.random` 取数。这几次取数分到第二条随机流，这样新加节点或 uniform 不会推动影响画面的那条序列。
- `run9.mjs <nativeRoot> <outDir>`：一次一个进程，出 9 张图：materials-rt 光栅和 `--rt`、卧室三档、nightlights 三档、metal-gi high，都用固定 `--exposure 1`。
- `cmp.mjs <dirA> <dirB>`：逐文件比较字节。

做法：先在 master 上跑两次，确认两次逐字节相同；再跑分支，和 master 比。
