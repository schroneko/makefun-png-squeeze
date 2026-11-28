# makefun-png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/schroneko/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/schroneko/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG re-compression in a single dependency-free Node program: it decodes each screenshot, picks a smaller colour representation where the pixels allow it, filters every row adaptively and deflates with the best of several strategies. On the official practice set it scores 700,865 of 1,000,000 with every image byte-exact.

## Run it

```sh
node main.ts
```

Reads /input/<id>/image.png and writes /output/<id>/image.png (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the directories).

---

<sub>Entered on [make.fun](https://make.fun/?ref=6d3k1xvj&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
